#!/usr/bin/env node
// test-hooks-module.js — drives plugins/autodev-core/hooks/fn/autodev-fn.mjs,
// the plugin's hooks module, with a fake `on` and a fake `$`.
//
// The module needs no Claude Code to test: `register(on)` is a plain function
// and every `$` it touches is a call on a frozen object, so a recording stub
// stands in for the engine. What this suite cannot see is the loader: whether
// the host accepts the module is `claude plugin validate`'s job, run by
// tooling/validate.js when the CLI is on PATH.
//
// Population lines are printed beside every count, per the gate-integrity
// rule: a suite that prints only verdicts is indistinguishable from one that
// scanned nothing.

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// A throw here is a VERDICT, exit 1, not infrastructure. This suite has no
// sandbox or fixture tree of its own: every code path calls a subject, so a
// subject that throws (or a stubbed one, under check:suites, whose exports
// are gone) is the suite failing to pass, which is exactly what the sweep
// needs to see. Exit 2 would read as "indeterminate" and hide the verdict.
process.on('uncaughtException', (e) => {
    console.error('FAIL (uncaught): ' + ((e && (e.stack || e.message)) || e));
    process.exit(1);
});
process.on('unhandledRejection', (e) => {
    console.error('FAIL (rejection): ' + ((e && (e.stack || e.message)) || e));
    process.exit(1);
});

const ROOT = path.resolve(__dirname, '..');
const FN_DIR = path.join(ROOT, 'plugins', 'autodev-core', 'hooks', 'fn');
const ENTRY = path.join(ROOT, 'plugins', 'autodev-core', 'hooks', 'fn', 'autodev-fn.mjs');
const prdStates = require(path.join(ROOT, 'plugins', 'autodev-core', 'scripts', 'prd-states.js'));

let pass = 0;
let fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; console.log(`  ok   ${name}`); }
    else { fail++; console.log(`  FAIL ${name}${detail ? '\n       ' + detail : ''}`); }
}

// --- the fake engine -------------------------------------------------------

function fakeOn() {
    const regs = [];
    const on = (event, a, b) => regs.push(b === undefined ? { event, hook: a } : { event, matcher: a, hook: b });
    on.regs = regs;
    on.find = (event, matcherKey, matcherValue) => regs.find((r) =>
        r.event === event && (matcherKey === undefined || (r.matcher && r.matcher[matcherKey] === matcherValue)));
    return on;
}

function fakeDollar({ cwd = '/srv/proj', repo = null, files = {}, failFs = false } = {}) {
    const log = [];
    const status = [];
    const $ = Object.freeze({
        plugin: { name: 'autodev-core', root: '/plugins/autodev-core' },
        ui: {
            log: (t) => log.push(t),
            status: (t) => status.push(t),
            toast: () => {},
            notice: () => {},
        },
        session: {
            cwd: async () => cwd,
            repo: async () => repo,
        },
        fs: {
            exists: async (p) => { if (failFs) throw new Error('fs down'); return Object.prototype.hasOwnProperty.call(files, p); },
            readFile: async (p) => { if (failFs) throw new Error('fs down'); if (!(p in files)) throw new Error('missing ' + p); return files[p]; },
        },
    });
    return { $, log, status };
}

const AUTODEV_REPO = { root: 'D:\\work\\claude-auto-dev', remote: 'https://github.com/someone/claude-auto-dev.git', internal: false, name: null };
const OTHER_REPO = { root: '/srv/project-b', remote: 'git@github.com:someone/project-b.git', internal: false, name: null };

(async () => {
    const fn = await import(pathToFileURL(ENTRY).href);
    const redact = await import(pathToFileURL(path.join(FN_DIR, 'redact.mjs')).href);
    const rules = await import(pathToFileURL(path.join(FN_DIR, 'bash-rules.mjs')).href);
    const status = await import(pathToFileURL(path.join(FN_DIR, 'sprint-status.mjs')).href);

    // --- 1. registration -----------------------------------------------------
    console.log('\n== registration');
    const on = fakeOn();
    await fn.register(on, {});
    const events = on.regs.map((r) => r.event + (r.matcher ? JSON.stringify(r.matcher) : ''));
    console.log(`  population: ${on.regs.length} registrations: ${events.join(', ')}`);
    check('hooks session.start', !!on.find('session.start'));
    check('hooks prompt.submit', !!on.find('prompt.submit'));
    check('hooks tool.call matched on Bash only', !!on.find('tool.call', 'tool', 'Bash') && on.regs.filter((r) => r.event === 'tool.call').length === 1);
    check('hooks attribution.text matched on commit only', !!on.find('attribution.text', 'kind', 'commit') && on.regs.filter((r) => r.event === 'attribution.text').length === 1);
    check('hooks turn.complete', !!on.find('turn.complete'));

    // --- 2. patterns: one known-positive and the negatives --------------------
    console.log('\n== redactText patterns');
    let positives = 0;
    for (const p of redact.PATTERNS) {
        const sample = p.sample();
        // The named patterns are line-anchored on purpose (an env line, a table
        // row), so every sample sits on a line of its own between two others.
        const r = redact.redactText(`before\n${sample}\nafter`);
        // A global regex's .match() drops capture groups; exec on a non-global
        // copy is what actually yields the secret group.
        const once = new RegExp(p.re.source, p.re.flags.replace('g', ''));
        const m = once.exec(sample);
        const secret = p.group ? (m && m[p.group]) : sample;
        const ok = r.count >= 1 && typeof secret === 'string' && secret.length > 0 && !r.text.includes(secret) && r.text.includes('[REDACTED:' + p.name);
        if (ok) positives++;
        check(`pattern ${p.name} redacts its known-positive`, ok, ok ? '' : `count=${r.count} secret=${secret === undefined ? 'undefined' : secret.length + ' chars'} text=${r.text.slice(0, 80)}`);
    }
    console.log(`  population: ${redact.PATTERNS.length} patterns, ${positives} known-positives redacted`);

    const negatives = [
        ['a 40-hex git sha', 'commit 3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39 (HEAD -> main)'],
        ['a 64-hex digest', 'sha256:' + 'ab'.repeat(32)],
        ['a supabase anon jwt', (() => {
            const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
            return 'SUPABASE_ANON_KEY=' + b64({ alg: 'HS256' }) + '.' + b64({ role: 'anon', iss: 'supabase' }) + '.' + 'Z'.repeat(43);
        })()],
        ['an env reference', 'OPENAI_API_KEY=${OPENAI_API_KEY}'],
        ['a masked value', 'DATABASE_PASSWORD=************'],
        ['a template slot', 'STRIPE_SECRET_KEY=<your-key-here>'],
        ['a plain url without credentials', 'https://example.com/path?x=1'],
        ['an already-redacted token', 'run with [REDACTED:anthropic-key#3] set'],
        ['a short assignment', 'API_KEY=short'],
        ['prose with the word token', 'the token budget for this turn is 8000 tokens'],
        ['a flag carrying an env reference', 'vercel deploy --prod --token $VERCEL_TOKEN --yes'],
        ['a flag whose name only starts with the secret word', '--tokenizer cl100k_base_v2 --token-budget 800000000000'],
        ['a plural flag', 'doppler secrets --project app-example --config prd'],
        ['a flag with a short value', '--password abc123'],
    ];
    let clean = 0;
    for (const [name, text] of negatives) {
        const r = redact.redactText(text);
        const ok = r.count === 0 && r.text === text;
        if (ok) clean++;
        check(`negative: ${name} is left alone`, ok, ok ? '' : `count=${r.count} kinds=${JSON.stringify(r.kinds)}`);
    }
    console.log(`  population: ${negatives.length} negatives, ${clean} untouched`);

    const grouped = redact.redactText('postgresql://app:' + 'N'.repeat(24) + '@db.internal:5432/app');
    check('url-password keeps host and database, replaces only the password',
        grouped.text.startsWith('postgresql://app:[REDACTED:url-password#') && grouped.text.endsWith('@db.internal:5432/app'), grouped.text);

    // --- 3. the vault round trip ---------------------------------------------
    console.log('\n== vault round trip through the hooks');
    {
        const on2 = fakeOn();
        await fn.register(on2, {});
        const secret = 'sk-ant-' + 'R'.repeat(40);
        const { $, log } = fakeDollar({ repo: OTHER_REPO });

        // prompt.submit: the pasted key becomes a placeholder before next()
        let submitted = null;
        const ps = on2.find('prompt.submit').hook;
        await ps($, { text: `use ${secret} to call the api`, wait: false, origin: { kind: 'composer' } }, async (e2) => { submitted = e2; return { text: e2.text }; });
        check('prompt.submit passes a redacted prompt to next', !!submitted && !submitted.text.includes(secret) && /\[REDACTED:anthropic-key#\d+\]/.test(submitted.text), submitted && submitted.text);
        check('prompt.submit logs a count and kind, never the value', log.length === 1 && /redacted 1 pasted secret/.test(log[0]) && !log[0].includes(secret), log[0]);
        const placeholder = submitted.text.match(/\[REDACTED:anthropic-key#\d+\]/)[0];

        // prompt.submit with nothing to redact passes the same object through
        let passthrough = null;
        const e0 = { text: 'plain prompt', wait: false, origin: { kind: 'composer' } };
        await ps($, e0, async (e2) => { passthrough = e2; return { text: e2.text }; });
        check('prompt.submit with no secret hands next the identical object', passthrough === e0);

        // tool.call Bash: the placeholder is restored for the run, the output scrubbed
        const tc = on2.find('tool.call', 'tool', 'Bash').hook;
        let ran = null;
        const out = await tc($, { tool: 'Bash', tool_use_id: 't1', command: `curl -H "x-api-key: ${placeholder}" https://api.example.com` }, async (e2) => {
            ran = e2.command;
            return { ref: 7, result: { stdout: `ok key=${secret} done`, stderr: '', interrupted: false, isImage: false }, text: 'ok' };
        });
        check('tool.call restores the real value into the command that runs', ran !== null && ran.includes(secret) && !ran.includes('[REDACTED'), ran);
        check('tool.call scrubs the value back out of stdout', out.result && out.result.stdout === `ok key=${placeholder} done`, JSON.stringify(out.result));
        check('a scrubbed result drops core\'s ref and carries a context note', out.ref === undefined && Array.isArray(out.context) && out.context.some((c) => /redacted 1 credential/.test(c)), JSON.stringify(out));
        check('nothing logged contains the value', log.every((l) => !l.includes(secret)));

        // tool.call Bash with nothing to do returns the object it got (ref survives)
        const untouched = { ref: 9, result: { stdout: 'hello\n', stderr: '', interrupted: false, isImage: false }, text: 'hello' };
        const same = await tc($, { tool: 'Bash', tool_use_id: 't2', command: 'echo hello' }, async () => untouched);
        check('tool.call with nothing to do returns the exact next() object', same === untouched);

        // a deny from beneath passes through unchanged
        const denied = { deny: 'permission refused' };
        const d = await tc($, { tool: 'Bash', tool_use_id: 't3', command: 'echo hi' }, async () => denied);
        check('a deny from beneath is returned as is', d === denied);

        // pattern-based scrub with no vault entry
        const out2 = await tc($, { tool: 'Bash', tool_use_id: 't4', command: 'doppler secrets --plain' }, async () => ({
            ref: 1, result: { stdout: 'GITHUB_TOKEN=ghp_' + 'S'.repeat(36) + '\n', stderr: '', interrupted: false, isImage: false }, text: '',
        }));
        check('tool.call scrubs credential-shaped stdout it never saw pasted', out2.result.stdout.includes('[REDACTED:') && !out2.result.stdout.includes('S'.repeat(36)), out2.result.stdout);
        check('the tally moved', log.some((l) => /redacted 1 secret\(s\) from Bash output/.test(l)), log.join(' | '));
    }

    // --- 3b. a refused delete names the safe command ---------------------------
    console.log('\n== a refused delete names the safe command');
    {
        const tc = on.find('tool.call', 'tool', 'Bash').hook;
        const script = 'D:/Users/someone/.claude/scripts/safe-cleanup.js';
        const cwd = 'D:\\Users\\someone\\code\\shop';
        const installed = { [script]: 'else if (action === "build" && a) build(a, res);' };
        const refusalOf = (c) => `Permission to use Bash with command ${c} has been denied.`;
        const ask = async (command, { files = installed, deny = refusalOf(command), at = cwd } = {}) => {
            const { $ } = fakeDollar({ cwd: at, repo: OTHER_REPO, files });
            let ran = 0;
            const beneath = { deny };
            const out = await tc($, { tool: 'Bash', tool_use_id: 'd', command }, async () => { ran++; return beneath; });
            return { out, deny, ran, same: out === beneath };
        };
        const named = ['rm -rf .next', 'rm -rf dist coverage', 'cd web && rm -rf .next && npm run build', 'rm -r ./packages/a/dist/', 'rm -fr "$ROOT/.next"', 'rm --recursive build', 'rm -rf .next 2>/dev/null; ls'];
        let good = 0;
        for (const c of named) {
            const r = await ask(c);
            const ok = typeof r.out.deny === 'string' && r.out.deny.startsWith(r.deny + '\n') && r.out.deny.includes(`node "${script}" build <folder>`) && r.out.result === undefined && r.ran === 1;
            if (ok) good++;
            check(`still refused, and names the safe command: ${c}`, ok, JSON.stringify(r.out));
        }
        const plain = ['rm -rf src', 'rm -rf .next src', 'rm -rf dist && rm -rf /srv/data', 'rm -rf "$DIR"', 'rm -rf dist*', 'rm -rf node_modules', 'rm -rf ~', 'rm -rf .git', 'git branch -D topic', 'git reset --hard', 'rm dist', 'rm -rf "dist', 'echo rm -rf dist'];
        for (const c of plain) check(`refused with its own words only: ${c}`, (await ask(c)).same);
        check('no script installed: the refusal is untouched', (await ask('rm -rf .next', { files: {} })).same);
        check('an older script without build: the refusal is untouched', (await ask('rm -rf .next', { files: { [script]: 'worktree branch remote-branch' } })).same);
        check('a session outside a home folder: the refusal is untouched', (await ask('rm -rf .next', { at: 'D:\\work\\shop' })).same);
        check('a refusal that is not a permission rule is untouched', (await ask('rm -rf .next', { deny: 'PreToolUse:Bash hook error: timed out; blocking because onFailure is "block"' })).same);
        // The scorecard reads the refusal's first words: the added line must not hide one from the count.
        const { refusalKind } = require(path.join(ROOT, 'tooling', 'area-scores.js'));
        check('the scorecard still counts a refusal that carries the line', typeof refusalKind === 'function' && refusalKind((await ask('rm -rf .next')).out.deny) === 'deletion' && refusalKind(refusalOf('rm -rf .next')) === 'deletion');
        console.log(`  population: ${named.length} build-folder deletes, ${good} still refused with the line, ${plain.length} others untouched`);
    }

    // --- 4. bash rules --------------------------------------------------------
    console.log('\n== decideBash');
    const win = 'D:\\work\\claude-auto-dev';
    const posix = '/srv/claude-auto-dev';
    const denyCases = [
        ['git commit -m "x"', 'git-commit-m'],
        ['git commit -am "x"', 'git-commit-m'],
        ['git commit --message="x"', 'git-commit-m'],
        ['cd sub && git commit -sm "x"', 'git-commit-m'],
        ['GIT_AUTHOR_NAME=x git -C /tmp/w commit -m "x"', 'git-commit-m'],
        ['git commit --amend --no-edit', 'git-commit-amend'],
        ['git add -A && git commit -F msg.txt', 'git-add-all'],
        ['git add --all', 'git-add-all'],
    ];
    let denies = 0;
    for (const [cmd, rule] of denyCases) {
        const d = rules.decideBash({ command: cmd, cwd: posix, repo: AUTODEV_REPO });
        const ok = d.deny && d.rule === rule;
        if (ok) denies++;
        check(`deny in repo: ${cmd}`, ok, JSON.stringify(d).slice(0, 120));
        const elsewhere = rules.decideBash({ command: cmd, cwd: posix, repo: OTHER_REPO });
        check(`  ...and allowed outside the repo`, !elsewhere.deny && elsewhere.command === cmd, JSON.stringify(elsewhere).slice(0, 120));
    }
    console.log(`  population: ${denyCases.length} deny shapes, ${denies} denied in repo`);

    const allowCases = [
        'git commit -F .claude/commit-msg.txt',
        'git commit --file msg.txt',
        'grep -n "git commit -m" CLAUDE.md',
        'echo "never git add -A" >> notes.md',
        'git log --oneline -5',
        'git add plugins/autodev-core/hooks/fn/redact.mjs tooling/test-hooks-module.js',
        'git commit -F - <<\'EOF\'\nfix: stop using git commit -m\n\nthe rule says git add -A is banned\nEOF',
        'node -e "console.log(1)"',
    ];
    let allows = 0;
    for (const cmd of allowCases) {
        const d = rules.decideBash({ command: cmd, cwd: posix, repo: AUTODEV_REPO });
        const ok = !d.deny && d.command === cmd;
        if (ok) allows++;
        check(`allow: ${cmd.split('\n')[0]}`, ok, JSON.stringify(d).slice(0, 160));
    }
    console.log(`  population: ${allowCases.length} allow shapes, ${allows} untouched`);

    // argv-credential: unscoped, so every case runs OUTSIDE the repo. The planted
    // positives are the shapes the 30-day scan found, and the environment form
    // the reason recommends is the negative that must pass.
    const argvDeny = [
        'npx vercel deploy --prod --yes --scope team-x --token $VERCEL_TOKEN',
        'VERCEL_ORG_ID=team_x npx vercel inspect https://x.vercel.app --token=$(doppler secrets get VERCEL_TOKEN --plain)',
        'vercel env ls --token "$T"',
        'gh api user --token ${GH_TOKEN}',
        'timeout 60 vercel whoami --token `cat token.txt`',
        'some-cli --api-key ' + 'k'.repeat(24),
        'psql --password=$env:PGPASS',
        'cd app && npx vercel deploy --token $T | tail -3',
    ];
    for (const cmd of argvDeny) {
        const d = rules.decideBash({ command: cmd, cwd: posix, repo: OTHER_REPO });
        check(`argv-credential denies outside the repo: ${cmd.slice(0, 60)}`, !!d.deny && d.rule === 'argv-credential' && d.deny.includes('VERCEL_TOKEN='), JSON.stringify(d).slice(0, 160));
    }
    const argvAllow = [
        'VERCEL_TOKEN="$(doppler secrets get VERCEL_TOKEN --plain)" vercel deploy --prod',
        'vercel deploy --prod --yes --scope team-x',
        'grep -rn -- "--token" memory',
        'vercel deploy --token <your-token>',
        'node tokenize.js --tokenizer $TOK --token-budget 5000',
        'docker login --password-stdin -u me',
        'some-cli --token --environment-file .env',
        'some-cli --token short',
        'cat <<EOF\nuse --token $VERCEL_TOKEN never\nEOF',
    ];
    for (const cmd of argvAllow) {
        const d = rules.decideBash({ command: cmd, cwd: posix, repo: OTHER_REPO });
        check(`argv-credential allows: ${cmd.split('\n')[0].slice(0, 60)}`, !d.deny && d.command === cmd, JSON.stringify(d).slice(0, 160));
    }
    console.log(`  population: ${argvDeny.length} argv-credential positives, ${argvAllow.length} negatives`);
    // One pattern: the deny and the redaction read the same flag source.
    const cliFlag = redact.PATTERNS.find((p) => p.name === 'cli-flag-secret');
    check('redact cli-flag-secret is built from CREDENTIAL_FLAG, and its source is unchanged', !!cliFlag
        && cliFlag.re.source.includes(redact.CREDENTIAL_FLAG)
        && cliFlag.re.source === String.raw`((?<![A-Za-z0-9_-])--?(?:token|access[-_]?token|auth[-_]?token|api[-_]?key|secret|password|passwd|pwd)(?:=|\s+)["']?)([^\s"']{12,})`, cliFlag ? cliFlag.re.source : 'missing');

    const dop = rules.decideBash({ command: 'doppler secrets delete OLD_KEY --project app-x --config prd --yes | tail -3', cwd: posix, repo: OTHER_REPO });
    check('doppler delete gains --silent inside its own segment', dop.command === 'doppler secrets delete --silent OLD_KEY --project app-x --config prd --yes | tail -3' && dop.rules.includes('doppler-silent'), dop.command);
    const dop2 = rules.decideBash({ command: 'doppler secrets set K=v --silent --project p --config prd', cwd: posix, repo: OTHER_REPO });
    check('doppler set already silent is untouched', dop2.command === 'doppler secrets set K=v --silent --project p --config prd' && dop2.rules.length === 0);
    const dop3 = rules.decideBash({ command: 'doppler secrets --project p --config prd --only-names', cwd: posix, repo: OTHER_REPO });
    check('doppler read is untouched', dop3.rules.length === 0);

    // msys-pathconv is a DENY whose reason carries the command to run, never a
    // rewrite: a prefix the model did not write changes the permission prefix.
    const rev = rules.decideBash({ command: 'git cat-file -p origin/main:.github/workflows/ci.yml', cwd: win, repo: OTHER_REPO });
    check('dot-leading rev:path on Windows is denied with the prefixed command in the reason',
        rev.deny && rev.rule === 'msys-pathconv' && rev.deny.includes('`MSYS_NO_PATHCONV=1 git cat-file -p origin/main:.github/workflows/ci.yml`'), JSON.stringify(rev).slice(0, 200));
    // heredoc-backslash: every `\\` in a quoted heredoc body reaches bash as `\`
    // on Windows. The first positive is the real recurrence of 2026-09-29, a
    // catalog edit whose `\\b` arrived as a backspace, trimmed of its paths.
    {
        const planted = String.raw`cat > edit-catalog.js <<'EOF'
'use strict';
const fs = require('fs');
C('external-assumed').anchors = [{ kind: 'rule', re: '\\b5b\\b|research before' }];
EOF
node edit-catalog.js tooling/mistake-classes.json`;
        const hbDeny = [
            ['the planted 09-29 recurrence', planted],
            ['a python stdin script', String.raw`python - <<'PY'
import re
print(re.sub('\\s+', ' ', 'a  b'))
PY`],
            ['a double-quoted delimiter', String.raw`node - <<"JS"
console.log('C:\\Users')
JS`],
            ['an indented terminator after <<-', String.raw`cat > a.py <<-'EOF'
	x = '\\d+'
	EOF`],
        ];
        const hbAllow = [
            ['the planted command in a POSIX cwd', planted, posix],
            ['one backslash in a quoted body', String.raw`node - <<'EOF'
console.log(/\d+/.test('7'))
EOF`, win],
            ['an unquoted heredoc, where bash itself halves', String.raw`cat > a.txt <<EOF
a\\b
EOF`, win],
            ['a single-quoted argument (measured too imprecise)', String.raw`grep -E 'a\\|b' f.txt`, win],
            ['`\\` after the terminator', String.raw`cat > a.txt <<'EOF'
plain
EOF
echo 'x\\y'`, win],
        ];
        let hbDenied = 0;
        for (const [name, cmd] of hbDeny) {
            const d = rules.decideBash({ command: cmd, cwd: win, repo: OTHER_REPO });
            const ok = !!d.deny && d.rule === 'heredoc-backslash';
            if (ok) hbDenied++;
            check(`heredoc-backslash denies ${name}`, ok, JSON.stringify(d).slice(0, 200));
        }
        let hbAllowed = 0;
        for (const [name, cmd, cwd] of hbAllow) {
            const d = rules.decideBash({ command: cmd, cwd, repo: OTHER_REPO });
            const ok = !d.deny;
            if (ok) hbAllowed++;
            check(`heredoc-backslash allows ${name}`, ok, JSON.stringify(d).slice(0, 200));
        }
        console.log(`  population: ${hbDeny.length} heredoc-backslash positives, ${hbDenied} denied, ${hbAllow.length} negatives, ${hbAllowed} untouched`);
        const why = rules.decideBash({ command: planted, cwd: win, repo: OTHER_REPO }).deny || '';
        check('the heredoc-backslash reason quotes the first line holding \\\\ and names the Write tool',
            why.includes(String.raw`re: '\\b5b\\b|research before'`) && why.includes("<<'EOF'") && why.includes('Write tool'), why.slice(0, 300));
        check('halvedHeredocLine answers null for a command with no heredoc', rules.halvedHeredocLine(String.raw`echo 'a\\b'`) === null);
        const inRepo = rules.decideBash({ command: 'git commit -m "x" && ' + planted, cwd: win, repo: AUTODEV_REPO });
        check('a whole-command deny is decided before the segment rules', inRepo.rule === 'heredoc-backslash', JSON.stringify(inRepo).slice(0, 200));
    }
    const rev2 = rules.decideBash({ command: 'git show origin/main:.gitignore | head -3', cwd: win, repo: OTHER_REPO });
    check('git show rev:.file on Windows is denied naming its own segment, not the pipe tail',
        rev2.deny && rev2.deny.includes('`MSYS_NO_PATHCONV=1 git show origin/main:.gitignore`') && !rev2.deny.includes('head -3'), JSON.stringify(rev2).slice(0, 200));
    const untouchedRev = [
        ['rev:path without a leading dot', 'git show origin/main:scripts/preflight.js', win],
        ['rev:./path', 'git show origin/main:./prd.json', win],
        ['the same read on a posix cwd', 'git cat-file -p origin/main:.gitignore', posix],
        ['an already-prefixed read', 'MSYS_NO_PATHCONV=1 git show origin/main:.gitignore', win],
    ];
    for (const [name, cmd, cwd] of untouchedRev) {
        const d = rules.decideBash({ command: cmd, cwd, repo: OTHER_REPO });
        check(`${name} is untouched`, !d.deny && d.command === cmd && d.rules.length === 0, JSON.stringify(d).slice(0, 160));
    }
    // worktree-placement: unscoped, so every case is another repository. The
    // positives are the shapes the 30-day scan refused, rebuilt under a fake
    // home: a sibling beside the repo, a literal cd first, a -C, a quoted path
    // with a space, a `~/` cd. Each refusal must name the placed path, and the
    // command it hands back must itself pass. The negatives are the placed
    // forms, what the text cannot state, and text that only mentions the command.
    const WT_ROOT = 'C:\\Users\\me\\code\\app';
    const WT_REPO = { root: WT_ROOT, remote: 'git@github.com:someone/app.git', internal: false, name: null };
    const WT_CWD = 'C:\\Users\\me\\code\\app\\.claude\\worktrees\\a';
    const CODE_ROOT = 'C:\\Users\\me\\code';
    const POSIX_REPO = { root: '/home/me/code/app', remote: null, internal: false, name: null };
    const wtDeny = [
        // [name, command, cwd, repo, the placed path the refusal must name]
        ['a sibling from the repo root', 'git worktree add ../app-wt-polish -b claude/polish origin/main', WT_ROOT, WT_REPO, 'C:/Users/me/code/app/.claude/worktrees/app-wt-polish'],
        ['a sibling by absolute path from a worktree cwd', 'git worktree add C:/Users/me/code/app-deploy HEAD', WT_CWD, WT_REPO, 'C:/Users/me/code/app/.claude/worktrees/app-deploy'],
        ['inside the repo but outside .claude/worktrees', 'git worktree add wt/x -b x', WT_ROOT, WT_REPO, 'C:/Users/me/code/app/.claude/worktrees/x'],
        ['an MSYS cd first, from the code root with no repo', 'cd /c/Users/me/code/app && git worktree add ../x', CODE_ROOT, null, 'C:/Users/me/code/app/.claude/worktrees/x'],
        ['a quoted -C and a quoted path with a space', 'git -C "C:/Users/me/code/app" worktree add "C:/Users/me/code/app wt" 2>&1 | tail -2', CODE_ROOT, null, 'C:/Users/me/code/app/.claude/worktrees/app wt'],
        ['a ~/ cd, then an absolute sibling on the next line', 'cd ~/code/app\ngit worktree add -b fix/x "C:/Users/me/code/.wt-x" origin/main', WT_CWD, WT_REPO, 'C:/Users/me/code/app/.claude/worktrees/.wt-x'],
        ['a ~/ on both -C and the path', 'git -C ~/code/app worktree add ~/code/app-wt -b b', WT_CWD, WT_REPO, 'C:/Users/me/code/app/.claude/worktrees/app-wt'],
        ['git.exe behind an env prefix, on posix', 'GIT_TRACE=0 git.exe worktree add ../b', '/home/me/code/app', POSIX_REPO, '/home/me/code/app/.claude/worktrees/b'],
        ['a redirection before the path', 'git worktree add 2>/dev/null ../app-wt4 -b b', WT_ROOT, WT_REPO, 'C:/Users/me/code/app/.claude/worktrees/app-wt4'],
    ];
    let wtDenied = 0;
    for (const [name, cmd, cwd, repo, placed] of wtDeny) {
        const d = rules.decideBash({ command: cmd, cwd, repo });
        const ok = !!d.deny && d.rule === 'worktree-placement' && d.deny.includes(placed);
        if (ok) wtDenied++;
        check(`worktree-placement denies ${name}`, ok, JSON.stringify(d).slice(0, 260));
        const named = d.deny ? (d.deny.match(/`([^`]+)`$/) || [])[1] : undefined;
        const again = named ? rules.decideBash({ command: named, cwd, repo }) : null;
        check('  ...and the command it names passes', !!again && again.rule !== 'worktree-placement' && !again.deny, named);
    }
    const quoted = rules.decideBash({ command: wtDeny[4][1], cwd: CODE_ROOT, repo: null });
    check('the named command drops the redirection and quotes the path with a space',
        String(quoted.deny).endsWith('`git -C C:/Users/me/code/app worktree add "C:/Users/me/code/app/.claude/worktrees/app wt"`'), quoted.deny);

    const split = rules.decideBash({ command: 'git worktree add ../app-wt3 -b b 2> err.txt', cwd: WT_ROOT, repo: WT_REPO });
    check('a separated redirection loses its target in the named command',
        String(split.deny).endsWith('`git -C C:/Users/me/code/app worktree add C:/Users/me/code/app/.claude/worktrees/app-wt3 -b b`'), split.deny);

    const wtAllow = [
        ['the placed form', 'git worktree add .claude/worktrees/polish -b claude/polish origin/main', WT_ROOT, WT_REPO],
        ['../x from a worktree cwd, which lands in .claude/worktrees', 'git worktree add ../b -b b', WT_CWD, WT_REPO],
        ['a -C with an absolute placed path', 'git -C /c/Users/me/code/app worktree add /c/Users/me/code/app/.claude/worktrees/y -b y', CODE_ROOT, null],
        ['a path from a variable', 'git worktree add "$W" -b b', WT_ROOT, WT_REPO],
        ['a path from a command substitution', 'git worktree add $(mktemp -d)/x HEAD', WT_ROOT, WT_REPO],
        ['a temp dir on posix', 'git worktree add /tmp/export-x HEAD', '/home/me/code/app', POSIX_REPO],
        ['a temp dir on Windows', 'git worktree add C:/Users/me/AppData/Local/Temp/gate-x HEAD', WT_ROOT, WT_REPO],
        ['an MSYS /tmp on Windows, which Git Bash maps elsewhere', 'git worktree add /tmp/x HEAD', WT_ROOT, WT_REPO],
        ['a cd nobody can read stops the check', 'cd "$REPO" && git worktree add ../x', CODE_ROOT, null],
        ['~user is another home', 'cd ~other/code/app && git worktree add ../x', WT_CWD, WT_REPO],
        ['~/ with no home in the cwd', 'cd ~/code/app && git worktree add ../x', 'D:\\work\\app', { root: 'D:\\work\\app', remote: null }],
        ['no repo, no cd, no -C: nothing to measure against', 'git worktree add ../x', CODE_ROOT, null],
        ['--git-dir is not read', 'git --git-dir=/c/x/.git worktree add ../y', WT_ROOT, WT_REPO],
        ['an unbalanced quote fails open', 'git worktree add "../x', WT_ROOT, WT_REPO],
        ['worktree list', 'git worktree list', WT_ROOT, WT_REPO],
        ['a grep for the command', 'grep -n "git worktree add ../x" notes.md', WT_ROOT, WT_REPO],
        ['the command in a heredoc body', 'cat <<EOF\ngit worktree add ../x\nEOF', WT_ROOT, WT_REPO],
    ];
    let wtAllowed = 0;
    for (const [name, cmd, cwd, repo] of wtAllow) {
        const d = rules.decideBash({ command: cmd, cwd, repo });
        const ok = !d.deny && d.command === cmd;
        if (ok) wtAllowed++;
        check(`worktree-placement allows ${name}`, ok, JSON.stringify(d).slice(0, 200));
    }
    console.log(`  population: ${wtDeny.length} worktree-placement positives, ${wtDenied} denied, ${wtAllow.length} negatives, ${wtAllowed} untouched`);
    // A context without the fields decideBash adds still fails open.
    check('misplacedWorktree with an empty context answers null', rules.misplacedWorktree('git worktree add ../x', {}) === null);
    check('shellWords returns null on an unbalanced quote', rules.shellWords('git worktree add "x') === null);

    // No rewrite may change a command's first token (the permission prefix).
    const rewriteRules = rules.RULES.filter((r) => r.kind === 'rewrite');
    console.log(`  population: ${rules.RULES.length} rules, ${rewriteRules.length} rewrite(s), ${rules.RULES.length - rewriteRules.length} deny(s)`);
    for (const r of rewriteRules) {
        const sample = r.id === 'doppler-silent' ? 'doppler secrets set K=v --project p --config prd' : null;
        if (!sample) { check(`rewrite ${r.id} has a first-token sample in this suite`, false, 'add one'); continue; }
        const out = r.apply(sample, { windows: true, inRepo: true });
        check(`rewrite ${r.id} keeps the first token`, out.trim().split(/\s+/)[0] === sample.trim().split(/\s+/)[0], out);
    }

    check('isAutodevRepo matches the remote path', rules.isAutodevRepo({ root: '/x/y', remote: 'git@github.com:o/claude-auto-dev.git' }));
    check('isAutodevRepo matches the tree name without a remote', rules.isAutodevRepo({ root: '/x/claude-auto-dev', remote: null }));
    check('isAutodevRepo rejects a null repo', !rules.isAutodevRepo(null));
    check('isAutodevRepo rejects another repo', !rules.isAutodevRepo(OTHER_REPO));

    // the hook threads the decision: a deny returns { deny }, a rewrite hands
    // next the rewritten command and adds a context note without dropping ref
    {
        const on3 = fakeOn();
        await fn.register(on3, {});
        const tc = on3.find('tool.call', 'tool', 'Bash').hook;
        const { $: $repo, log } = fakeDollar({ cwd: posix, repo: AUTODEV_REPO });
        let nextCalled = false;
        const d = await tc($repo, { tool: 'Bash', tool_use_id: 't5', command: 'git commit -m "x"' }, async () => { nextCalled = true; return { ref: 1, result: {} }; });
        check('hook denies git commit -m in this repo without calling next', !nextCalled && typeof d.deny === 'string' && d.deny.includes('git-commit-m'), JSON.stringify(d));
        check('the deny is logged by rule id only', log.some((l) => /denied a Bash call \(git-commit-m\)/.test(l)), log.join(' | '));

        const { $: $win } = fakeDollar({ cwd: win, repo: OTHER_REPO });
        let winNext = false;
        const w = await tc($win, { tool: 'Bash', tool_use_id: 't6', command: 'git show HEAD:.gitignore' }, async () => { winNext = true; return { ref: 3, result: {} }; });
        check('hook denies a dot-leading rev:path read on Windows without calling next, naming the command to run',
            !winNext && typeof w.deny === 'string' && w.deny.includes('MSYS_NO_PATHCONV=1 git show HEAD:.gitignore'), JSON.stringify(w).slice(0, 220));

        const { $: $any } = fakeDollar({ cwd: posix, repo: OTHER_REPO });
        let ranWith = null;
        const r = await tc($any, { tool: 'Bash', tool_use_id: 't7', command: 'doppler secrets delete OLD --project p --config prd --yes' }, async (e2) => { ranWith = e2.command; return { ref: 3, result: { stdout: '', stderr: '', interrupted: false, isImage: false }, text: '' }; });
        check('hook hands next the rewritten command', ranWith === 'doppler secrets delete --silent OLD --project p --config prd --yes', ranWith);
        check('a rewrite keeps core\'s ref and adds one context note', r.ref === 3 && Array.isArray(r.context) && r.context.length === 1 && /--silent/.test(r.context[0]), JSON.stringify(r));

        const { $: $wt, log: wtLog } = fakeDollar({ cwd: WT_ROOT, repo: WT_REPO });
        let wtNext = false;
        const wd = await tc($wt, { tool: 'Bash', tool_use_id: 't8', command: 'git worktree add ../app-wt -b b' }, async () => { wtNext = true; return { ref: 4, result: {} }; });
        check('hook denies a sibling worktree without calling next, naming the placed command',
            !wtNext && typeof wd.deny === 'string' && wd.deny.includes('`git -C C:/Users/me/code/app worktree add C:/Users/me/code/app/.claude/worktrees/app-wt -b b`'), JSON.stringify(wd).slice(0, 260));
        check('the worktree deny is logged by rule id only', wtLog.some((l) => /denied a Bash call \(worktree-placement\)/.test(l)), wtLog.join(' | '));
    }

    // --- 5. attribution --------------------------------------------------------
    console.log('\n== attribution.text');
    {
        const on4 = fakeOn();
        await fn.register(on4, {});
        const at = on4.find('attribution.text', 'kind', 'commit').hook;
        const { $ } = fakeDollar();
        const r = await at($, { kind: 'commit', text: 'Co-Authored-By: Claude <noreply@example.com>' }, async () => ({ text: 'unused' }));
        check('the commit trailer becomes empty text', r && r.text === '', JSON.stringify(r));
        check('no hook is registered for the pr footer', !on4.find('attribution.text', 'kind', 'pr'));
    }

    // --- 6. sprint status: parity with prd-states.js, then the line ----------
    console.log('\n== sprint status');
    const fixtures = {
        flatAllStates: { stories: {
            a: { passes: true }, b: { passes: null }, c: { passes: false }, d: { passes: 'deferred' },
            e: { passes: 'needs-setup' }, f: {}, g: { passes: 'maybe' }, h: null,
        } },
        nonObjectEntries: { stories: {
            a: { passes: null }, n: null, f: false, z: 0, s: 'x', arr: [], num: 42,
        } },
        nested: { sprints: [
            { id: 1, stories: { 'S1-001': { passes: true }, 'S1-002': { passes: null } } },
            { id: 2, stories: { 'S1-002': { passes: true }, 'S2-001': { passes: false } } },
        ], stories: { legacy: { passes: null } } },
        nestedWithoutStories: { sprints: [{ id: 1 }], stories: { x: { passes: null } } },
        empty: {},
        nullFile: null,
        wrongType: 'not an object',
        arrayStories: { stories: [{ passes: true }, { passes: null }] },
    };
    let parity = 0;
    for (const [name, prd] of Object.entries(fixtures)) {
        const mine = JSON.stringify(status.summarise(status.storiesOf(prd)));
        const theirs = JSON.stringify(prdStates.summarise(prdStates.storiesOf(prd)));
        const ok = mine === theirs;
        if (ok) parity++;
        check(`parity with prd-states.js: ${name}`, ok, `mine=${mine}\n       theirs=${theirs}`);
    }
    console.log(`  population: ${Object.keys(fixtures).length} fixtures, ${parity} identical`);

    const tally = { redacted: 2, denied: 1, rewritten: 0 };
    const line = status.formatStatus({ counts: status.summarise(status.storiesOf(fixtures.flatAllStates)), tally });
    // 2 pending: `b` (null) and `f` (no passes key). `h` (a null story) is
    // malformed and joins `g` as unrecognised, which is what prd-states.js
    // counts too; the parity check above is the authority.
    check('status names every non-zero state', /2 pending/.test(line) && /1 failed/.test(line) && /1 needs-setup/.test(line) && /1 deferred/.test(line) && /2 UNRECOGNISED/.test(line) && /1\/8 done/.test(line), line);
    check('status carries the tally', /redacted 2 · denied 1 · rewrote 0/.test(line), line);
    check('status without prd.json says so', /no prd\.json/.test(status.formatStatus({ counts: null, tally })));
    check('status with an empty prd says no stories found', /no stories found/.test(status.formatStatus({ counts: status.summarise({}), tally })));

    {
        const on5 = fakeOn();
        await fn.register(on5, {});
        const ss = on5.find('session.start').hook;
        const files = { 'prd.json': JSON.stringify({ stories: { a: { passes: null }, b: { passes: null }, c: { passes: false } } }) };
        const { $, status: pinned } = fakeDollar({ files });
        let nexted = false;
        const r = await ss($, { cwd: '/x' }, async (e2) => { nexted = true; return { cwd: e2.cwd }; });
        check('session.start pins a status line from prd.json and calls next', nexted && r.cwd === '/x' && pinned.length === 1 && /2 pending · 1 failed/.test(pinned[0]), pinned[0]);

        const { $: $nofile, status: pinned2 } = fakeDollar({ files: {} });
        await ss($nofile, { cwd: '/x' }, async (e2) => ({ cwd: e2.cwd }));
        check('session.start without prd.json still pins a line', pinned2.length === 1 && /no prd\.json/.test(pinned2[0]), pinned2[0]);

        const { $: $broken, status: pinned3 } = fakeDollar({ failFs: true });
        let nexted3 = false;
        await ss($broken, { cwd: '/x' }, async (e2) => { nexted3 = true; return { cwd: e2.cwd }; });
        check('a failing $.fs never stops next from running', nexted3 && pinned3.length === 1, pinned3[0]);

        const tcmp = on5.find('turn.complete').hook;
        const { $: $t, status: pinned4 } = fakeDollar({ files });
        const rt = await tcmp($t, { answer: 'done', durationMs: 10, aborted: false, turnId: 'x', reason: 'answer' }, async () => ({ text: 'done' }));
        check('turn.complete refreshes the status and returns next\'s text', rt.text === 'done' && pinned4.length === 1 && /2 pending/.test(pinned4[0]), JSON.stringify(rt));
    }

    // --- 7. the scanner's rule: `$` is never a value ---------------------------
    console.log('\n== source discipline');
    // Comments are stripped first: the entry's own header explains the rule
    // by quoting `$`, and a stale comment must not select or excuse anything.
    const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const src = code(fs.readFileSync(ENTRY, 'utf8'));
    // `$` followed by anything but `.noun` is `$` as a value: passed, returned,
    // bound. The legal shapes are `$.noun.event(`, the hook parameter
    // `($, e, next)`, and a template literal's `${`.
    const dollarUses = src.match(/(?<![\w$])\$(?![\w${])[^\n]{0,12}/g) || [];
    const illegal = dollarUses.filter((u) => !/^\$\./.test(u) && !/^\$,\s*e,\s*next\)/.test(u));
    check('the entry never uses $ except as $.noun.event(...) or the hook parameter', illegal.length === 0, JSON.stringify(illegal));
    const helpers = ['redact.mjs', 'bash-rules.mjs', 'sprint-status.mjs'];
    let pure = 0;
    for (const h of helpers) {
        const s = code(fs.readFileSync(path.join(FN_DIR, h), 'utf8'));
        const ok = !/\$\.(ui|fs|session|store|model|http|tool|mcp|agent|clock|audio|prompt|turn)\./.test(s);
        if (ok) pure++;
        check(`helper ${h} makes no $ call`, ok);
    }
    console.log(`  population: ${helpers.length} helpers, ${pure} pure`);

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
