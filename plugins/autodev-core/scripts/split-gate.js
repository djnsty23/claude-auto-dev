#!/usr/bin/env node
/**
 * split-gate.js - run only the part of a full gate that GitHub does not run,
 * and write a receipt that says so.
 *
 * WHY. A product whose required GitHub check already runs the unit half of its
 * full gate runs that half twice per merge. This runs the other half here. The
 * receipt counts for merge-lock.js only beside GitHub's own proof of the half
 * that was skipped.
 *
 *   node split-gate.js run --repo-dir DIR --head SHA --out FILE [--base REF] [--in-lane]
 *   node split-gate.js --help
 *
 * A PRODUCT OPTS IN with one key in package.json, read at the BASE, so a
 * candidate cannot loosen its own bar. Without the key nothing changes.
 *   "autodevSplitGate": {
 *     "full": "gate:chain",          // the script that is the whole gate
 *     "checkRuns": "gate:ci",        // the part the GitHub check runs
 *     "local": "gate:browser",       // the part this runs
 *     "check": "unit and types",     // the required check's exact name
 *     "sensitive": ["refund"]        // the product's own money and sign-in words
 *   }
 * The text of `full` must be the text of `checkRuns`, then " && ", then the
 * text of `local`. A step added to the full gate and to neither half closes
 * the split instead of going untested. `sensitive` must hold at least one
 * pattern: fast-lane.js's defaults do not know a product's own words for money.
 *
 * REFUSED, so the full gate is needed: a change to a sensitive path
 * (fast-lane.js's patterns, the base's autodevFastLane.sensitive, and the list
 * above), to a package.json or .npmrc (they name what runs) or under .github/
 * (it says what the check runs), a diff that cannot be read, and a base with
 * no valid autodevSplitGate.
 *
 * NEVER A FULL RECEIPT. A green run exits 3, not 0. So `echo "gate-receipt:
 * exit $?"` after it writes a red line. FILE is JSON with partial: true, which
 * merge-lock.js takes only as --split-receipt. The console output opens and
 * closes with a `gate-receipt: PARTIAL` line, and every gate-lock:,
 * gate-receipt: or gate-run: the child prints is rewritten, so a captured log
 * is refused as a --gate-receipt too, by older versions of merge-lock.js as
 * well. An earlier FILE is removed before the run starts.
 *
 * NOT PREVENTED. A receipt is text. A person or a session can write one by
 * hand, or run half a gate inside the plain gate-receipt wrapper, which records
 * a head and an exit code and never which command ran.
 *
 * THE LANE. `run` waits for a lane in full-gate-queue.js and releases it.
 * --in-lane skips that for a caller that already holds one.
 *
 * EXIT. 3 the local part passed and FILE is written: PARTIAL. 1 refused or red.
 * 2 it could not be judged (no lane, stopped, HEAD moved). Never 0, except
 * for --help.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const fastLane = require(path.join(__dirname, 'fast-lane.js'));

const TAG = 'split-gate:';
const KIND = 'autodev-split-gate-receipt';
const VERSION = 1;
const CONFIG_KEY = 'autodevSplitGate';
const EXIT_PARTIAL = 3;
const SHA_RE = /^[0-9a-f]{40}$/;
const SCRIPT_RE = /^[A-Za-z0-9_:.-]+$/;
const SENSITIVE_REASON_RE = / matches the sensitive pattern /;
// Files that decide what a gate or a check runs.
const RUNNER_RE = /(?:^|\/)(?:package\.json|\.npmrc)$|^\.github\//i;
const MARK_RE = /gate-(lock|receipt|run):/gi;
const PARTIAL_LINE = 'gate-receipt: PARTIAL, this is not a full gate';

/** { split } from a base's package.json text, else { problem }. */
function parseSplit(pkgText) {
    const bad = (why) => ({ problem: `${CONFIG_KEY} at the base ${why}` });
    let pkg;
    try { pkg = JSON.parse(pkgText || '{}'); } catch (e) { return bad(`is unreadable (${e.message})`); }
    const c = pkg && pkg[CONFIG_KEY];
    if (c === undefined) return bad('is not set, so this product has no split gate');
    if (!c || typeof c !== 'object' || Array.isArray(c)) return bad('must be an object');
    const scripts = pkg.scripts || {};
    const text = {};
    for (const key of ['full', 'checkRuns', 'local']) {
        if (typeof c[key] !== 'string' || !SCRIPT_RE.test(c[key])) return bad(`has no script name in "${key}"`);
        if (!Object.prototype.hasOwnProperty.call(scripts, c[key]) || !scripts[c[key]]) return bad(`names "${c[key]}", which is not a script`);
        text[key] = scripts[c[key]];
    }
    if (typeof c.check !== 'string' || !c.check.trim()) return bad('has no check name in "check"');
    if (text.full !== `${text.checkRuns} && ${text.local}`) {
        return bad(`does not add up: "${c.full}" is not "${c.checkRuns}" followed by "${c.local}", so a step could go untested`);
    }
    if (!Array.isArray(c.sensitive) || !c.sensitive.length || c.sensitive.some((p) => typeof p !== 'string' || !p)) {
        return bad('needs "sensitive", a list with at least one pattern');
    }
    let sensitive;
    try { sensitive = c.sensitive.map((p) => [`${CONFIG_KEY}.sensitive ${p}`, new RegExp(p, 'i')]); } catch (e) { return bad(`has a bad pattern (${e.message})`); }
    return { split: { full: c.full, checkRuns: c.checkRuns, local: c.local, check: c.check, sensitive, checkCommand: text.checkRuns, localCommand: text.local } };
}

/** Why this change needs the full gate, as a list; empty when a split may count. `files` as fast-lane.js lists them. */
function splitReasons(files, pkgText, split) {
    if (!Array.isArray(files) || !files.length) return ['the changed files could not be read'];
    let config;
    try { config = fastLane.parseConfig(pkgText); } catch (e) { return [`the autodevFastLane config at the base is unreadable (${e.message})`]; }
    const v = fastLane.classify(files, { ...config, sensitive: [...config.sensitive, ...split.sensitive], maxLines: Number.MAX_SAFE_INTEGER, previewPaths: null, previewTest: null });
    const reasons = v.reasons.filter((r) => SENSITIVE_REASON_RE.test(r));
    for (const f of files) {
        for (const p of [f.path, f.oldPath].filter(Boolean)) {
            if (RUNNER_RE.test(p.replace(/\\/g, '/'))) reasons.push(`${p} decides what a gate or a check runs`);
        }
    }
    return reasons;
}

/** { receipt } when FILE is a green split receipt for `head`, else { problem }. */
function receiptProblem(file, head) {
    const flag = '--split-receipt';
    let r;
    try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { problem: `cannot read ${flag} ${file} as JSON (${e.code || e.message})` }; }
    if (!r || r.kind !== KIND || r.version !== VERSION) return { problem: `${file} is not a split-gate receipt version ${VERSION}` };
    if (r.partial !== true) return { problem: `${file} does not say it is partial` };
    if (String(r.head).toLowerCase() !== head) return { problem: `${file} proves ${r.head}, not head ${head}` };
    if (!SHA_RE.test(String(r.tree))) return { problem: `${file} names no tree sha` };
    for (const part of ['ran', 'skipped']) {
        if (!r[part] || typeof r[part].script !== 'string' || typeof r[part].command !== 'string') return { problem: `${file} does not say what it ${part === 'ran' ? 'ran' : 'skipped'}` };
    }
    if (r.exit !== 0) return { problem: `${file}: ${r.ran.script} exited ${r.exit}` };
    return { receipt: r };
}

/** null when the receipt ran and skipped exactly what the base's split says, else why not. */
function receiptMatches(r, split) {
    if (r.ran.script !== split.local || r.ran.command !== split.localCommand) return `the receipt ran "${r.ran.script}", which is not the base's "${split.local}" as it stands now`;
    if (r.skipped.script !== split.checkRuns || r.skipped.command !== split.checkCommand) return `the receipt skipped "${r.skipped.script}", which is not the base's "${split.checkRuns}" as it stands now`;
    return null;
}

/**
 * null when GitHub proves the skipped part on exactly `head`, else why not.
 * `protection` is the branch's own record, `runs` the check-runs answer for the
 * check's name, `readJob(id)` the Actions job behind one run. A skipped check
 * satisfies GitHub's own branch protection, so the conclusion is read here.
 */
function checkProblem({ split, head, protection, runs, readJob }) {
    const req = protection && protection.enabled === true && protection.required_status_checks;
    const want = req && req.enforcement_level !== 'off' && Array.isArray(req.checks) ? req.checks.find((c) => c && c.context === split.check) : null;
    if (!want) return `"${split.check}" is not a required check of the base branch on GitHub`;
    if (!Number.isInteger(want.app_id)) return `the required check "${split.check}" is not tied to one GitHub app`;
    if (!runs || !Array.isArray(runs.check_runs) || runs.total_count !== runs.check_runs.length) return `GitHub gave no complete list of "${split.check}" runs`;
    const mine = runs.check_runs.filter((c) => c && c.name === split.check && c.app && c.app.id === want.app_id && String(c.head_sha).toLowerCase() === head);
    if (!mine.length) return `GitHub has no "${split.check}" run on ${head}`;
    const open = mine.find((c) => c.status !== 'completed');
    if (open) return `"${split.check}" on ${head} is ${open.status}, not completed`;
    if (mine.some((c) => !Number.isFinite(Date.parse(c.started_at)) || !Number.isInteger(c.id))) return `a "${split.check}" run has no start time or id`;
    // A draft PR leaves a skipped run beside the real one, so the newest decides.
    const last = mine.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at) || b.id - a.id)[0];
    if (last.conclusion !== 'success') return `the newest "${split.check}" run on ${head} concluded "${last.conclusion}", not success`;
    // A green job can hold a skipped step, so the step that runs the part is read too.
    const job = readJob(last.id);
    if (!job || String(job.head_sha).toLowerCase() !== head || job.conclusion !== 'success') return `the job behind "${split.check}" does not confirm success on ${head}`;
    const runsIt = new RegExp(`\\bnpm run ${split.checkRuns.replace(/[.]/g, '\\.')}(?![\\w:.-])`);
    const steps = (Array.isArray(job.steps) ? job.steps : []).filter((s) => s && runsIt.test(String(s.name)));
    if (!steps.length) return `no step of "${split.check}" is named "npm run ${split.checkRuns}", so nothing shows it ran the skipped part`;
    const red = steps.find((s) => s.status !== 'completed' || s.conclusion !== 'success');
    if (red) return `the step "${red.name}" of "${split.check}" is ${red.conclusion || red.status}, not success`;
    return null;
}

// ---------------------------------------------------------------------------
// The run.
// ---------------------------------------------------------------------------

function git(dir, args) {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    return { ok: !r.error && r.status === 0, out: String(r.stdout || '').trim() };
}

/** Passes whole lines on with every receipt mark defused; flush() sends an unfinished last line. */
function defuser(write) {
    let rest = '';
    const clean = (t) => t.replace(MARK_RE, 'gate-$1 (inside split-gate):');
    return {
        push(chunk) {
            const at = (rest += chunk).lastIndexOf('\n') + 1;
            if (at) { write(clean(rest.slice(0, at))); rest = rest.slice(at); }
        },
        flush() { if (rest) write(`${clean(rest)}\n`); rest = ''; },
    };
}

/** Runs an npm script with its output defused. Resolves { exit }, null when it was stopped or could not start. */
function npmRun(dir, script, onChild) {
    return new Promise((done) => {
        const win = process.platform === 'win32';
        const opts = { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
        // npm is a .cmd on Windows, found only through a shell. The name passed SCRIPT_RE.
        const child = win ? spawn(`npm run ${script}`, { ...opts, shell: true }) : spawn('npm', ['run', script], opts);
        if (onChild) onChild(child);
        for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
            const d = defuser((t) => to.write(t));
            from.setEncoding('utf8');
            from.on('data', d.push);
            from.on('end', d.flush);
        }
        child.on('error', () => done({ exit: null }));
        // A server the script left behind can hold the pipes open after it ended.
        child.on('exit', () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 5000).unref());
        child.on('close', (code) => done({ exit: code }));
    });
}

/** Takes a machine lane through full-gate-queue.js; returns its release, or null when none was granted. */
function takeLane(dir, what) {
    const queue = path.join(__dirname, 'full-gate-queue.js');
    const call = (cmd, extra = []) => spawnSync(process.execPath, [queue, cmd, '--pid', String(process.pid), ...extra], { cwd: dir, stdio: 'inherit', windowsHide: true });
    const release = () => { call('release'); call('leave'); };
    if (call('wait', ['--repo', dir, '--what', what]).status === 0) return release;
    call('leave');
    return null;
}

/** Judges, runs the local part and writes the receipt. Resolves the exit code. */
async function run({ dir, head, baseRef = 'origin/main', out, inLane = false, log = console.log, err = console.error, runScript = npmRun, lane = takeLane }) {
    fs.rmSync(out, { force: true });
    const no = (why) => { err(`${TAG} REFUSED: ${why}. Run the full gate`); return 1; };
    if (git(dir, ['rev-parse', 'HEAD']).out.toLowerCase() !== head) return no(`${dir} is not at --head ${head}`);
    const dirty = git(dir, ['status', '--porcelain']);
    if (!dirty.ok || dirty.out) return no(`${dir} has uncommitted changes, or git could not say`);
    const base = git(dir, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]).out.toLowerCase();
    if (!SHA_RE.test(base) || !git(dir, ['merge-base', '--is-ancestor', base, head]).ok) return no(`${baseRef} is not an ancestor of ${head}. Rebase first`);
    const pkg = git(dir, ['show', `${base}:package.json`]);
    const { split, problem } = parseSplit(pkg.ok ? pkg.out : null);
    if (problem) return no(problem);
    const reasons = splitReasons(fastLane.readDiff(dir, base, head), pkg.out, split);
    if (reasons.length) return no(reasons.slice(0, 5).join('; '));

    const release = inLane ? () => {} : lane(dir, `split-gate.js ${split.local}, head ${head.slice(0, 12)}`);
    if (!release) { err(`${TAG} INDETERMINATE: no gate lane was granted, nothing ran`); return 2; }
    let child = null;
    let stopped = null;
    const onSignal = (sig) => {
        stopped = sig;
        if (!child || !child.pid) return;
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGTERM');
    };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const s of signals) process.on(s, onSignal);
    log(`${PARTIAL_LINE}. It runs "${split.local}" and skips "${split.checkRuns}", which "${split.check}" must prove on GitHub`);
    try {
        const started = Date.now();
        const r = await runScript(dir, split.local, (c) => { child = c; });
        if (stopped || r.exit === null) { err(`${TAG} INDETERMINATE: "${split.local}" was stopped or did not start`); return 2; }
        const headAfter = git(dir, ['rev-parse', 'HEAD']);
        const stAfter = git(dir, ['status', '--porcelain', '-uno']);
        if (!headAfter.ok || headAfter.out.toLowerCase() !== head || !stAfter.ok || stAfter.out) {
            err(`${TAG} INDETERMINATE: HEAD or a tracked file changed during the run`);
            return 2;
        }
        fs.writeFileSync(out, `${JSON.stringify({
            kind: KIND, version: VERSION, partial: true, head, tree: git(dir, ['rev-parse', `${head}^{tree}`]).out,
            base: { ref: baseRef, sha: base },
            ran: { script: split.local, command: split.localCommand },
            skipped: { script: split.checkRuns, command: split.checkCommand, check: split.check },
            exit: r.exit, ms: Date.now() - started, finishedAt: new Date().toISOString(),
        }, null, 2)}\n`);
        (r.exit === 0 ? log : err)(`${TAG} ${r.exit === 0 ? `GREEN for "${split.local}" only` : `RED, "${split.local}" exited ${r.exit}`}: ${out}`);
        return r.exit === 0 ? EXIT_PARTIAL : 1;
    } finally {
        for (const s of signals) process.off(s, onSignal);
        release();
        log(PARTIAL_LINE);
    }
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function parseArgs(argv) {
    const o = { cmd: null, dir: null, head: null, out: null, base: 'origin/main', inLane: false, help: false, bad: null };
    const takes = { '--repo-dir': 'dir', '--head': 'head', '--out': 'out', '--base': 'base' };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') o.help = true;
        else if (a === '--in-lane') o.inLane = true;
        else if (takes[a]) {
            const v = argv[++i];
            if (v === undefined || v.startsWith('--')) { o.bad = `${a} needs a value`; break; }
            o[takes[a]] = v;
        } else if (!o.cmd && !a.startsWith('-')) o.cmd = a;
        else { o.bad = `unknown argument ${a}`; break; }
    }
    return o;
}

const HELP = `usage: node split-gate.js run --repo-dir DIR --head SHA --out FILE [--base origin/main] [--in-lane]

Runs the part of a product's full gate that its required GitHub check does not
run, as ${CONFIG_KEY} in package.json at the base names it, and writes a
PARTIAL receipt for merge-lock.js merge --split-receipt FILE. A sensitive path,
package.json, .npmrc or .github/ needs the full gate and is refused.
Exit 3: the local part passed, PARTIAL. 1: refused or red. 2: not judged.
It never exits 0, so it cannot close a gate-receipt wrapper as green.`;

async function main() {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) { console.log(HELP); return 0; }
    const head = String(o.head || '').toLowerCase();
    const bad = o.bad || (o.cmd !== 'run' && 'the command is run') || (!o.dir && '--repo-dir is missing') || (!o.out && '--out is missing')
        || (!SHA_RE.test(head) && '--head must be the full 40-character commit sha');
    if (bad) { console.error(`${TAG} REFUSED: ${bad}; see --help`); return 1; }
    return run({ dir: path.resolve(o.dir), head, baseRef: o.base, out: path.resolve(o.out), inLane: o.inLane });
}

module.exports = {
    parseSplit, splitReasons, receiptProblem, receiptMatches, checkProblem, defuser, run, parseArgs, KIND, CONFIG_KEY, EXIT_PARTIAL, PARTIAL_LINE,
};

if (require.main === module) {
    main().then((code) => { process.exitCode = code; }, (e) => {
        console.error(`${TAG} INDETERMINATE: ${e && e.stack ? e.stack : e}`);
        process.exitCode = 2;
    });
}
