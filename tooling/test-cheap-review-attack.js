#!/usr/bin/env node
// Tests for `cheap-review.js attack`: the adversarial pass that writes an
// advisory claims file, never a receipt merge-lock.js accepts.
// Run: node tooling/test-cheap-review-attack.js
// Exits 1 on any failure, 0 when all pass.
//
// THE SUBJECT RUNS AS A SUBPROCESS against a gh stub (AUTODEV_GH_BIN) and a
// reviewer stub (AUTODEV_REVIEWER_CMD) whose reply STUB_MODE picks. The diff
// comes from a real local git repo in a scratch dir. No network, no model call.
// The claims files it writes are then handed to merge-lock.js's own checkers.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const SUBJECT = path.join(SCRIPTS, 'cheap-review.js');
const cr = require(SUBJECT);
const ml = require(path.join(SCRIPTS, 'merge-lock.js'));

let pass = 0;
let fail = 0;
const failures = [];
function check(label, ok, detail) {
    if (ok) pass++;
    else { fail++; failures.push(label); }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `  (${detail})` : ''}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crat'));
const REPO = 'Acme/Widget';
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });

/** A repo with main and one branch commit writing `files`; returns { dir, head }. */
function repo(name, files) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    git(dir, 'checkout', '-q', '-b', 'main');
    fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'feat/x');
    for (const [f, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.writeFileSync(path.join(dir, f), text);
    }
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'change');
    return { dir, head: git(dir, 'rev-parse', 'HEAD').stdout.trim() };
}

const QUOTE = 'if (n > 0) return total / n;';
const MAIN = repo('main', { 'src/avg.js': `function avg(xs) {\n  const n = xs.length;\n  let total = 0;\n  for (const x of xs) total += x;\n  ${QUOTE}\n}\nmodule.exports = avg;\n` });

const GH = path.join(root, 'gh-stub.js');
fs.writeFileSync(GH, `'use strict';
const fs = require('fs');
const a = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(process.env.CR_GH_STATE, 'utf8'));
if (a[0] === 'pr' && a[1] === 'view') { process.stdout.write(JSON.stringify(st)); return; }
process.exitCode = 1;
`);

const REV = path.join(root, 'reviewer-stub.js');
fs.writeFileSync(REV, `'use strict';
const fs = require('fs');
const path = require('path');
const dir = process.env.STUB_DIR;
const mode = process.env.STUB_MODE;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
    fs.writeFileSync(path.join(dir, 'called'), 'x');
    fs.writeFileSync(path.join(dir, 'stdin.txt'), input);
    fs.writeFileSync(path.join(dir, 'env.json'), JSON.stringify(Object.keys(process.env)));
    const out = (findings) => process.stdout.write(JSON.stringify({ verdict: findings.length ? 'request_changes' : 'approve', findings, checked_clean: [], acceptance: [] }));
    const claim = (o) => Object.assign({ severity: 'P1', file: 'src/avg.js', line: 5, input: 'avg([])', wrong_result: 'returns undefined, not 0', quote: ${JSON.stringify(QUOTE)} }, o);
    if (mode === 'claims') out([claim({ severity: 'P0' }), claim({ severity: 'P2', input: 'avg([NaN])', wrong_result: 'NaN', quote: 'return made.up(line);' })]);
    else if (mode === 'none') out([]);
    else if (mode === 'escalate-empty') process.stdout.write(JSON.stringify({ verdict: 'escalate', findings: [], checked_clean: [], acceptance: [] }));
    else if (mode === 'weak-quotes') out([claim({ quote: 'n > 0' }), claim({ quote: '+  ' + ${JSON.stringify(QUOTE)} })]);
    else if (mode === 'review-shape') out([{ severity: 'P1', file: 'src/avg.js', line: 5, why: 'empty input' }]);
    else if (mode === 'blank-input') out([claim({ input: '  ' })]);
    else if (mode === 'garbage') process.stdout.write('this PR is broken, trust me');
    else if (mode === 'exit1') { process.stderr.write('error: quota\\n'); process.exitCode = 1; }
});
`);

let counter = 0;
function run({ mode = 'claims', args = [], env = {}, target = MAIN, ghHead, cmd = 'subcommand' } = {}) {
    const dir = path.join(root, `run-${++counter}`);
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, 'claims.json');
    const state = path.join(dir, 'gh.json');
    fs.writeFileSync(state, JSON.stringify({ baseRefName: 'main', body: 'Adds avg.', headRefName: 'feat/x', headRefOid: ghHead || target.head }));
    const e = Object.assign({}, process.env, {
        AUTODEV_GH_BIN: GH, CR_GH_STATE: state, AUTODEV_REVIEWER_CMD: `"${process.execPath}" "${REV}"`,
        AUTODEV_REVIEWER_ENV: 'STUB_MODE,STUB_DIR', STUB_MODE: mode, STUB_DIR: dir, CRAT_PRIVATE_MARK: 'do-not-forward', ANTHROPIC_API_KEY: '',
    }, env);
    const argv = [SUBJECT, cmd === 'subcommand' ? 'attack' : cmd, '--repo', REPO, '--pr', '9', '--head', target.head, '--repo-dir', target.dir, '--out', out, ...args];
    const r = spawnSync(process.execPath, argv, { env: e, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    let doc = null;
    try { doc = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { doc = null; }
    const stdin = fs.existsSync(path.join(dir, 'stdin.txt')) ? fs.readFileSync(path.join(dir, 'stdin.txt'), 'utf8') : null;
    return { r, doc, out, dir, called: fs.existsSync(path.join(dir, 'called')), stdin };
}
const target = { repo: REPO, pr: 9, head: MAIN.head };

// ---------------------------------------------------------------------------
// The claims file.
// ---------------------------------------------------------------------------
const A = run({ mode: 'claims' });
{
    const d = A.doc || {};
    check('claims: exit 0 and a claims file', A.r.status === 0 && A.doc !== null, `exit ${A.r.status} ${A.r.stderr}`);
    check('claims file: kind attack-claims, advisory true, the notice, status claims', d.schema === 1 && d.kind === cr.ATTACK_KIND && d.kind === 'attack-claims' && d.advisory === true && /unverified lead/.test(d.notice) && d.status === 'claims', JSON.stringify(d).slice(0, 300));
    check('claims file: no verdict, findings or acceptance key, so nothing reads it as a review', !('verdict' in d) && !('findings' in d) && !('acceptance' in d), Object.keys(d).join(','));
    check('claims file: repo, pr, head, reviewer and timing are set', d.repo === REPO && d.pr === 9 && d.head === MAIN.head && d.reviewer === 'node' && typeof d.ms === 'number' && typeof d.started_at === 'string' && d.diff_lines > 0);
    const c = Array.isArray(d.claims) ? d.claims : [];
    check('claims: each gives the input, the wrong result, the severity and the quoted line', c.length === 2 && c.every((x) => x.input && x.wrong_result && x.quote && ['P0', 'P1', 'P2'].includes(x.severity)), JSON.stringify(c));
    check('claims: quote_in_diff is true for a quote from the diff and false for an invented one', c.length === 2 && c[0].quote_in_diff === true && c[1].quote_in_diff === false, JSON.stringify(c.map((x) => x.quote_in_diff)));
    check('claims: the secret scan ran and found nothing', d.secret_scan && d.secret_scan.ran === true && d.secret_scan.hits === 0, JSON.stringify(d.secret_scan));
    check('claims: stdout says the output is advisory', /attack: claims .*Advisory: check every claim against the code/.test(A.r.stdout), A.r.stdout);
}
{
    const p = A.stdin || '';
    check('prompt: begins with the measured ATTACK text, verbatim', p.startsWith(cr.ATTACK) && cr.ATTACK.startsWith('You are an attacker, not a reviewer.'), p.slice(0, 120));
    check('prompt: asks for input, wrong_result and quote in each finding', /"input":.*"wrong_result":.*"quote":/.test(p));
    check('prompt: the diff travels inside the nonce fences', /<<<DIFF-[0-9a-f]{12}\n[\s\S]*if \(n > 0\) return total \/ n;[\s\S]*DIFF-[0-9a-f]{12}>>>/.test(p));
    const env = A.called ? JSON.parse(fs.readFileSync(path.join(A.dir, 'env.json'), 'utf8')) : [];
    check('env allowlist: a variable outside the allowlist never reaches the attacker', A.called && !env.includes('CRAT_PRIVATE_MARK') && env.includes('STUB_MODE'), env.join(','));
    // Control: the same stub under `review` gets no attack text.
    const R = run({ mode: 'none', cmd: 'review' });
    check('control: review mode sends no attack text and keeps the why format', R.stdin !== null && !R.stdin.includes('You are an attacker') && /"why":/.test(R.stdin) && !/"wrong_result"/.test(R.stdin));
}
{
    const N = run({ mode: 'none' });
    check('none: an attacker with no claims is exit 0, status none, empty claims', N.r.status === 0 && N.doc && N.doc.status === 'none' && N.doc.claims.length === 0, `exit ${N.r.status}`);
}

{
    const W = run({ mode: 'weak-quotes' });
    const c = (W.doc && W.doc.claims) || [];
    check('quote_in_diff: a short fragment "n > 0" is false, a quote with its "+" prefix kept is true', c.length === 2 && c[0].quote_in_diff === false && c[1].quote_in_diff === true, JSON.stringify(c.map((x) => x.quote_in_diff)));
    const diff = 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,2 +1,2 @@\n-const removedLineHere = 1;\n+const added = 2;\n keep = 3;\n';
    check('quoteInDiff: a removed line is false, an added or context line is true, a long fragment of one is true, a header is false',
        cr.quoteInDiff('const removedLineHere = 1;', diff) === false && cr.quoteInDiff('const added = 2;', diff) === true && cr.quoteInDiff('keep = 3;', diff) === true
        && cr.quoteInDiff('const added =', diff) === true && cr.quoteInDiff('= 2', diff) === false && cr.quoteInDiff('a/x.js b/x.js', diff) === false && cr.quoteInDiff('', diff) === false);
}

// ---------------------------------------------------------------------------
// Fails to status failed, exit 3, never a receipt.
// ---------------------------------------------------------------------------
function failed(label, x, re, { called } = {}) {
    const d = x.doc || {};
    const ok = x.r.status === 3 && d.kind === 'attack-claims' && d.status === 'failed' && re.test(d.reason || '') && d.claims.length === 0 && !('verdict' in d)
        && (called === undefined || x.called === called);
    check(label, ok, `exit ${x.r.status} status ${d.status} reason ${d.reason} called ${x.called} ${x.r.stderr}`);
}
failed('fail: findings in the review shape (why, no input) are invalid output', run({ mode: 'review-shape' }), /^invalid-output: findings\[0\] must have exactly severity, file, line, input, wrong_result, quote/);
failed('fail: a blank input is invalid output', run({ mode: 'blank-input' }), /^invalid-output: findings\[0\]\.input must be a non-empty string/);
failed('fail: an escalate with no claim is no answer, not a clean diff', run({ mode: 'escalate-empty' }), /^attacker-escalated/, { called: true });
failed('fail: prose instead of JSON is invalid output', run({ mode: 'garbage' }), /^invalid-output/);
failed('fail: a reviewer exit 1 is failed', run({ mode: 'exit1' }), /^reviewer-exit-1: error: quota/);
failed('fail: a PR head other than --head is failed and the attacker is not called', run({ ghHead: 'e'.repeat(40) }), /^head-mismatch/, { called: false });
{
    // Built at run time so no credential-shaped literal sits in this file.
    const key = 'ghp_' + 'Q7'.repeat(18);
    const sec = repo('secret', { 'src/cfg.js': `const token = '${key}';\nmodule.exports = token;\n` });
    failed('fail: a credential in the diff is failed and nothing is sent', run({ target: sec }), /^secret-found: /, { called: false });
}
{
    const line = 'x'.repeat(120);
    const big = repo('big', { 'src/big.js': Array.from({ length: 1400 }, (_, i) => `// ${i} ${line}`).join('\n') + '\n' });
    failed('fail: a prompt over the 150,000 byte cap is failed and nothing is sent', run({ target: big }), /^prompt-too-large: \d+ bytes, over 150000/, { called: false });
    failed('fail: a diff over --max-lines is failed and nothing is sent', run({ target: big, args: ['--max-lines', '100'] }), /^diff-too-large/, { called: false });
}
failed('fail: agy named in AUTODEV_REVIEWER_CMD runs unsandboxed, so nothing is sent', run({ env: { AUTODEV_REVIEWER_CMD: path.join(root, 'nowhere', 'agy') } }), /^reviewer-not-sandboxed/, { called: false });

// ---------------------------------------------------------------------------
// Usage.
// ---------------------------------------------------------------------------
{
    const c = run({ args: ['--comment'] });
    check('usage: --comment is exit 2: claims are not posted', c.r.status === 2 && /--comment does not apply to attack/.test(c.r.stderr) && !c.called && c.doc === null, `exit ${c.r.status} ${c.r.stderr}`);
    const p = run({ args: ['--prd', 'prd.json'] });
    check('usage: --prd is exit 2', p.r.status === 2 && /--prd does not apply to attack/.test(p.r.stderr), `exit ${p.r.status} ${p.r.stderr}`);
    const h = spawnSync(process.execPath, [SUBJECT, '--help'], { encoding: 'utf8' });
    check('--help documents attack, the claims file and that every claim is an unverified lead', h.status === 0 && /cheap-review\.js attack/.test(h.stdout) && /attack-claims/.test(h.stdout) && /EVERY CLAIM IS AN UNVERIFIED LEAD/.test(h.stdout) && /13 of 15/.test(h.stdout));
}

// ---------------------------------------------------------------------------
// merge-lock.js refuses what attack wrote.
// ---------------------------------------------------------------------------
{
    const adv = /advisory claims file from cheap-review\.js attack/;
    const asReview = ml.reviewReceiptProblem(A.out, target);
    check('merge-lock: the claims file attack wrote is refused as a review receipt', adv.test(asReview || ''), asReview);
    const asEsc = ml.escalationReceiptProblem(A.out, target);
    check('merge-lock: the claims file attack wrote is refused as an escalation receipt', adv.test(asEsc || ''), asEsc);
    // A hand edit that adds an approve does not turn it into a review.
    const forged = path.join(root, 'forged.json');
    fs.writeFileSync(forged, JSON.stringify({ ...A.doc, verdict: 'approve', findings: [], acceptance: [], checked_clean: [] }));
    check('merge-lock: a claims file with verdict approve written in is still refused', adv.test(ml.reviewReceiptProblem(forged, target) || ''));
    // Each marker refuses alone, so deleting either clause of the guard turns one of these red.
    const kindOnly = path.join(root, 'kind-only.json');
    fs.writeFileSync(kindOnly, JSON.stringify({ ...A.doc, advisory: undefined, verdict: 'approve', findings: [], acceptance: [], checked_clean: [] }));
    check('merge-lock: kind attack-claims alone, advisory removed and an approve added, is refused', adv.test(ml.reviewReceiptProblem(kindOnly, target) || ''));
    const advOnly = path.join(root, 'adv-only.json');
    fs.writeFileSync(advOnly, JSON.stringify({ ...A.doc, kind: undefined, verdict: 'approve', findings: [], acceptance: [], checked_clean: [] }));
    check('merge-lock: advisory alone, kind removed and an approve added, is refused', adv.test(ml.reviewReceiptProblem(advOnly, target) || ''));
    // Control: the same target with a real approve passes the same checker, so the refusal is the kind, not the target.
    const real = path.join(root, 'real.json');
    fs.writeFileSync(real, JSON.stringify({ schema: 1, repo: REPO, pr: 9, head: MAIN.head, reviewer: 'agy', model: 'm', verdict: 'approve', reason: 'approved', findings: [], acceptance: [], checked_clean: [] }));
    check('merge-lock control: an approve receipt for the same target passes', ml.reviewReceiptProblem(real, target) === null, ml.reviewReceiptProblem(real, target));
}

try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('failed: ' + failures.join('; ')); process.exitCode = 1; }
