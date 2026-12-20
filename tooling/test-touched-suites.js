#!/usr/bin/env node
'use strict';
// test-touched-suites.js: drives tooling/touched-suites.js and tooling/gate-fast.js as
// subprocesses against a hand-built git fixture.
//
// The fixture has one suite per way a suite can reach a file, and one that reaches
// nothing, so each reach rule has its own assertion:
//   test-alpha   names lib/subject.js by basename in a path.join
//   test-beta    requires lib/hub.js, which requires lib/mid.js, which requires lib/leaf.js
//   test-gamma   names the fixture dir gamma-fix, whose m.json names lib/far.js (one hop)
//   test-delta   names nothing, so it is never selected
// Two more carry the real names WALKERS declares and name nothing either: only the
// declaration can select them, for any hook or plugin script.
// Then gate-fast must run the selected suite, go red on it, and write a run record
// with the head, the dirty flag and the failed suite's tail. With no base it is exit 2.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TOUCHED = path.join(__dirname, 'touched-suites.js');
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'touched-suites-'));
const repo = path.join(tmp, 'repo');
const home = path.join(tmp, 'home');
const g = (...args) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
};
const put = (rel, text) => { const p = path.join(repo, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const FILES = {
    'package.json': JSON.stringify({ name: 'fixture', version: '0.0.0', scripts: { gate: 'npm run check:agents-md', 'check:agents-md': 'node -e "process.exit(0)"' } }, null, 2),
    'lib/subject.js': 'module.exports = 1;\n',
    'lib/hub.js': "const path = require('path');\nmodule.exports = require(path.join(__dirname, 'mid.js'));\n",
    'lib/mid.js': "module.exports = require('./leaf.js');\n",
    'lib/leaf.js': 'module.exports = 2;\n',
    'lib/far.js': 'module.exports = 3;\n',
    'lib/other.js': 'module.exports = 4;\n',
    'tooling/test-alpha.js': "const fs = require('fs'); const path = require('path');\nconst S = path.join(__dirname, '..', 'lib', 'subject.js');\nif (fs.readFileSync(S, 'utf8').includes('BROKEN')) { console.log('FAIL  alpha saw the planted defect'); process.exitCode = 1; } else console.log('PASS  alpha');\n",
    'tooling/test-beta.js': "require('../lib/hub.js');\nconsole.log('PASS  beta');\n",
    'tooling/test-gamma.js': "const path = require('path');\nrequire(path.join(__dirname, 'fixtures', 'gamma-fix', 'm.json'));\nconsole.log('PASS  gamma');\n",
    'tooling/fixtures/gamma-fix/m.json': JSON.stringify({ file: 'lib/far.js' }),
    'tooling/test-delta.js': "console.log('PASS  delta');\n",
    'plugins/p/hooks/h.js': 'module.exports = 7;\n',
    'plugins/p/scripts/lib/s.js': 'module.exports = 8;\n',
    'plugins/p/README.md': 'p\n',
    'plugins/p/scripts/locker.js': "module.exports = require('./ledger-lock.js');\n",
    'tooling/test-window-probe.js': "console.log('PASS  window');\n",
    'tooling/frontier/run.js': 'module.exports = 9;\n',
    'tooling/test-find-shared-rmw.js': "const fs = require('fs'); const path = require('path');\nconst dir = path.join(__dirname, '..', 'plu' + 'gins', 'p', 'hooks');\nif (fs.readdirSync(dir).some((n) => fs.readFileSync(path.join(dir, n), 'utf8').includes('UNLOCKED'))) { console.log('FAIL  the walk saw the planted hook'); process.exitCode = 1; } else console.log('PASS  walk');\n",
    'tooling/test-ledger-writers.js': "console.log('PASS  writers');\n",
    // The runner behind `npm test` and its executor match tooling/test-*.js but are
    // not suites: the runner runs every suite, so gate-fast's per-suite limit can only
    // time it out. Both reach files a suite reaches. If either ever runs, it says so.
    'lib/runner-dep.js': 'module.exports = 6;\n',
    'tooling/test-all.js': "require('../lib/runner-dep.js');\nconsole.log('FAIL  the runner ran as a touched suite'); process.exitCode = 1;\n",
    'tooling/test-all-pool.js': "require('../lib/leaf.js');\nconsole.log('FAIL  the pool ran as a touched suite'); process.exitCode = 1;\n",
    // A suite that grades the runner names it, so a runner edit is still graded.
    'tooling/test-runner-guard.js': "const path = require('path');\nconst RUNNER = path.resolve(__dirname, 'test-all.js');\nconsole.log('PASS  runner-guard', RUNNER.length > 0);\n",
};
// gate-fast refuses a tree with no readable suite pin.
FILES['tooling/suite-isolation.json'] = JSON.stringify({ schema: 1, suites: { 'test-delta.js': {
    isolation: 'parallel', reason: 'fixture', sha256: require('crypto').createHash('sha256').update(FILES['tooling/test-delta.js']).digest('hex') } } });

function setup() {
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    g('init', '-q');
    g('config', 'user.email', 'fixture@example.invalid');
    g('config', 'user.name', 'fixture');
    for (const [rel, text] of Object.entries(FILES)) put(rel, text);
    g('add', '.');
    g('commit', '-q', '-m', 'fixture');
    g('update-ref', 'refs/remotes/origin/main', 'HEAD');
}

function select(extra = []) {
    const r = spawnSync(process.execPath, [TOUCHED, '--root', repo, '--json', ...extra], { encoding: 'utf8' });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* reported below */ }
    return { code: r.status, j, out: r.stdout + r.stderr, names: j ? j.selected.map((s) => s.suite).sort() : null };
}

/** Plant a change to `rel`, select, then restore it with the inverse write. */
function touching(rel, fn) {
    const before = fs.readFileSync(path.join(repo, rel), 'utf8');
    put(rel, `${before}// touched\n`);
    try { return fn(select()); } finally { put(rel, before); }
}

function gateFast(extra = []) {
    const r = spawnSync(process.execPath, [GATE_FAST, '--root', repo, ...extra], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: home } });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function lastRecord() {
    const dir = path.join(home, 'autodev', 'locks', 'fast-gate.runs');
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return null; }
    if (!names.length) return null;
    const recs = names.map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')));
    return recs.sort((a, b) => String(a.endUtc).localeCompare(String(b.endUtc))).pop();
}

try {
    setup();

    // -- Selection, one reach rule per assertion -----------------------------------
    let r = select();
    check('a clean tree selects nothing and still reads the population', r.code === 0 && r.names && r.names.length === 0 && r.j.suites === 8, r.out);

    touching('lib/subject.js', (x) => check('a basename named in a path.join selects that suite only', JSON.stringify(x.names) === '["tooling/test-alpha.js"]', x.out));
    touching('lib/leaf.js', (x) => check('a file three require() levels down selects the suite (require closure)', JSON.stringify(x.names) === '["tooling/test-beta.js"]', x.out));
    touching('lib/far.js', (x) => check('a file a fixture names selects the suite that names the fixture dir (one hop)', JSON.stringify(x.names) === '["tooling/test-gamma.js"]', x.out));
    touching('tooling/fixtures/gamma-fix/m.json', (x) => check('the fixture file itself selects its suite', JSON.stringify(x.names) === '["tooling/test-gamma.js"]', x.out));
    touching('tooling/test-delta.js', (x) => check('a suite that names nothing is selected only by its own edit', JSON.stringify(x.names) === '["tooling/test-delta.js"]', x.out));
    touching('lib/other.js', (x) => check('a file no suite reaches selects nothing', x.names && x.names.length === 0, x.out));
    const walkers = '["tooling/test-find-shared-rmw.js","tooling/test-ledger-writers.js"]';
    touching('plugins/p/hooks/h.js', (x) => check('any hook selects the shared-write checker and the ledger-writers suite', JSON.stringify(x.names) === walkers, x.out));
    touching('plugins/p/scripts/lib/s.js', (x) => check('any plugin script does too, at any depth', JSON.stringify(x.names) === walkers, x.out));
    touching('tooling/frontier/run.js', (x) => check('the one ledger writer outside plugins selects the ledger-writers suite', JSON.stringify(x.names) === '["tooling/test-ledger-writers.js"]', x.out));
    touching('plugins/p/scripts/locker.js', (x) => check('a plugin script naming ledger-lock also selects the lock inventory suite',
        JSON.stringify(x.names) === '["tooling/test-find-shared-rmw.js","tooling/test-ledger-writers.js","tooling/test-window-probe.js"]', x.out));
    // A script that stops naming the lock leaves the inventory too: the base text still names it.
    {
        const rel = 'plugins/p/scripts/locker.js';
        const before = fs.readFileSync(path.join(repo, rel), 'utf8');
        const withLock = '["tooling/test-find-shared-rmw.js","tooling/test-ledger-writers.js","tooling/test-window-probe.js"]';
        put(rel, 'module.exports = 0;\n');
        let x = select();
        put(rel, before);
        check('a plugin script that drops ledger-lock still selects the lock inventory suite', JSON.stringify(x.names) === withLock, x.out);
        fs.unlinkSync(path.join(repo, rel));
        x = select();
        put(rel, before);
        check('a deleted plugin script that named ledger-lock still selects the lock inventory suite', JSON.stringify(x.names) === withLock, x.out);
    }
    touching('plugins/p/README.md', (x) => check('a plugin file that is not code selects neither', x.names && x.names.length === 0, x.out));
    {
        // The declaration against the real tree: what the checker and the census read, it covers.
        const { WALKERS } = require('./touched-suites.js');
        const rmw = require('./find-shared-rmw.js');
        const rel = (f) => path.relative(path.join(__dirname, '..'), f).split(path.sep).join('/');
        const scanned = [...new Set([...rmw.hookClosure(), ...rmw.allPluginFiles()].map(rel))];
        const missed = scanned.filter((f) => !WALKERS['tooling/test-find-shared-rmw.js'](f) || !WALKERS['tooling/test-ledger-writers.js'](f));
        check(`the declaration covers every file the checker scans (${scanned.length})`, scanned.length > 100 && missed.length === 0, missed.join('\n'));
        check('every declared walker is a suite on disk', Object.keys(WALKERS).length === 3 && Object.keys(WALKERS).every((s) => fs.existsSync(path.join(__dirname, '..', s))));
    }
    touching('lib/runner-dep.js', (x) => check('a file the runner requires selects the suite that names the runner, never the runner', JSON.stringify(x.names) === '["tooling/test-runner-guard.js"]', x.out));
    touching('tooling/test-all.js', (x) => check('a runner edit selects the suite that names the runner, never the runner', JSON.stringify(x.names) === '["tooling/test-runner-guard.js"]', x.out));
    touching('tooling/test-all-pool.js', (x) => check('a pool edit never selects the pool itself', x.names && !x.names.includes('tooling/test-all-pool.js'), x.out));

    // A staged deletion is absent from ls-files, like a committed deletion.
    g('rm', 'tooling/fixtures/gamma-fix/m.json');
    r = select();
    check('a deleted fixture still selects its dependent suite', JSON.stringify(r.names) === '["tooling/test-gamma.js"]', r.out);
    const missing = spawnSync(process.execPath, ['tooling/test-gamma.js'], { cwd: repo, encoding: 'utf8' });
    check('the selected suite exposes the missing fixture', missing.status === 1 && /MODULE_NOT_FOUND/.test(missing.stderr), missing.stderr);
    g('reset', '--hard', 'HEAD');

    // A new untracked file counts as touched.
    put('lib/new.js', 'module.exports = 5;\n');
    put('tooling/test-epsilon.js', "require('../lib/new.js');\n");
    r = select();
    check('an untracked suite and its untracked subject are selected', r.names && r.names.includes('tooling/test-epsilon.js'), r.out);
    fs.unlinkSync(path.join(repo, 'lib', 'new.js'));
    fs.unlinkSync(path.join(repo, 'tooling', 'test-epsilon.js'));

    r = select(['--base', 'refs/remotes/origin/no-such']);
    check('an unreadable base exits 2, never an empty selection', r.code === 2 && /COULD NOT READ/.test(r.out), r.out);

    // -- gate-fast runs the selection and records it -------------------------------
    let gf = gateFast();
    let rec = lastRecord();
    const head = g('rev-parse', 'HEAD');
    check('gate-fast on a clean tree exits 0 and says no suite was selected', gf.code === 0 && /touched suites: 0 of 8 selected/.test(gf.out), gf.out);
    check('the clean run record carries the head, dirty=false and exit 0', rec && rec.kind === 'gate-fast' && rec.head === head && rec.dirty === false && rec.exit === 0 && rec.touched.evidence.length === 0, JSON.stringify(rec));

    const subject = fs.readFileSync(path.join(repo, 'lib', 'subject.js'), 'utf8');
    put('lib/subject.js', `${subject}// BROKEN\n`);
    gf = gateFast();
    rec = lastRecord();
    put('lib/subject.js', subject);
    check('a touched suite that fails turns gate-fast red (exit 1) and names it', gf.code === 1 && /FAIL\s+tooling\/test-alpha\.js\s+exit=1/.test(gf.out) && /alpha saw the planted defect/.test(gf.out), gf.out);
    check('only the selected suite ran', !/test-beta|test-gamma|test-delta/.test(gf.out), gf.out);
    const ev = rec && rec.touched && rec.touched.evidence && rec.touched.evidence[0];
    check('the red run record is dirty, exit 1, and the failed suite carries its exit and tail',
        rec && rec.dirty === true && rec.exit === 1 && ev && ev.step === 'tooling/test-alpha.js' && ev.status === 'fail' && ev.exit === 1 && /planted defect/.test(ev.tail.text), JSON.stringify(rec));

    // The shape that merged: a hook nobody names, with the defect only a walking suite sees.
    const hook = fs.readFileSync(path.join(repo, 'plugins/p/hooks/h.js'), 'utf8');
    put('plugins/p/hooks/h.js', `${hook}// UNLOCKED\n`);
    gf = gateFast();
    put('plugins/p/hooks/h.js', hook);
    check('a defect only a walking suite sees turns gate-fast red', gf.code === 1 && /FAIL\s+tooling\/test-find-shared-rmw\.js\s+exit=1/.test(gf.out) && /PASS\s+tooling\/test-ledger-writers\.js/.test(gf.out), gf.out);

    // A diff in the runner's reach: gate-fast runs the suite that grades the runner,
    // never the runner itself, which on a real tree would hit the per-suite limit.
    const dep = fs.readFileSync(path.join(repo, 'lib', 'runner-dep.js'), 'utf8');
    put('lib/runner-dep.js', `${dep}// touched\n`);
    gf = gateFast();
    put('lib/runner-dep.js', dep);
    check('a diff the runner requires runs the suite naming the runner and exits 0', gf.code === 0 && /PASS\s+tooling\/test-runner-guard\.js/.test(gf.out), gf.out);
    check('the runner never runs as a touched suite', !/tooling\/test-all\.js|runner ran as a touched suite/.test(gf.out), gf.out);

    g('update-ref', '-d', 'refs/remotes/origin/main');
    gf = gateFast();
    check('gate-fast with no readable base is INDETERMINATE (exit 2)', gf.code === 2 && /touched suites: INDETERMINATE/.test(gf.out), gf.out);
    rec = lastRecord();
    check('the indeterminate run record says why', rec && rec.exit === 2 && rec.touched && /merge base/.test(rec.touched.error || ''), JSON.stringify(rec));
} catch (e) {
    failed++;
    console.log(`FAIL  the suite crashed: ${e.stack || e}`);
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\ntouched-suites: ${checks - failed}/${checks} checks passed`);
process.exitCode = failed ? 1 : 0;
