#!/usr/bin/env node
/**
 * test-gate-preflight.js: full-gate-queue.js take refuses a gate that could
 * not be a merge receipt, or that a green receipt already covers.
 *
 * Subject: plugins/autodev-core/scripts/gate-preflight.js, driven through
 * full-gate-queue.js take as a subprocess, on a real repository with a bare
 * origin in os.tmpdir(). Capacity admission is off, the lock is a temp path.
 *
 *   Q1  HEAD behind a remote main the checkout has not fetched  -> exit 4, "does not have"
 *   Q2  HEAD behind a fetched origin/main                        -> exit 4, "does not contain"
 *   Q3  the same with --allow-behind                             -> exit 0, holds the lock
 *   Q4  HEAD rebased onto origin/main, no receipt                -> exit 0
 *   Q5  a green wrapper receipt for HEAD in .claude/reports      -> exit 4, the path printed
 *   Q6  the receipt is red                                       -> exit 0
 *   Q7  the green receipt is for another head                    -> exit 0
 *   Q8  --rerun beside the green receipt                         -> exit 0
 *   Q9  the green receipt only in a --receipts DIR               -> exit 4, that path printed
 *   Q10 a checkout with no origin                                -> exit 0, not judged
 *   Q12 AUTODEV_GATE_PREFLIGHT=0 on a behind head                  -> exit 0, a note says it was skipped
 *   Q11 the remote unread (AUTODEV_GATE_PREFLIGHT_REMOTE=0)      -> the local ref decides, and a note says so
 *   C1  control: merge-lock.js receiptProblem passes the green receipt and fails the red one
 *
 * PLANT. The scripts folder is copied to a temp dir twice, once with the
 * ancestry refusal switched off and once with the receipt match switched
 * off. Each copy must turn exactly its own cases red.
 */
'use strict';

process.env.AUTODEV_CAPACITY = 'off';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gate-preflight-')));
let failed = 0;
let passed = 0;

function git(dir, args, ok = true) {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
        { encoding: 'utf8', windowsHide: true });
    if (ok && r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return String(r.stdout || '').trim();
}
function commit(dir, file, text, msg) {
    fs.writeFileSync(path.join(dir, file), text);
    git(dir, ['add', file]);
    git(dir, ['commit', '-qm', msg]);
    return git(dir, ['rev-parse', 'HEAD']);
}

// origin (bare), the worker's checkout w, and a second clone that moves main.
const origin = path.join(tmp, 'origin.git');
git(tmp, ['init', '-q', '--bare', '-b', 'main', origin]);
const seed = path.join(tmp, 'seed');
git(tmp, ['clone', '-q', origin, seed], false);
git(seed, ['checkout', '-q', '-b', 'main']);
commit(seed, 'a.txt', 'one\n', 'base');
git(seed, ['push', '-q', 'origin', 'main']);
// The worker's checkout before main moves. Each run of the cases copies it, so
// a fetch in one run cannot hand the next one objects it should not have.
const w0 = path.join(tmp, 'w0');
git(tmp, ['clone', '-q', origin, w0]);
git(w0, ['checkout', '-q', '-b', 'feat']);
const F1 = commit(w0, 'f.txt', 'feature\n', 'feature');
let w = null;
let runs = 0;
commit(seed, 'm.txt', 'main moved\n', 'main moves');
git(seed, ['push', '-q', 'origin', 'main']);
const bare = path.join(tmp, 'bare-checkout');
fs.mkdirSync(bare);
git(bare, ['init', '-q', '-b', 'main']);
commit(bare, 'x.txt', 'x\n', 'no origin');

const lockDir = path.join(tmp, 'locks');
fs.mkdirSync(lockDir);
function take(scripts, dir, more = [], extra = {}) {
    const env = Object.assign({}, process.env, {
        AUTODEV_GATE_LOCK_PATH: path.join(lockDir, 'full-gate.lock'),
        AUTODEV_GATE_LOCK_POLL_MS: '100',
        AUTODEV_GATE_BOOT_CACHE: path.join(tmp, 'boot.json'),
        AUTODEV_GATE_LANES: '1',
    }, extra);
    delete env.AUTODEV_GATE_CLASS;
    if (!('AUTODEV_GATE_PREFLIGHT_REMOTE' in extra)) delete env.AUTODEV_GATE_PREFLIGHT_REMOTE;
    if (!('AUTODEV_GATE_PREFLIGHT' in extra)) delete env.AUTODEV_GATE_PREFLIGHT;
    const r = spawnSync(process.execPath, [path.join(scripts, 'full-gate-queue.js'), 'take', '--pid', String(process.pid), '--what', 'preflight test', ...more],
        { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    if (r.status === 0) {
        spawnSync(process.execPath, [path.join(scripts, 'full-gate-queue.js'), 'release', '--pid', String(process.pid)],
            { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    }
    return { code: r.status, out };
}

const outside = path.join(tmp, 'elsewhere');
fs.mkdirSync(outside);
const receipt = (sha, code) => `${sha}\n> gate:fast\nall steps ran\ngate-receipt: exit ${code}\n`;
const clearReceipts = () => { fs.rmSync(path.join(w, '.claude'), { recursive: true, force: true }); for (const n of fs.readdirSync(outside)) fs.rmSync(path.join(outside, n)); };
const reports = () => path.join(w, '.claude', 'reports');

function cases(scripts) {
    const out = {};
    const rec = (id, name, ok, detail) => { out[id] = { name, ok, detail }; };
    w = path.join(tmp, `w${++runs}`);
    fs.cpSync(w0, w, { recursive: true });
    clearReceipts();

    let r = take(scripts, w);
    rec('Q1', 'HEAD behind a remote main the checkout has not fetched: exit 4, "does not have"', r.code === 4 && /not queued: .*which this checkout does not have/.test(r.out), r);
    git(w, ['fetch', '-q', 'origin']);
    r = take(scripts, w);
    rec('Q2', 'HEAD behind a fetched origin/main: exit 4, "does not contain origin/main"', r.code === 4 && /not queued: HEAD [0-9a-f]{12} does not contain origin\/main/.test(r.out), r);
    r = take(scripts, w, ['--allow-behind']);
    rec('Q3', '--allow-behind queues it: exit 0, the lock held', r.code === 0 && /holds/.test(r.out), r);
    r = take(scripts, w, [], { AUTODEV_GATE_PREFLIGHT: '0' });
    rec('Q12', 'AUTODEV_GATE_PREFLIGHT=0 queues a behind head and says the preflight was skipped', r.code === 0 && /note: preflight skipped: AUTODEV_GATE_PREFLIGHT=0/.test(r.out), r);
    r = take(scripts, w, [], { AUTODEV_GATE_PREFLIGHT_REMOTE: '0' });
    rec('Q11a', 'the remote unread and a fetched local origin/main: still refused, from the local ref', r.code === 4 && /from the local origin\/main/.test(r.out), r);

    git(w, ['rebase', '-q', 'origin/main']);
    const H2 = git(w, ['rev-parse', 'HEAD']);
    r = take(scripts, w);
    rec('Q4', 'HEAD on origin/main with no receipt: exit 0', r.code === 0, r);

    fs.mkdirSync(reports(), { recursive: true });
    const green = path.join(reports(),`gate-${H2.slice(0, 12)}.log`);
    fs.writeFileSync(green, receipt(H2, 0));
    r = take(scripts, w);
    rec('Q5', 'a green receipt for HEAD: exit 4 and its path printed', r.code === 4 && r.out.includes(green) && /already exists/.test(r.out), r);
    r = take(scripts, w, ['--rerun']);
    rec('Q8', '--rerun beside the green receipt: exit 0', r.code === 0, r);

    fs.writeFileSync(green, receipt(H2, 1));
    r = take(scripts, w);
    rec('Q6', 'the receipt for HEAD is red: exit 0', r.code === 0, r);

    fs.writeFileSync(green, receipt(F1, 0));
    r = take(scripts, w);
    rec('Q7', 'the green receipt names another head: exit 0', r.code === 0, r);

    clearReceipts();
    const far = path.join(outside, 'r.log');
    fs.writeFileSync(far, receipt(H2, 0));
    r = take(scripts, w);
    rec('Q9a', 'a receipt outside the searched folders is not found without --receipts: exit 0', r.code === 0, r);
    r = take(scripts, w, ['--receipts', outside]);
    rec('Q9', 'the green receipt in a --receipts DIR: exit 4 and that path printed', r.code === 4 && r.out.includes(far), r);

    git(w, ['update-ref', 'refs/remotes/origin/main', git(w, ['rev-parse', 'HEAD~2'])]);
    git(w, ['reset', '-q', '--hard', 'HEAD~1']);
    r = take(scripts, w, [], { AUTODEV_GATE_PREFLIGHT_REMOTE: '0' });
    rec('Q11', 'the remote unread: the stale local ref decides, exit 0, and a note names the local ref', r.code === 0 && /note: the base came from the local origin\/main/.test(r.out), r);

    r = take(scripts, bare);
    rec('Q10', 'a checkout with no origin: exit 0, not judged', r.code === 0, r);
    return out;
}

function report(res, label) {
    for (const [id, c] of Object.entries(res)) {
        if (c.ok) { passed++; console.log(`PASS  ${label}${id}. ${c.name}`); } else {
            failed++;
            console.log(`FAIL  ${label}${id}. ${c.name}  (exit ${c.detail.code}; ${String(c.detail.out).replace(/\s+/g, ' ').slice(0, 300)})`);
        }
    }
}

// C1: the receipts the cases plant are read the way merge-lock.js reads them.
{
    const ml = require(path.join(SCRIPTS, 'merge-lock.js'));
    const sha = 'a'.repeat(40);
    const g = path.join(tmp, 'c1-green.log');
    const red = path.join(tmp, 'c1-red.log');
    fs.writeFileSync(g, receipt(sha, 0));
    fs.writeFileSync(red, receipt(sha, 1));
    const ok = ml.receiptProblem(g, sha) === null && ml.receiptProblem(red, sha) !== null;
    if (ok) { passed++; console.log('PASS  C1. merge-lock.js receiptProblem passes the planted green receipt and refuses the red one'); } else { failed++; console.log('FAIL  C1. merge-lock.js receiptProblem disagrees with the planted receipts'); }
}

// CLI: the standalone command parses its flags and answers with the same verdicts.
{
    const cli = (args) => {
        const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'gate-preflight.js'), ...args], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
        return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const rows = [
        ['CLI1', '--help prints the usage and exits 0', cli(['--help']), (r) => r.code === 0 && /^usage: node gate-preflight\.js/.test(r.out)],
        ['CLI2', 'an unknown flag exits 1 and names it', cli(['--bogus']), (r) => r.code === 1 && /unknown argument --bogus/.test(r.out)],
        ['CLI3', '--base with no value exits 1', cli(['--base']), (r) => r.code === 1 && /--base needs a value/.test(r.out)],
        ['CLI4', 'a --base that is no branch name exits 1', cli(['--base', 'a b']), (r) => r.code === 1 && /is not a branch name/.test(r.out)],
        ['CLI5', '--repo on a checkout with no origin: exit 0, "queue it"', cli(['--repo', bare, '--receipts', outside, '--rerun']), (r) => r.code === 0 && /gate-preflight: queue it/.test(r.out)],
    ];
    for (const [id, name, r, ok] of rows) {
        if (ok(r)) { passed++; console.log(`PASS  ${id}. ${name}`); } else { failed++; console.log(`FAIL  ${id}. ${name}  (exit ${r.code}; ${r.out.replace(/\s+/g, ' ').slice(0, 300)})`); }
    }
}

const real = cases(SCRIPTS);
report(real, '');

// PLANT: each defect must turn exactly its own cases red.
const plants = [
    { name: 'the ancestry refusal off', anchor: 'if (anc.status === 1) {', to: 'if (false) {', expect: ['Q2', 'Q11a'] },
    { name: 'the receipt match off', anchor: 'if (ml.receiptProblem(file, head, { full }) === null) {', to: 'if (false) {', expect: ['Q5', 'Q9'] },
];
for (const p of plants) {
    const dir = path.join(tmp, `plant-${plants.indexOf(p)}`);
    fs.cpSync(SCRIPTS, dir, { recursive: true });
    const f = path.join(dir, 'gate-preflight.js');
    const src = fs.readFileSync(f, 'utf8');
    if (src.split(p.anchor).length !== 2) { failed++; console.log(`FAIL  PLANT ${p.name}: the anchor is not in the subject exactly once`); continue; }
    fs.writeFileSync(f, src.replace(p.anchor, p.to));
    const res = cases(dir);
    const red = Object.entries(res).filter(([, c]) => !c.ok).map(([id]) => id).sort();
    const want = [...p.expect].sort();
    if (JSON.stringify(red) === JSON.stringify(want)) { passed++; console.log(`PASS  PLANT ${p.name}: exactly ${want.join(', ')} went red`); } else { failed++; console.log(`FAIL  PLANT ${p.name}: red ${red.join(', ') || 'none'}, expected ${want.join(', ')}`); }
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
