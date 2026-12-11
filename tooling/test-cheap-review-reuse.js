#!/usr/bin/env node
// Tests for the patch-id reuse in plugins/autodev-core/scripts/cheap-review.js:
// a rebase that leaves a PR's change identical keeps its approve receipt, and
// no model is called. Anything that moves the change calls the model again.
// Run: node tooling/test-cheap-review-reuse.js
// Exits 1 on any failure, 0 when all pass.
//
// THE SUBJECT RUNS AS A SUBPROCESS against a gh stub (AUTODEV_GH_BIN) and a
// reviewer stub (AUTODEV_REVIEWER_CMD) that approves and marks that it ran.
// The diffs come from a real git repo built in a scratch dir: main moves after
// the branch is cut, the branch is rebased, and then a content edit, a mode
// change and another rename target are made on top. Each is a separate head.
//
// THE PLANT: a copy of the subject with the patch-id comparison removed. The
// three "the change moved" cases must go red on it, by name, and the rebase
// case must stay green, so the plant is seen to hit that one comparison.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'cheap-review.js');
const cr = require(SUBJECT);
const ml = require(path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'merge-lock.js'));

let pass = 0;
let fail = 0;
const failures = [];
function check(label, ok, detail) {
    if (ok) pass++;
    else { fail++; failures.push(label); }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `  (${detail})` : ''}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crreuse'));
const REPO = 'Acme/Widget';
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true });
const W = path.join(root, 'work');
fs.mkdirSync(W, { recursive: true });
const write = (name, text) => fs.writeFileSync(path.join(W, name), text);
const commit = (msg) => { git(W, 'add', '-A'); git(W, 'commit', '-q', '-m', msg); return git(W, 'rev-parse', 'HEAD').stdout.trim(); };

// ---- the repo ----------------------------------------------------------------
git(W, 'init', '-q');
git(W, 'checkout', '-q', '-b', 'main');
write('a.txt', 'one\ntwo\n');
write('r.txt', 'rename me\nkeep this text\n');
commit('base');
git(W, 'checkout', '-q', '-b', 'feat');
write('a.txt', 'one\ntwo\nthree\n');
const H1 = commit('change');
git(W, 'checkout', '-q', 'main');
write('c.txt', 'main moved on\n');
commit('main moves');
git(W, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
git(W, 'checkout', '-q', '-b', 'rebased');
git(W, 'cherry-pick', H1);
const H2 = git(W, 'rev-parse', 'HEAD').stdout.trim();
// The change moved: a content edit, a mode change and a rename, each on its own head from H2.
write('a.txt', 'one\ntwo\nTHREE\n');
const H_EDIT = commit('edit');
git(W, 'checkout', '-q', H2);
// The file's mode on disk follows the index, or on Linux (core.fileMode true) a.txt
// stays modified and the next checkout aborts, building R1 on this head.
try { fs.chmodSync(path.join(W, 'a.txt'), 0o755); } catch { /* Windows ignores it */ }
git(W, 'update-index', '--chmod=+x', 'a.txt');
git(W, 'commit', '-q', '-m', 'mode');
const H_MODE = git(W, 'rev-parse', 'HEAD').stdout.trim();
// Rename pair: r.txt -> s.txt approved, rebased to s.txt, and a variant to t.txt.
// Each rename also adds a line, so the diff has a hunk naming the target.
const dirtyBeforeRenames = git(W, 'status', '--porcelain').stdout.trim();
git(W, 'checkout', '-q', '-b', 'ren1', 'main');
git(W, 'mv', 'r.txt', 's.txt');
write('s.txt', 'rename me\nkeep this text\nand one more line\n');
const R1 = commit('rename to s');
git(W, 'checkout', '-q', '-b', 'ren-s', 'main');
git(W, 'mv', 'r.txt', 's.txt');
write('s.txt', 'rename me\nkeep this text\nand one more line\n');
const R2 = commit('rename to s again');
git(W, 'checkout', '-q', '-b', 'ren-t', 'main');
git(W, 'mv', 'r.txt', 't.txt');
write('t.txt', 'rename me\nkeep this text\nand one more line\n');
const R3 = commit('rename to t');
git(W, 'checkout', '-q', 'main');

const heads = { H1, H2, H_EDIT, H_MODE, R1, R2, R3 };
check('fixture: the tree is clean before the rename branches, so each starts from main', dirtyBeforeRenames === '', dirtyBeforeRenames);
check('fixture: seven distinct heads', new Set(Object.values(heads)).size === 7 && Object.values(heads).every((h) => /^[0-9a-f]{40}$/.test(h)), JSON.stringify(heads));

// Independent ids: plain git diff, without the subject's flags, through git patch-id.
const pid = (h) => {
    const d = git(W, 'diff', `origin/main...${h}`).stdout;
    const r = spawnSync('git', ['patch-id', '--stable'], { input: d, encoding: 'utf8', windowsHide: true });
    return String(r.stdout).trim().split(/\s+/)[0] || null;
};
check('fixture: the rebase keeps the id; the edit, the mode change and the other rename target each move it',
    pid(H1) === pid(H2) && pid(H2) !== pid(H_EDIT) && pid(H2) !== pid(H_MODE) && pid(R1) === pid(R2) && pid(R1) !== pid(R3),
    JSON.stringify(Object.fromEntries(Object.entries(heads).map(([k, h]) => [k, String(pid(h)).slice(0, 8)]))));

// ---- the stubs -----------------------------------------------------------------
const GH = path.join(root, 'gh-stub.js');
fs.writeFileSync(GH, `'use strict';
const fs = require('fs');
const a = process.argv.slice(2);
const st = JSON.parse(fs.readFileSync(process.env.CR_GH_STATE, 'utf8'));
if (a[0] === 'pr' && a[1] === 'view') { process.stdout.write(JSON.stringify(st.pr)); return; }
process.exitCode = 1;
`);
const REV = path.join(root, 'reviewer-stub.js');
fs.writeFileSync(REV, `'use strict';
const fs = require('fs');
const path = require('path');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
    fs.appendFileSync(path.join(process.env.STUB_DIR, 'called'), 'x');
    const verdict = process.env.STUB_VERDICT || 'approve';
    process.stdout.write(JSON.stringify({ verdict, findings: verdict === 'approve' ? [] : [{ severity: 'P1', file: 'a.txt', line: null, why: 'no test' }], checked_clean: ['logic'], acceptance: [] }));
});
`);

let n = 0;
/** One subject run at head, writing to out. Returns { status, receipt, called, stderr }. */
function run(head, out, { args = [], verdict = 'approve', subject = SUBJECT, pr = 9 } = {}) {
    const stubDir = path.join(root, `stub-${++n}`);
    fs.mkdirSync(stubDir, { recursive: true });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const state = path.join(stubDir, 'gh.json');
    fs.writeFileSync(state, JSON.stringify({ pr: { baseRefName: 'main', body: 'Adds a line.', headRefName: 'feat', headRefOid: head } }));
    const env = {
        ...process.env, AUTODEV_GH_BIN: GH, CR_GH_STATE: state, AUTODEV_REVIEWER_CMD: `"${process.execPath}" "${REV}"`,
        AUTODEV_REVIEWER_ENV: 'STUB_DIR,STUB_VERDICT', STUB_DIR: stubDir, STUB_VERDICT: verdict,
    };
    const r = spawnSync(process.execPath, [subject, 'review', '--repo', REPO, '--pr', String(pr), '--head', head, '--repo-dir', W, '--out', out, ...args],
        { env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    let receipt = null;
    try { receipt = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* none */ }
    return { status: r.status, receipt, called: fs.existsSync(path.join(stubDir, 'called')), stderr: r.stderr || '' };
}
const tell = (x) => `exit ${x.status} called ${x.called} reason ${x.receipt && x.receipt.reason} ${x.stderr.slice(0, 200)}`;

/** A reports folder with an approve receipt for H1 (or the given head) written by a real run. */
function folderWithApprove(name, head = H1, opts = {}) {
    const dir = path.join(root, name);
    const src = run(head, path.join(dir, 'review-old.json'), opts);
    return { dir, src };
}

/** The cases, against a subject. Returns { label: ok }. */
function cases(subject) {
    const got = {};
    const c = (label, ok, detail) => { got[label] = { ok, detail }; };

    const a = folderWithApprove(`rebase-${subject === SUBJECT ? 'real' : 'plant'}`);
    const re = run(H2, path.join(a.dir, 'review-new.json'), { subject });
    c('R1. a rebase that keeps the change: approve reused, no model call, exit 0',
        a.src.status === 0 && a.src.called && re.status === 0 && !re.called && re.receipt && re.receipt.verdict === 'approve'
        && re.receipt.head === H2 && re.receipt.reused_from && re.receipt.reused_from.head === H1 && re.receipt.reused_from.file === 'review-old.json'
        && re.receipt.patch_id === pid(H2) && /^reused: patch-id /.test(re.receipt.reason), tell(re));

    const e = folderWithApprove(`edit-${n}`);
    const ed = run(H_EDIT, path.join(e.dir, 'review-new.json'), { subject });
    c('R2. a content edit on top: the model is called again', ed.called && ed.receipt && !ed.receipt.reused_from && ed.receipt.patch_id === pid(H_EDIT), tell(ed));

    const m = folderWithApprove(`mode-${n}`);
    const mo = run(H_MODE, path.join(m.dir, 'review-new.json'), { subject });
    c('R3. a mode change on top: the model is called again', mo.called && mo.receipt && !mo.receipt.reused_from, tell(mo));

    const rn = folderWithApprove(`ren-${n}`, R1);
    const rt = run(R3, path.join(rn.dir, 'review-new.json'), { subject });
    c('R4. a rename to another target: the model is called again', rn.src.status === 0 && rt.called && rt.receipt && !rt.receipt.reused_from, tell(rt));
    return got;
}

const real = cases(SUBJECT);
for (const [label, { ok, detail }] of Object.entries(real)) check(label, ok, detail);

// R5. the same rename, rebased, is reused: a rename is not refused as such.
{
    const f = folderWithApprove('ren-same', R1);
    const x = run(R2, path.join(f.dir, 'review-new.json'));
    check('R5. the same rename on a new head: reused', x.status === 0 && !x.called && x.receipt && x.receipt.reused_from && x.receipt.reused_from.head === R1, tell(x));
}
// R6. --no-reuse calls the model.
{
    const f = folderWithApprove('noreuse');
    const x = run(H2, path.join(f.dir, 'review-new.json'), { args: ['--no-reuse'] });
    check('R6. --no-reuse calls the model even when the change is the same', x.status === 0 && x.called && !x.receipt.reused_from, tell(x));
}
// R7. a request_changes source is never reused.
{
    const f = folderWithApprove('rc', H1, { verdict: 'request_changes' });
    const x = run(H2, path.join(f.dir, 'review-new.json'));
    check('R7. a request_changes receipt for the same change is not reused', f.src.status === 1 && x.called && !x.receipt.reused_from, tell(x));
}
// R8. a source for another PR is never reused.
{
    const f = folderWithApprove('otherpr', H1, { pr: 8 });
    const x = run(H2, path.join(f.dir, 'review-new.json'));
    check('R8. an approve for another PR is not reused', f.src.status === 0 && x.called && !x.receipt.reused_from, tell(x));
}
// R9. the source at the same --out path is read before that path is cleared.
{
    const dir = path.join(root, 'samepath');
    const out = path.join(dir, 'review.json');
    run(H1, out);
    const x = run(H2, out);
    check('R9. an approve at the same --out path is reused: it is read before the path is cleared', x.status === 0 && !x.called && x.receipt.reused_from.head === H1, tell(x));
}
// R10. --reuse-dir and one folder down; two down is not searched.
{
    const top = path.join(root, 'reports');
    run(H1, path.join(top, 'pr-9', 'review.json'));
    const x = run(H2, path.join(root, 'elsewhere', 'review.json'), { args: ['--reuse-dir', top] });
    check('R10. --reuse-dir finds an approve one folder down', x.status === 0 && !x.called && x.receipt.reused_from.head === H1, tell(x));
    const deep = path.join(root, 'deep');
    run(H1, path.join(deep, 'a', 'b', 'review.json'));
    const y = run(H2, path.join(root, 'elsewhere2', 'review.json'), { args: ['--reuse-dir', deep] });
    check('R10b. an approve two folders down is not searched', y.called && !y.receipt.reused_from, tell(y));
}
// R11. a forged receipt: a head that is not in the repo, carrying the right patch_id field, is not reused.
{
    const dir = path.join(root, 'forged');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'forged.json'), JSON.stringify({
        schema: 1, repo: REPO, pr: 9, head: 'e'.repeat(40), reviewer: 'node', model: null, verdict: 'approve', reason: 'approved', patch_id: pid(H2),
        findings: [], acceptance: [], checked_clean: [], story: null, diff_lines: 4, risk_classes: [], secret_scan: { ran: true, hits: 0 }, started_at: '2026-12-11T00:00:00.000Z', ms: 1, est_cost: null,
    }));
    const x = run(H2, path.join(dir, 'review-new.json'));
    check('R11. a receipt whose patch_id field matches but whose head is not in the repo is not reused: the id comes from the commit', x.called && !x.receipt.reused_from, tell(x));
}
// R12. merge-lock accepts the reused receipt for the new head and refuses it for the old one.
{
    const f = folderWithApprove('ml');
    const out = path.join(f.dir, 'review-new.json');
    const x = run(H2, out);
    const ok = ml.reviewReceiptProblem(out, { repo: REPO, pr: 9, head: H2 }) === null;
    const old = /reviewed head/.test(ml.reviewReceiptProblem(out, { repo: REPO, pr: 9, head: H1 }) || '');
    check('R12. merge-lock accepts the reused receipt for the new head and refuses it for the old head', !x.called && ok && old, `${tell(x)} ok ${ok} old ${old}`);
}
// R13. in-process: patchIdentity of an empty diff is null.
check('R13. patchIdentity: an empty or blank diff has no id', cr.patchIdentity('') === null && cr.patchIdentity('\n') === null && cr.patchIdentity(null) === null);

// ---- the plant -------------------------------------------------------------------
{
    const dir = path.join(root, 'plant', 'scripts');
    fs.mkdirSync(path.join(dir, '..', 'hooks', 'fn'), { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['scripts/paid-key-guard.js', 'scripts/prd-states.js', 'scripts/outbound-secret-scan.js', 'hooks/fn/redact.mjs']) {
        fs.copyFileSync(path.join(path.dirname(SUBJECT), '..', name), path.join(dir, '..', name));
    }
    const anchor = 'patchIdentity(old.diff) !== receipt.patch_id';
    const text = fs.readFileSync(SUBJECT, 'utf8');
    const anchored = text.split(anchor).length === 2;
    fs.writeFileSync(path.join(dir, 'cheap-review.js'), text.replace(anchor, 'false'));
    const planted = cases(path.join(dir, 'cheap-review.js'));
    const red = Object.entries(planted).filter(([, v]) => !v.ok).map(([k]) => k.split('.')[0]).sort();
    check('PLANT. with the patch-id comparison removed, exactly R2, R3 and R4 go red and R1 stays green',
        anchored && JSON.stringify(red) === JSON.stringify(['R2', 'R3', 'R4']), `anchored ${anchored}, red ${JSON.stringify(red)}`);
}

try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log(`failed: ${failures.join(' | ')}`); process.exitCode = 1; }
