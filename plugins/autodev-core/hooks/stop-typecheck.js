#!/usr/bin/env node
// Stop hook — typecheck and lint ONCE per response, over the files it edited.
//
// hooks/post-tool-typecheck.js appends every edited JS/TS path to
// .claude/.typecheck-pending. This hook consumes that list at Stop, runs the
// project's `typecheck` script and its linter once, and when either fails
// answers `decision: block` with the errors as the reason, so the model fixes
// them before the turn ends. Ported from ECC's stop-format-typecheck on
// 2026-09-07 with two differences recorded in
// docs/evidence-ecc-comparison-2026-09-07.md: ECC writes its findings to
// stderr, which a Stop hook's exit 0 never puts in front of the model, and ECC
// also reformats the files, which this repo's hooks do not do to a user's tree.
//
// ONE RETRY, NEVER A LOOP. A block writes a per-session marker; the next Stop
// consumes it, and if the check still fails then, this hook reports to the
// operator as a `systemMessage` (no decision key, so it cannot hold the turn)
// and lets the stop through. A type error the model cannot fix in one attempt
// is the operator's to see, not a reason to spin.
//
// NOT `stop_hook_active`. That bit says SOME Stop hook blocked the previous
// stop, and stop-auto-check blocks on every auto turn, so reading it as "this
// is my retry" meant a first failure during auto never blocked at all. The
// marker says what the bit cannot: that THIS hook blocked, for THIS session.
//
// Every quiet path is zero bytes on both streams: no pending list, no
// package.json, no node_modules, no scripts, or a green run. Always exits 0.
//
// The `typecheck` switch (plugin userConfig, reaching hooks as
// CLAUDE_PLUGIN_OPTION_TYPECHECK="false") skips this hook: it advises, it never
// guards. tooling/test-hooks-profile.js holds the list of hooks that may.
if (process.env.CLAUDE_PLUGIN_OPTION_TYPECHECK === 'false') process.exit(0);

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// Lines of tool output carried into the reason. Typecheck output is the whole
// point of the block, so it gets the larger budget; a linter that fails with
// 400 lines is context the model pays for and mostly cannot use.
const TYPECHECK_LINES = 80;
const LINT_LINES = 30;

function trimmed(output, limit) {
    const lines = output.trim().split('\n');
    if (lines.length <= limit) return lines.join('\n');
    return lines.slice(0, limit).join('\n') + `\n... and ${lines.length - limit} more lines`;
}

// 25 s each, so typecheck and lint back to back fit one 60 s hook budget.
const RUN_TIMEOUT_MS = 25000;

/**
 * Run a check quietly. Returns null when it passed, otherwise
 * `{ timedOut, out }`.
 *
 * A TIMEOUT IS NOT A FAILURE, and conflating the two produced a false red that
 * fired on the first edit of a session and passed on every edit after.
 *
 * execSync SIGTERMs the child when the budget runs out and then throws with
 * whatever was buffered. For `npm run <script>` that buffer is the two banner
 * lines npm prints before the tool underneath has produced anything:
 *
 *     > proj@0.1.0 lint
 *     > eslint
 *
 * The previous version returned that banner, and both callers treated any
 * non-empty string as a failure. So the hook blocked with
 * `[LINT FAILED] Fix these before finishing:` above output containing no error.
 *
 * Measured 2026-09-20 in a Next app: COLD eslint over the tree exceeded 25 s,
 * warm took 13 s. Cold is exactly the state of the first edit of a session, so
 * the bug reads as flakiness rather than as a bug.
 *
 * `e.status` is null and `e.signal` is 'SIGTERM' on a timeout kill, so status
 * alone cannot separate the two cases. Check killed/signal first.
 */
function runQuiet(cmd, cwd) {
    try {
        execSync(cmd, {
            cwd,
            timeout: RUN_TIMEOUT_MS,
            stdio: ['ignore', 'pipe', 'pipe'],
            // execSync routes through cmd.exe on Windows and would flash a console
            // window under the desktop app without this (reported 2026-08-17).
            windowsHide: true,
        });
        return null;
    } catch (e) {
        if (e.killed || e.signal || e.code === 'ETIMEDOUT') return { timedOut: true, out: '' };
        const out = (e.stdout ? e.stdout.toString() : '') + (e.stderr ? e.stderr.toString() : '');
        return {
            timedOut: false,
            out: out.trim() ? out : `(exit ${e.status === undefined ? 'unknown' : e.status}, no output)`,
        };
    }
}

// THE PROJECT IS THE PAYLOAD'S CWD, NOT OURS: see projectRoot in
// post-tool-typecheck.js, which records into the same root. A worker launched
// in a product's main checkout and editing a worktree of it starts this hook in
// the main checkout, and running the check there reported "Cannot find module"
// on every turn, because only the worktree has node_modules.
// <project-root>
// Kept as the same text in post-tool-typecheck.js and stop-typecheck.js;
// tooling/test-stop-typecheck.js compares the two copies.
/** The nearest ancestor of `start`, itself included, with a `.git` entry (a worktree's is a file). Null when none. */
function gitBoundary(start) {
    for (let dir = start; ; dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, '.git'))) return dir;
        if (path.dirname(dir) === dir) return null;
    }
}
/**
 * The nearest package.json from the cwd up to the `.git` boundary, else the boundary. A
 * monorepo package keeps its own check, and no walk crosses into another checkout. With no
 * `.git` at all the cwd itself: an ancestor package.json there says nothing about this project.
 */
function projectRoot(cwd) {
    const start = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd());
    const boundary = gitBoundary(start);
    if (!boundary) return start;
    for (let dir = start; ; dir = path.dirname(dir)) {
        if (dir === boundary || fs.existsSync(path.join(dir, 'package.json'))) return dir;
    }
}
// </project-root>

try {
    let data = {};
    try { data = JSON.parse(fs.readFileSync(0, 'utf8')) || {}; } catch { data = {}; }

    // Consumed on every Stop, before any early exit: a retry turn that edited
    // nothing ends the episode, so a later failure is a first failure again.
    const sid = typeof data.session_id === 'string' && data.session_id
        ? data.session_id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) : 'no-session';
    const root = projectRoot(data.cwd);
    const at = (rel) => path.join(root, rel);
    const marker = path.join(root, '.claude', '.typecheck-retry-' + sid);
    let isRetry = false;
    try { fs.unlinkSync(marker); isRetry = true; } catch { /* no block outstanding */ }

    // CLAIMED BY RENAME, THEN READ. The list is per directory, so every session
    // in this checkout appends to it. Reading it and then deleting it deleted
    // any path a peer appended in between, and that edit was never checked.
    // After the rename a peer's append starts a fresh list for the next Stop.
    // What remains is an append that opened the file before the rename and
    // wrote after the read below: one appendFileSync call wide.
    const pending = path.join(root, '.claude', '.typecheck-pending');
    const claim = pending + '.' + process.pid + '.claim';
    try { fs.renameSync(pending, claim); } catch { process.exit(0); }
    let raw = '';
    try { raw = fs.readFileSync(claim, 'utf8'); } catch { /* claimed but unreadable: nothing to check */ }
    // Consumed on read, whatever happens next: a list that survives a failed
    // run would re-run the same check on a Stop that edited nothing.
    try { fs.unlinkSync(claim); } catch { /* best effort */ }

    const files = [...new Set(raw.split('\n').map((s) => s.trim()).filter(Boolean))];
    if (files.length === 0) process.exit(0);
    if (!fs.existsSync(at('package.json'))) process.exit(0);
    // Workspaces hoist node_modules and the lockfile to the repo root, so both are
    // looked for from the package up to the `.git` boundary. With no boundary only
    // the root itself counts.
    const boundary = gitBoundary(root);
    const ups = [];
    for (let dir = root; ; dir = path.dirname(dir)) {
        ups.push(dir);
        if (!boundary || dir === boundary || path.dirname(dir) === dir) break;
    }
    // No node_modules: every module import fails, so the output would be noise
    // about the install, not about the edit. Nothing a type check can say here.
    if (!ups.some((d) => fs.existsSync(path.join(d, 'node_modules')))) process.exit(0);

    let pkg = {};
    try { pkg = JSON.parse(fs.readFileSync(at('package.json'), 'utf8')) || {}; } catch { pkg = {}; }
    const scripts = pkg.scripts || {};
    // The nearest directory holding a lockfile names the manager.
    const LOCKS = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm']];
    let pm = 'npm';
    for (const d of ups) {
        const hit = LOCKS.find(([f]) => fs.existsSync(path.join(d, f)));
        if (hit) { pm = hit[1]; break; }
    }

    const findings = [];
    // A check that ran out of budget is INCONCLUSIVE, not passing and not
    // failing. It never blocks, because blocking on it is the bug above, and it
    // is never silent either, because a check nobody ran must not read as green.
    const skipped = [];
    if (scripts.typecheck) {
        const r = runQuiet(`${pm} run typecheck`, root);
        if (r && r.timedOut) skipped.push('typecheck');
        else if (r) findings.push('[TYPECHECK FAILED] Fix these errors before finishing:\n' + trimmed(r.out, TYPECHECK_LINES));
    }

    // Biome preferred, ESLint fallback, nothing when neither is configured:
    // zero config, zero noise.
    const hasBiome = fs.existsSync(at('biome.json')) || fs.existsSync(at('biome.jsonc'));
    const hasEslint = ['.eslintrc.js', '.eslintrc.json', '.eslintrc.cjs', 'eslint.config.js', 'eslint.config.mjs']
        .some((f) => fs.existsSync(at(f)));
    let lintCmd = null;
    let notInstalled = null;
    // `--no`: npx never downloads a package at Stop. With no local install it
    // would only print its own refusal, which is not a lint error to fix.
    const installed = (name) => ups.some((d) => fs.existsSync(path.join(d, 'node_modules', name)));
    if (scripts.lint) lintCmd = `${pm} run lint`;
    else if (hasBiome) {
        if (installed('@biomejs/biome')) lintCmd = 'npx --no @biomejs/biome check .';
        else notInstalled = 'biome';
    } else if (hasEslint) {
        if (installed('eslint')) lintCmd = 'npx --no eslint .';
        else notInstalled = 'eslint';
    }
    if (lintCmd) {
        const r = runQuiet(lintCmd, root);
        if (r && r.timedOut) skipped.push('lint');
        else if (r) findings.push('[LINT FAILED] Fix these before finishing:\n' + trimmed(r.out, LINT_LINES));
    }

    if (findings.length === 0) {
        const unchecked = [];
        if (skipped.length) {
            unchecked.push(`${skipped.join(' and ')} did not finish within ` +
                `${RUN_TIMEOUT_MS / 1000}s and was not checked. Run it yourself before claiming green.`);
        }
        if (notInstalled) unchecked.push(`${notInstalled} is configured but not installed here, so lint was not checked.`);
        if (unchecked.length) console.log(JSON.stringify({ systemMessage: '[Typecheck] ' + unchecked.join(' ') }));
        process.exit(0);
    }

    const edited = `${files.length} file(s) edited this response: ${files.map((f) => path.basename(f)).join(', ')}`;
    const reason = findings.join('\n\n') + '\n\n' + edited;
    // A marker we cannot write would make every Stop a first failure, which is
    // the loop this rule exists to prevent. Then the shared bit is the fallback.
    let markerOk = true;
    if (!isRetry) {
        try { fs.writeFileSync(marker, String(Date.now())); } catch { markerOk = false; }
    }
    if (isRetry || (!markerOk && data.stop_hook_active)) {
        const first = findings.map((f) => f.split('\n')[0]).join(' · ');
        console.log(JSON.stringify({
            systemMessage: `[Typecheck] still failing after the retry, not blocking again: ${first}`,
        }));
        process.exit(0);
    }
    console.log(JSON.stringify({ decision: 'block', reason }));
} catch (err) {
    process.stderr.write(`stop-typecheck error: ${err.message}\n`);
}
process.exit(0);
