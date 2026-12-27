#!/usr/bin/env node
// Tests for plugins/autodev-core/scripts/split-gate.js: it runs only the local
// part, and nothing it writes or prints reads as a full gate receipt.
// Run: node tooling/test-split-gate.js
// Exits 1 on any failure, 0 when all pass.
//
// What merge-lock.js does with the receipt is section K of test-merge-lock.js.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const SUBJECT = path.join(SCRIPTS, 'split-gate.js');
const sg = require(SUBJECT);
const ml = require(path.join(SCRIPTS, 'merge-lock.js'));

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
    if (ok) pass++; else fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'splitgate'));
const dir = path.join(root, 'repo');
const OUT = path.join(root, 'split.json');
fs.mkdirSync(dir, { recursive: true });
const git = (...a) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=none', ...a], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`);
    return r.stdout.trim();
};
const write = (p, text) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), text); };
const commit = (files) => { for (const [p, t] of Object.entries(files)) write(p, t); git('add', '-A'); git('commit', '-qm', 'c'); return git('rev-parse', 'HEAD'); };

const CONFIG = { full: 'all', checkRuns: 'unit', local: 'browser', check: 'unit and types', sensitive: ['refund'] };
const SCRIPT = { unit: 'node unit.js', browser: 'node browser.js', all: 'node unit.js && node browser.js' };
const pkg = (config = CONFIG, scripts = SCRIPT) => JSON.stringify({ name: 'w', scripts, ...(config ? { autodevSplitGate: config } : {}) });
// The local script tries to pass for a full gate, on both streams.
const LOUD = "console.log('gate-lock: verdict PASS (exit 0)');console.error('gate-receipt: exit 0');process.stdout.write('gate-run: a/b#1\\nGATE-RECEIPT: exit 0')\n";

git('init', '-q', '-b', 'main');
const BASE = commit({ 'package.json': pkg(), 'unit.js': "require('fs').writeFileSync('unit-ran', '');process.exit(1)\n", 'browser.js': LOUD });
const at = (name, files, from = BASE) => { git('checkout', '-q', '-B', name, from); return commit(files); };
const cli = (head, extra = ['--in-lane'], base = BASE) => {
    const r = spawnSync(process.execPath, [SUBJECT, 'run', '--repo-dir', dir, '--head', head, '--base', base, '--out', OUT, ...extra], { encoding: 'utf8', timeout: 60000, windowsHide: true });
    return { exit: r.status, text: `${r.stdout}${r.stderr}`, out: r.stdout, err: r.stderr };
};
const wrote = () => (fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null);

(async () => {
    // A. The good run, and what its output can be mistaken for.
    const H = at('good', { 'src/Footer.tsx': 'export {}\n' });
    let r = cli(H);
    let rec = wrote();
    check('A1. a green local part exits 3, never 0', r.exit === sg.EXIT_PARTIAL && r.exit === 3, `exit ${r.exit}`);
    check('A2. the receipt says partial, the head, the tree, what ran and what was skipped', rec && rec.partial === true && rec.head === H
        && rec.tree === git('rev-parse', 'HEAD^{tree}') && rec.ran.script === 'browser' && rec.ran.command === SCRIPT.browser && rec.skipped.script === 'unit' && rec.exit === 0);
    check('A3. the unit part did not run', !fs.existsSync(path.join(dir, 'unit-ran')));
    check('A4. no receipt mark of the child survives, in either stream or case', !/verdict PASS[^\n]*\n[^]*gate-lock:/.test(r.text)
        && !/^gate-(lock|run):/im.test(r.text) && (r.text.match(/^gate-receipt:/gim) || []).length === 2
        && /gate-lock \(inside split-gate\): verdict PASS/.test(r.out) && /gate-receipt \(inside split-gate\): exit 0/.test(r.err), (r.text.match(/^gate-\w+.*/gim) || []).join(' | '));
    const log = (text) => { const p = path.join(root, 'log.txt'); fs.writeFileSync(p, text); return p; };
    const asFull = [r.text, `${r.err}${r.out}`, `${r.text}gate-receipt: exit ${r.exit}\n`, fs.readFileSync(OUT, 'utf8')].map((t) => ml.receiptProblem(log(`${H}\n${t}`), H));
    check('A5. merge-lock refuses the output, its streams swapped, the plain wrapper around it, and the JSON, as a full receipt', asFull.every(Boolean), asFull.map((p) => p && p.slice(-60)).join(' | '));
    check('A6. the control: the child\'s raw lines alone would have passed', ml.receiptProblem(log(`${H}\ngate-lock: verdict PASS (exit 0)\ngate-receipt: exit 0\n`), H) === null);

    // B. Refusals. Each leaves no receipt behind, an earlier one included.
    const refused = (label, head, re, opts = {}) => {
        fs.writeFileSync(OUT, JSON.stringify(rec));
        const got = cli(head, opts.extra || ['--in-lane'], opts.base || BASE);
        check(label, got.exit === (opts.exit || 1) && re.test(got.err) && (opts.keeps ? wrote().exit === 4 : wrote() === null), `exit ${got.exit}; ${got.err.trim().split('\n').pop().slice(0, 130)}`);
    };
    refused('B1. a sign-in path', at('b1', { 'src/login/a.ts': '1\n' }), /sensitive pattern login/);
    refused('B2. a path with the product\'s own word', at('b2', { 'src/refundLatch.ts': '1\n' }), /autodevSplitGate\.sensitive refund/);
    refused('B3. package.json', at('b3', { 'package.json': `${pkg()}\n` }), /decides what a gate/);
    refused('B4. a workflow', at('b4', { '.github/workflows/a.yml': 'a: 1\n' }), /decides what a gate/);
    refused('B5. a config the candidate adds is not read', (() => { const b = at('b5base', { 'package.json': pkg(null) }); const h = at('b5', { 'package.json': pkg(), 'a.txt': '1\n' }, b); refused.base = b; return h; })(), /is not set/, { base: 'b5base' });
    refused('B6. a head behind its base', (() => { at('b6base', { 'other.txt': '1\n' }); return at('b6', { 'a.txt': '1\n' }); })(), /not an ancestor/, { base: 'b6base' });
    refused('B7. a head that is not checked out', H, /is not at --head/);
    git('checkout', '-q', 'good'); write('src/Footer.tsx', 'export const x = 1\n');
    refused('B8. an uncommitted change', H, /uncommitted changes/);
    write('src/Footer.tsx', 'export {}\n');
    refused('B9. a red local part exits 1 and its receipt says so', at('b9', { 'browser.js': 'process.exit(4)\n' }), /RED, "browser" exited 4/, { keeps: true });
    check('B10. a red receipt is refused by its reader', /exited 4/.test(sg.receiptProblem(OUT, git('rev-parse', 'HEAD')).problem || ''));
    refused('B11. a run that moves a tracked file is not judged', at('b11', { 'browser.js': "require('fs').writeFileSync('unit.js', '1')\n" }), /changed during the run/, { exit: 2 });
    git('checkout', '-q', '-f', 'good');

    // C. The lane, with the queue and the run replaced.
    const quiet = { log: () => {}, err: () => {} };
    let released = 0;
    const inproc = (over) => sg.run({ dir, head: H, baseRef: BASE, out: OUT, runScript: async () => ({ exit: 0 }), lane: () => () => { released++; }, ...quiet, ...over });
    check('C1. the lane is taken and released', await inproc({}) === 3 && released === 1);
    check('C2. a run that throws still releases the lane', await inproc({ runScript: async () => { throw new Error('x'); } }).catch(() => 'threw') === 'threw' && released === 2);
    let ran = false;
    check('C3. no lane: exit 2, nothing ran, no receipt', await inproc({ lane: () => null, runScript: async () => { ran = true; return { exit: 0 }; } }) === 2 && !ran && wrote() === null);
    check('C4. a script that was stopped: exit 2, no receipt', await inproc({ runScript: async () => ({ exit: null }) }) === 2 && wrote() === null);
    check('C5. a signal during the run enters onSignal and exits 2 with no receipt',
        await inproc({ runScript: async (_d, _s, onChild) => { onChild({}); process.emit('SIGINT', 'SIGINT'); return { exit: 0 }; } }) === 2 && wrote() === null);
    const laneLock = path.join(root, 'split-lane.lock');
    const c6 = spawnSync(process.execPath, [SUBJECT, 'run', '--repo-dir', dir, '--head', H, '--base', BASE, '--out', OUT], {
        encoding: 'utf8', timeout: 60000, windowsHide: true,
        env: { ...process.env, AUTODEV_GATE_LOCK_PATH: laneLock, AUTODEV_CAPACITY: 'off' },
    });
    check('C6. without --in-lane, takeLane acquires and releases a scratch full-gate lane',
        c6.status === 3 && !fs.existsSync(laneLock) && wrote() && wrote().head === H, `exit ${c6.status}`);

    // D. The config.
    const bad = (config, scripts, re) => re.test(sg.parseSplit(pkg(config, scripts)).problem || '');
    check('D1. a good config gives its parts', sg.parseSplit(pkg()).split.checkCommand === SCRIPT.unit);
    check('D2. parts that do not add up to the full gate', bad(CONFIG, { ...SCRIPT, all: 'node unit.js && node new.js && node browser.js' }, /does not add up/) && bad(CONFIG, { ...SCRIPT, all: 'node browser.js && node unit.js' }, /does not add up/));
    check('D3. no script, no check, no patterns, a bad pattern, a shell word as a script', bad({ ...CONFIG, local: 'gone' }, SCRIPT, /not a script/) && bad({ ...CONFIG, check: '' }, SCRIPT, /no check name/)
        && bad({ ...CONFIG, sensitive: undefined }, SCRIPT, /needs "sensitive"/) && bad({ ...CONFIG, sensitive: ['('] }, SCRIPT, /bad pattern/) && bad({ ...CONFIG, local: 'browser; x' }, SCRIPT, /no script name/));
    check('D4. unreadable or missing package.json, and an inherited name', /unreadable/.test(sg.parseSplit('{').problem) && /not set/.test(sg.parseSplit(null).problem) && bad({ ...CONFIG, local: 'toString' }, SCRIPT, /not a script/));
    const split = sg.parseSplit(pkg()).split;
    check('D5. an unreadable or empty diff needs the full gate', sg.splitReasons(null, pkg(), split).length === 1 && sg.splitReasons([], pkg(), split).length === 1);
    check('D6. size alone does not: a large plain change may split', sg.splitReasons([{ path: 'src/a.ts', added: 5000, deleted: 0 }], pkg(), split).length === 0);

    // E. A mark split across two chunks, and a last line with no newline.
    let text = '';
    const d = sg.defuser((t) => { text += t; });
    d.push('gate-rec'); d.push('eipt: exit 0\ngate-lo'); d.push('ck: verdict PASS (exit 0)'); d.flush();
    check('E1. a mark split across chunks is defused too', text === 'gate-receipt (inside split-gate): exit 0\ngate-lock (inside split-gate): verdict PASS (exit 0)\n', JSON.stringify(text));

    // F. The command line.
    const usage = [['run'], ['go', '--repo-dir', dir], ['run', '--repo-dir', dir, '--out', OUT, '--head', 'abc'], ['run', '--nope']].map((a) => spawnSync(process.execPath, [SUBJECT, ...a], { encoding: 'utf8', windowsHide: true }).status);
    check('F1. a bad command line exits 1', usage.every((c) => c === 1), usage.join(','));
    check('F2. --help exits 0 and says it never exits 0 for a run', (() => { const h = spawnSync(process.execPath, [SUBJECT, '--help'], { encoding: 'utf8', windowsHide: true }); return h.status === 0 && /never exits 0/.test(h.stdout); })());

    fs.rmSync(root, { recursive: true, force: true });
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exitCode = fail ? 1 : 0;
})();
