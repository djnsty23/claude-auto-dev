#!/usr/bin/env node
'use strict';
// test-suite-pins.js: drives suite-pins.js and gate-fast.js as subprocesses over git fixtures.
// The planted defect is the one that landed at 279c4f77: test-session-register.js edited,
// its pin in suite-isolation.json left alone. Hashes are literals or sha256 of bytes written
// here, never read through the module under test.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PINS = path.join(__dirname, 'suite-pins.js');
const GATE_FAST = path.join(__dirname, 'gate-fast.js');
let failed = 0;
let checks = 0;
function check(name, cond, detail) {
    checks++;
    if (cond) { console.log(`PASS  ${name}`); return; }
    failed++;
    console.log(`FAIL  ${name}`);
    if (detail) console.log(String(detail).split('\n').slice(0, 30).map((l) => `      ${l}`).join('\n'));
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-pins-'));
const repo = path.join(tmp, 'repo');
const home = path.join(tmp, 'home');
const g = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=.no-hooks', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
};
const at = (rel) => path.join(repo, rel);
const put = (rel, text) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };
const run = (script, extra = []) => {
    const r = spawnSync(process.execPath, [script, '--root', repo, '--base', 'base', ...extra],
        { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: home }, windowsHide: true });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
};

const S = 'tooling/test-session-register.js';
const BEFORE = "console.log('PASS  before');\n";
const AFTER = "console.log('PASS  after the phase tag');\n";
const OLD = "console.log('PASS  old');\n";
const entry = (sha256, isolation = 'parallel') => ({ isolation, reason: 'fixture', sha256 });
const manifest = (register, over = {}) => JSON.stringify({ schema: 1, suites: {
    'test-session-register.js': entry(register),
    'test-steady.js': entry(sha(OLD)),
    'test-drifted.js': entry('0'.repeat(64)),       // stale at base, so not this diff's
    'test-serial.js': entry('0'.repeat(64), 'serial'), // a serial entry pins nothing
    ...over,
} });
const M = 'tooling/suite-isolation.json';
const reset = () => { g('checkout', '-q', '--', '.'); };

try {
    fs.mkdirSync(repo);
    fs.mkdirSync(home);
    put('package.json', JSON.stringify({ name: 'fixture', version: '0.0.0', scripts: { gate: 'npm run check:agents-md', 'check:agents-md': 'node -e "process.exit(0)"' } }));
    put(S, BEFORE);
    for (const n of ['steady', 'drifted', 'serial']) put(`tooling/test-${n}.js`, OLD);
    put(M, manifest(sha(BEFORE)));
    g('init', '-q');
    g('add', '.');
    g('commit', '-q', '-m', 'base');
    g('branch', 'base');

    let r = run(PINS);
    check('no edit: exit 0, 3 of 3 pins hashed, the older stale pin counted and not failed',
        r.code === 0 && /PASS, 3 of 3 parallel pins hashed, 0 stale in this diff, 1 stale outside it/.test(r.out), r.out);

    put(S, AFTER);
    r = run(PINS);
    check('the 279c4f77 defect: exit 1', r.code === 1, r.out);
    check('  naming the suite and both hashes', r.out.includes(`${S}: pin ${sha(BEFORE)}, file ${sha(AFTER)}`), r.out);
    check('  and no other suite', (r.out.match(/✗/g) || []).length === 1, r.out);
    r = run(GATE_FAST);
    check('gate-fast on that defect: exit 1, naming suite pins as the only failure', r.code === 1 && /FAIL — 1 step\(s\) or touched suite\(s\) failed: suite pins/.test(r.out), r.out);
    check('  and printing both hashes', r.out.includes(`pin ${sha(BEFORE)}, file ${sha(AFTER)}`), r.out);
    const rec = fs.readdirSync(path.join(home, 'autodev', 'locks', 'fast-gate.runs')).sort().pop();
    const pins = JSON.parse(fs.readFileSync(path.join(home, 'autodev', 'locks', 'fast-gate.runs', rec), 'utf8')).touched.pins;
    check('  and its run record carries the stale pin', pins && pins.status === 'FAIL' && pins.stale.length === 1 && pins.hashed === 3, JSON.stringify(pins));

    put(M, manifest(sha(AFTER)));
    r = run(PINS);
    check('re-pinned: exit 0', r.code === 0 && /0 stale in this diff/.test(r.out), r.out);
    r = run(GATE_FAST);
    check('gate-fast re-pinned: exit 0 and the population is printed', r.code === 0 && /suite pins: PASS, 3 of 3 parallel pins hashed/.test(r.out), r.out);
    reset();

    put(S, AFTER);
    g('commit', '-q', '-am', 'edit');
    r = run(PINS);
    check('a committed edit is caught too', r.code === 1 && r.out.includes(S), r.out);
    g('reset', '-q', '--keep', 'base');

    // Only the manifest is edited: no suite file is in the diff.
    put(M, manifest(sha(BEFORE), { 'test-serial.js': entry('1'.repeat(64)) }));
    r = run(PINS);
    check('a suite promoted to parallel with a wrong hash: exit 1, naming it alone', r.code === 1 && r.out.includes(`tooling/test-serial.js: pin ${'1'.repeat(64)}, file ${sha(OLD)}`) && (r.out.match(/✗/g) || []).length === 1, r.out);
    put(M, manifest(sha(BEFORE), { 'test-serial.js': entry('0'.repeat(64)) }));
    r = run(PINS);
    check('  also when only its isolation changed', r.code === 1 && r.out.includes('✗ tooling/test-serial.js'), r.out);
    put(M, manifest(sha(BEFORE), { 'test-drifted.js': entry('1'.repeat(64)) }));
    r = run(PINS);
    check('a stale pin replaced by another wrong hash: exit 1', r.code === 1 && r.out.includes(`tooling/test-drifted.js: pin ${'1'.repeat(64)}`), r.out);
    r = run(GATE_FAST);
    check('  and gate-fast fails on it too, on nothing else', r.code === 1 && /FAIL — 1 step\(s\) or touched suite\(s\) failed: suite pins/.test(r.out), r.out);
    put(M, manifest(sha(BEFORE), { 'test-drifted.js': entry(sha(OLD)) }));
    r = run(PINS);
    check('a stale pin corrected: exit 0 and none left', r.code === 0 && /0 stale in this diff, 0 stale outside it/.test(r.out), r.out);
    put(M, manifest(sha(BEFORE), { 'test-steady.js': { ...entry(sha(OLD)), reason: 'reworded' }, 'test-drifted.js': { ...entry('0'.repeat(64)), reason: 'reworded' } }));
    r = run(PINS);
    check('a reworded reason changes no pin: the older stale pin is still not failed', r.code === 0 && /1 stale outside it/.test(r.out), r.out);
    reset();

    g('rm', '-q', '--cached', M);
    g('commit', '-q', '-m', 'no manifest');
    g('branch', 'bare');
    g('add', M);
    g('commit', '-q', '-m', 'manifest added');
    const added = spawnSync(process.execPath, [PINS, '--root', repo, '--base', 'bare'], { encoding: 'utf8', windowsHide: true });
    check('a manifest the base does not have: every pin is this diff\'s', added.status === 1 && added.stdout.includes('✗ tooling/test-drifted.js') && /0 stale outside it/.test(added.stdout), added.stdout);
    g('reset', '-q', '--keep', 'base');

    put('tooling/test-drifted.js', AFTER);
    r = run(PINS);
    check('editing a suite that was already stale: exit 1, and not called made stale by this diff', r.code === 1 && /1 stale in this diff, 0 stale outside it/.test(r.out) && !/made stale/.test(r.out), r.out);
    reset();

    put('tooling/test-serial.js', AFTER);
    r = run(PINS);
    check('an edited serial suite is not a finding', r.code === 0 && /3 of 3/.test(r.out), r.out);
    reset();

    fs.rmSync(at(S));
    r = run(PINS);
    check('a deleted suite that keeps its pin: exit 1', r.code === 1 && /file unreadable or deleted/.test(r.out) && /2 of 3/.test(r.out), r.out);
    reset();

    fs.rmSync(at(M));
    r = run(PINS);
    check('no manifest: exit 2', r.code === 2 && /could not be read/.test(r.out), r.out);
    r = run(GATE_FAST);
    check('gate-fast with no manifest: exit 2, naming suite pins', r.code === 2 && /INDETERMINATE — suite pins/.test(r.out), r.out);
    put(M, '{');
    r = run(PINS);
    check('a manifest that is not JSON: exit 2', r.code === 2 && /not JSON/.test(r.out), r.out);
    put(M, JSON.stringify({ schema: 1, suites: {} }));
    r = run(PINS);
    check('a manifest that pins nothing: exit 2', r.code === 2 && /0 of 0/.test(r.out) && /nothing was checked/.test(r.out), r.out);
    put(M, JSON.stringify({ schema: 1, suites: { 'test-absent.js': entry('0'.repeat(64)) } }));
    r = run(PINS);
    check('pins that hash no file: exit 2', r.code === 2 && /0 of 1/.test(r.out) && /nothing was checked/.test(r.out), r.out);
    reset();

    const nb = spawnSync(process.execPath, [PINS, '--root', repo, '--base', 'no-such'], { encoding: 'utf8', windowsHide: true });
    check('an unreadable base: exit 2', nb.status === 2 && /COULD NOT READ/.test(nb.stderr), nb.stderr);
} catch (e) {
    failed++;
    console.log(`FAIL  the suite crashed: ${e.stack || e}`);
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\nsuite-pins: ${checks - failed}/${checks} checks passed`);
process.exitCode = failed ? 1 : 0;
