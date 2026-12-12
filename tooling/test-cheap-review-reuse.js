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
// THE PLANTS: a copy of the subject with one check removed. Each must turn
// exactly its own cases red, by name. With both patch-id comparisons gone, the
// three "the change moved" cases go red and the rebase case stays green.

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
// A whitespace-only edit: --stable ignores it, --verbatim does not.
git(W, 'checkout', '-q', H2);
write('a.txt', 'one\ntwo\n    three\n');
const H_WS = commit('indent');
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

const heads = { H1, H2, H_EDIT, H_WS, H_MODE, R1, R2, R3 };
check('fixture: the tree is clean before the rename branches, so each starts from main', dirtyBeforeRenames === '', dirtyBeforeRenames);
check('fixture: eight distinct heads', new Set(Object.values(heads)).size === 8 && Object.values(heads).every((h) => /^[0-9a-f]{40}$/.test(h)), JSON.stringify(heads));

// Independent ids: plain git diff, without the subject's flags, through git patch-id.
const pid = (h) => {
    const d = git(W, 'diff', `origin/main...${h}`).stdout;
    const r = spawnSync('git', ['patch-id', '--verbatim'], { input: d, encoding: 'utf8', windowsHide: true });
    return String(r.stdout).trim().split(/\s+/)[0] || null;
};
check('fixture: the rebase keeps the id; the edit, the indent, the mode change and the other rename target each move it',
    pid(H1) === pid(H2) && pid(H2) !== pid(H_EDIT) && pid(H2) !== pid(H_WS) && pid(H2) !== pid(H_MODE) && pid(R1) === pid(R2) && pid(R1) !== pid(R3),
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
    process.stdout.write(JSON.stringify({ verdict, findings: verdict === 'approve' ? [] : [{ severity: 'P1', file: 'a.txt', line: null, why: 'no test' }], checked_clean: ['logic'], acceptance: JSON.parse(process.env.STUB_ACCEPT || '[]') }));
});
`);

let n = 0;
/** One subject run at head, writing to out. Returns { status, receipt, called, stderr }. */
function run(head, out, { args = [], verdict = 'approve', subject = SUBJECT, pr = 9, accept = [] } = {}) {
    const stubDir = path.join(root, `stub-${++n}`);
    fs.mkdirSync(stubDir, { recursive: true });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const state = path.join(stubDir, 'gh.json');
    fs.writeFileSync(state, JSON.stringify({ pr: { baseRefName: 'main', body: 'Adds a line.', headRefName: 'feat', headRefOid: head } }));
    const env = {
        ...process.env, AUTODEV_GH_BIN: GH, CR_GH_STATE: state, AUTODEV_REVIEWER_CMD: `"${process.execPath}" "${REV}"`,
        AUTODEV_REVIEWER_ENV: 'STUB_DIR,STUB_VERDICT,STUB_ACCEPT', STUB_DIR: stubDir, STUB_VERDICT: verdict, STUB_ACCEPT: JSON.stringify(accept),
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

// ---- what else binds a reuse: whitespace, risk, the story, the recorded id ----------
const prdFile = (name, crit) => {
    const p = path.join(root, name);
    fs.writeFileSync(p, JSON.stringify({ stories: { feat: { title: 'Adds a line', acceptance: crit, passes: null } } }));
    return p;
};
const PRD_ONE = prdFile('prd-one.json', ['adds a line']);
const PRD_TWO = prdFile('prd-two.json', ['adds a line', 'and a test for it']);
const MET = [{ criterion: 'adds a line', met: true, evidence: 'a.txt' }];

/** R14 to R17 against a subject. Returns { id: { ok, detail } }. */
function binds(subject) {
    const got = {};
    const c = (id, label, ok, detail) => { got[id] = { label, ok, detail }; };
    const k = () => `${subject === SUBJECT ? 'real' : 'plant'}-${++n}`;

    const w = folderWithApprove(`ws-${k()}`, H1, { subject });
    const ws = run(H_WS, path.join(w.dir, 'review-new.json'), { subject });
    c('R14', 'a whitespace-only edit on top: the model is called again', w.src.status === 0 && ws.called && ws.receipt && !ws.receipt.reused_from, tell(ws));

    const r = folderWithApprove(`risk-${k()}`, H1, { subject });
    const rk = run(H2, path.join(r.dir, 'review-new.json'), { subject, args: ['--risk-lines', '1'] });
    c('R15', 'a risk-class diff (over --risk-lines) is never reused, even when the change is the same', r.src.status === 0 && rk.called && rk.receipt && !rk.receipt.reused_from, tell(rk));

    const p = folderWithApprove(`prd-${k()}`, H1, { subject, args: ['--prd', PRD_ONE], accept: MET });
    const same = run(H2, path.join(p.dir, 'review-same.json'), { subject, args: ['--prd', PRD_ONE], accept: MET });
    const moved = run(H2, path.join(p.dir, 'review-moved.json'), { subject, args: ['--prd', PRD_TWO], accept: MET });
    c('R16a', 'the same story and criteria: reused (the control for R16)', p.src.status === 0 && !same.called && same.receipt && same.receipt.reused_from, tell(same));
    c('R16', 'a criterion added to the story: the model is called again', moved.called && moved.receipt && !moved.receipt.reused_from, tell(moved));

    const q = folderWithApprove(`rec-${k()}`, H1, { subject });
    const src = path.join(q.dir, 'review-old.json');
    const j = JSON.parse(fs.readFileSync(src, 'utf8'));
    j.patch_id = 'f'.repeat(40);
    fs.writeFileSync(src, JSON.stringify(j));
    const rc = run(H2, path.join(q.dir, 'review-new.json'), { subject });
    const fdir = path.join(root, `forged-${k()}`);
    fs.mkdirSync(fdir, { recursive: true });
    fs.writeFileSync(path.join(fdir, 'forged.json'), JSON.stringify({
        schema: 1, repo: REPO, pr: 9, head: 'e'.repeat(40), reviewer: 'node', model: null, verdict: 'approve', reason: 'approved', patch_id: pid(H2), reuse_key: cr.reuseKey('main', null),
        findings: [], acceptance: [], checked_clean: [], story: null, diff_lines: 4, risk_classes: [], secret_scan: { ran: true, hits: 0 }, started_at: '2026-12-11T00:00:00.000Z', ms: 1, est_cost: null,
    }));
    const fx = run(H2, path.join(fdir, 'review-new.json'), { subject });
    c('R11', 'a receipt whose patch_id and reuse_key match but whose head is not in the repo is not reused: the id comes from the commit', fx.called && fx.receipt && !fx.receipt.reused_from, tell(fx));
    c('R17', 'an approve whose recorded patch_id is not this change is not reused, though its head\'s commit matches', rc.called && rc.receipt && !rc.receipt.reused_from, tell(rc));
    return got;
}
const bound = binds(SUBJECT);
for (const [id, v] of Object.entries(bound)) check(`${id}. ${v.label}`, v.ok, v.detail);
check('R18. reuseKey: the same base and story give one key; another base or another criterion gives another',
    cr.reuseKey('main', null) === cr.reuseKey('main', null) && cr.reuseKey('main', null) !== cr.reuseKey('stable', null)
    && cr.reuseKey('main', { id: 'feat', story: { acceptance: ['a'] } }) !== cr.reuseKey('main', { id: 'feat', story: { acceptance: ['a', 'b'] } }));

/** A copy of the subject with one anchor replaced, beside the files it requires. */
function plantCopy(name, swaps) {
    const dir = path.join(root, name, 'scripts');
    fs.mkdirSync(path.join(dir, '..', 'hooks', 'fn'), { recursive: true });
    fs.mkdirSync(dir, { recursive: true });
    for (const dep of ['scripts/paid-key-guard.js', 'scripts/prd-states.js', 'scripts/outbound-secret-scan.js', 'hooks/fn/redact.mjs']) {
        fs.copyFileSync(path.join(path.dirname(SUBJECT), '..', dep), path.join(dir, '..', dep));
    }
    const text = fs.readFileSync(SUBJECT, 'utf8');
    fs.writeFileSync(path.join(dir, 'cheap-review.js'), swaps.reduce((t, [a, b]) => t.replace(a, b), text));
    return { file: path.join(dir, 'cheap-review.js'), anchored: swaps.every(([a]) => text.split(a).length === 2) };
}
for (const p of [
    { id: 'R14', what: '--stable in place of --verbatim', anchor: "['patch-id', '--verbatim']", to: "['patch-id', '--stable']" },
    { id: 'R15', what: 'the risk check off', anchor: 'if (receipt.patch_id && !risks.length) {', to: 'if (receipt.patch_id) {' },
    { id: 'R16', what: 'the reuse_key comparison off', anchor: ' || c.receipt.reuse_key !== receipt.reuse_key', to: '' },
    { id: 'R17', what: 'the recorded patch_id comparison off', anchor: 'c.receipt.patch_id !== receipt.patch_id || ', to: '' },
    { id: 'R11', what: 'the check of the old head\'s commit off', anchor: 'if (old.error || old.tooBig || patchIdentity(old.diff) !== receipt.patch_id) continue;', to: 'if (false) continue;' },
]) {
    const pc = plantCopy(`plant-${p.id}`, [[p.anchor, p.to]]);
    const res = binds(pc.file);
    const red = Object.entries(res).filter(([, v]) => !v.ok).map(([id]) => id);
    check(`PLANT ${p.id}. with ${p.what}, exactly ${p.id} goes red`, pc.anchored && JSON.stringify(red) === JSON.stringify([p.id]), `anchored ${pc.anchored}, red ${JSON.stringify(red)}`);
}

// ---- the plant -------------------------------------------------------------------
{
    const pc = plantCopy('plant', [['patchIdentity(old.diff) !== receipt.patch_id', 'false'], ['c.receipt.patch_id !== receipt.patch_id || ', '']]);
    const planted = cases(pc.file);
    const red = Object.entries(planted).filter(([, v]) => !v.ok).map(([k]) => k.split('.')[0]).sort();
    check('PLANT. with both patch-id comparisons removed, exactly R2, R3 and R4 go red and R1 stays green',
        pc.anchored && JSON.stringify(red) === JSON.stringify(['R2', 'R3', 'R4']), `anchored ${pc.anchored}, red ${JSON.stringify(red)}`);
}

try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log(`failed: ${failures.join(' | ')}`); process.exitCode = 1; }
