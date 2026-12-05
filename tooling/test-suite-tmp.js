#!/usr/bin/env node
// Tests tooling/suite-tmp.js: every suite child gets its own temp root, and the
// root is gone when the child ends, whatever the child did.
//
// Why this exists: `[measured 2026-09-25]` the suites here leave their mkdtemp
// fixtures in os.tmpdir(), and one machine's temp directory gained 62,325
// entries in a day. The fix lives in the runners, so what has to be proven is
// the runners' behaviour, not any one suite's:
//
//   1. test-all.js, run over planted suites that leak, leaves NOTHING in the
//      temp dir it was given, and still reports PASS for the passing suite and
//      FAIL for the failing one. A control runs the same leaky suite without
//      the runner and counts what it leaves, so "nothing left" is the runner's
//      doing and not a fixture that never leaked.
//   2. A suite killed at its budget loses its root too, and the verdict stays
//      "no verdict" (driven through the --run CLI, a real subprocess).
//   3. A root that cannot be removed is reported on one line and does not
//      change the exit status the caller sees, for a red child and a green one.
//   4. A root that cannot be created leaves the suite running, on the shared
//      temp dir, with its own verdict.
//   5. Case variants of TEMP/TMP/TMPDIR in the base env are replaced, never
//      left beside the new keys, and the child's os.tmpdir() is the root.
//   6. The four runners that start suites all route through the helper.
//   7. The async spawnSuite resolves only after the child closed AND its root
//      is gone, keeps spawnSync's result shape (status, ETIMEDOUT, a spawn
//      error), and does not hang on a grandchild that holds its pipes.
//   8. THE OUTPUT CEILING. A buffered child that prints more than spawnSync's
//      1 MiB default, split across both streams the way the runner canary's
//      test-all.js child does, completes whole. A child past the ceiling, or
//      past a caller's own maxBuffer, still ends as ENOBUFS, and the message
//      names the bytes per stream, the limit and the fix. Every expected
//      number is a literal written here, never read from the helper.
//
// Run: node tooling/test-suite-tmp.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { tally, exitCode } = require('./spawn-budget.js');
const st = require('./suite-tmp.js');

const TOOLING = __dirname;
const HELPER = path.join(TOOLING, 'suite-tmp.js');
const TREE_HELPER = path.join(TOOLING, 'suite-process-tree.js');

const cases = [];
const check = (label, ok, detail) => cases.push([label, ok, detail]);
let infra = 0;
const indeterminate = [];

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'suitetmptest'));
process.on('exit', () => {
    try { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* reported by nobody: WORK is itself under a runner's root */ }
});
const mk = (name) => { const d = path.join(WORK, name); fs.mkdirSync(d, { recursive: true }); return d; };
const entries = (d) => fs.readdirSync(d);
const tmpEnv = (dir) => st.envWithTmp(process.env, dir);

// A leaky suite: three fixtures in os.tmpdir(), one holding a read-only file and
// one a nested tree (git objects are read-only, and fixtures nest), then it
// records the os.tmpdir() it saw into RECORDS so the test can find the root.
const RECORDS = mk('records');
const leaky = (name, exit) => [
    "const fs = require('fs'), os = require('os'), path = require('path');",
    "const a = fs.mkdtempSync(path.join(os.tmpdir(), 'leakfixture-'));",
    "fs.writeFileSync(path.join(a, 'ro.txt'), 'x'); fs.chmodSync(path.join(a, 'ro.txt'), 0o444);",
    "const b = fs.mkdtempSync(path.join(os.tmpdir(), 'leakfixture-'));",
    "fs.mkdirSync(path.join(b, 'deep', 'er'), { recursive: true }); fs.writeFileSync(path.join(b, 'deep', 'er', 'f'), 'y');",
    "fs.mkdtempSync(path.join(os.tmpdir(), 'leakfixture-'));",
    `fs.writeFileSync(path.join(${JSON.stringify(RECORDS)}, ${JSON.stringify(name)}), os.tmpdir());`,
    `process.exit(${exit});`,
].join('\n') + '\n';

// --- 1. test-all.js over planted suites ------------------------------------
{
    const root = mk('fixture-root');
    const tooling = path.join(root, 'tooling');
    fs.mkdirSync(tooling);
    fs.copyFileSync(path.join(TOOLING, 'test-all.js'), path.join(tooling, 'test-all.js'));
    fs.copyFileSync(HELPER, path.join(tooling, 'suite-tmp.js'));
    fs.copyFileSync(path.join(TOOLING, 'suite-process-tree.js'), path.join(tooling, 'suite-process-tree.js'));
    fs.copyFileSync(path.join(TOOLING, 'coverage-receipt.js'), path.join(tooling, 'coverage-receipt.js'));
    fs.writeFileSync(path.join(tooling, 'validate.js'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(tooling, 'test-a-leak-pass.js'), leaky('a', 0));
    fs.writeFileSync(path.join(tooling, 'test-b-leak-fail.js'), leaky('b', 1));

    const parent = mk('runner-parent');
    const r = spawnSync(process.execPath, [path.join(tooling, 'test-all.js')], {
        cwd: root, encoding: 'utf8', timeout: 120000,
        env: Object.assign(tmpEnv(parent), { AUTODEV_COVERAGE_STORE: mk('runner-store') }),
    });
    const out = (r.stdout || '') + (r.stderr || '');
    if (r.error || r.signal) {
        infra++;
        indeterminate.push('the fixture runner did not finish (' + (r.error ? r.error.code : r.signal) + ')');
    } else {
        check('test-all.js over a passing and a failing leaky suite exits 1', r.status === 1, 'exit ' + r.status);
        // The runner pads its state to five columns, then two spaces: `PASS   x`.
        check('  and still reports the passing suite PASS', /^PASS +test-a-leak-pass\s*$/m.test(out), out.slice(-600));
        check('  and the failing suite FAIL', /^FAIL +test-b-leak-fail\s*$/m.test(out), out.slice(-600));
        check('  and leaves NOTHING in the temp dir it was given', entries(parent).length === 0,
            entries(parent).join(', '));
        const seen = ['a', 'b'].map((n) => {
            try { return fs.readFileSync(path.join(RECORDS, n), 'utf8'); } catch { return null; }
        });
        check('both planted suites ran and recorded their os.tmpdir()', seen.every(Boolean), JSON.stringify(seen));
        if (seen.every(Boolean)) {
            check('  each saw its own root, named adsuite*, directly under the given temp dir',
                seen[0] !== seen[1] && seen.every((d) => path.dirname(d) === parent && path.basename(d).startsWith(st.PREFIX)),
                JSON.stringify(seen));
            check('  and neither root exists afterwards', seen.every((d) => !fs.existsSync(d)), JSON.stringify(seen));
        }
    }

    // CONTROL, derived from the subject: the same suite run bare leaks. Without
    // this, an empty parent above could mean the fixture never wrote anything.
    const bare = mk('bare-parent');
    const c = spawnSync(process.execPath, [path.join(tooling, 'test-a-leak-pass.js')], {
        encoding: 'utf8', timeout: 60000, env: tmpEnv(bare),
    });
    check('control: the same suite run without a runner leaves its 3 fixtures behind',
        c.status === 0 && entries(bare).filter((n) => n.startsWith('leakfixture-')).length === 3,
        `exit ${c.status}, left: ${entries(bare).join(', ')}`);
}

// --- 2. a suite killed at its budget ---------------------------------------
{
    const hang = path.join(mk('hang'), 'test-hang.js');
    fs.writeFileSync(hang, [
        "const fs = require('fs'), os = require('os'), path = require('path');",
        "const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hangfixture-'));",
        "fs.writeFileSync(path.join(d, 'held.txt'), 'x');",
        `fs.writeFileSync(path.join(${JSON.stringify(RECORDS)}, 'hang'), os.tmpdir());`,
        'setInterval(() => {}, 1000);',
    ].join('\n') + '\n');
    const parent = mk('hang-parent');
    const r = spawnSync(process.execPath, [HELPER, '--run', hang, '--timeout', '8000'], {
        encoding: 'utf8', timeout: 120000, env: tmpEnv(parent),
    });
    let rec = null;
    try { rec = fs.readFileSync(path.join(RECORDS, 'hang'), 'utf8'); } catch { /* checked below */ }
    if (r.error || r.signal || rec === null) {
        // The hang must have STARTED and written before the kill, or an empty
        // parent proves nothing about removal. Not a verdict either way.
        infra++;
        indeterminate.push('the hanging suite never recorded its root before the budget ('
            + (r.error ? r.error.code : r.signal || 'no record') + ')');
    } else {
        check('a suite killed at its budget is reported INDET, not PASS or FAIL',
            r.status === 2 && /^INDET {2}test-hang \(ETIMEDOUT\)/m.test(r.stdout), `exit ${r.status}: ${r.stdout}`);
        check('  its root is removed after the kill', /temp root removed/.test(r.stdout) && !fs.existsSync(rec),
            r.stdout + ' root=' + rec);
        check('  and the temp dir it was given is empty', entries(parent).length === 0, entries(parent).join(', '));
    }
}

// --- 3. a root that cannot be removed ---------------------------------------
{
    const parent = mk('rm-parent');
    for (const exit of [1, 0]) {
        const lines = [];
        const busy = () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; };
        const r = st.spawnSuiteSync(process.execPath, ['-e', `process.exit(${exit})`],
            { encoding: 'utf8' }, { label: 'rm-' + exit, parent, log: (l) => lines.push(l), rm: busy });
        check(`removal failure leaves an exit ${exit} as exit ${exit}`, r.status === exit, 'exit ' + r.status);
        check('  and is reported on exactly one line naming the root',
            lines.length === 1 && lines[0].includes('temp root not removed (EBUSY)') && lines[0].includes(r.tmpRoot),
            JSON.stringify(lines));
        check('  and the result says it was not removed', r.tmpRemoved === false && fs.existsSync(r.tmpRoot),
            `tmpRemoved=${r.tmpRemoved}`);
        fs.rmSync(r.tmpRoot, { recursive: true, force: true });
    }
    // Control: the same call with the real remover removes it and logs nothing.
    const lines = [];
    const r = st.spawnSuiteSync(process.execPath, ['-e', 'process.exit(1)'],
        { encoding: 'utf8' }, { label: 'rm-real', parent, log: (l) => lines.push(l) });
    check('control: with the real remover the root is gone and nothing is logged',
        r.status === 1 && r.tmpRemoved === true && !fs.existsSync(r.tmpRoot) && lines.length === 0,
        `exit ${r.status} tmpRemoved=${r.tmpRemoved} lines=${JSON.stringify(lines)}`);
}

// --- 4. a root that cannot be created ---------------------------------------
{
    const lines = [];
    const nowhere = path.join(WORK, 'no-such-parent');
    const r = st.spawnSuiteSync(process.execPath, ['-e', 'process.exit(1)'],
        { encoding: 'utf8' }, { label: 'mk', parent: nowhere, log: (l) => lines.push(l) });
    check('a root that cannot be created: the suite still runs and keeps its exit 1',
        r.status === 1 && r.tmpRoot === null && r.tmpRemoved === null, `exit ${r.status} root=${r.tmpRoot}`);
    check('  and it is said on one line', lines.length === 1 && /temp root not created \(ENOENT\)/.test(lines[0]),
        JSON.stringify(lines));
}

// --- 5. the child's temp variables -----------------------------------------
{
    const env = st.envWithTmp({ Temp: 'a', tmp: 'b', TmpDir: 'c', PATH_LIKE: 'kept' }, 'ROOT');
    const tmpish = Object.keys(env).filter((k) => st.TMP_KEYS.includes(k.toUpperCase()));
    check('case variants of TEMP/TMP/TMPDIR are dropped, not left beside the new keys',
        tmpish.sort().join(',') === 'TEMP,TMP,TMPDIR' && tmpish.every((k) => env[k] === 'ROOT'),
        JSON.stringify(env));
    check('  and every other variable is kept', env.PATH_LIKE === 'kept', JSON.stringify(env));

    const base = Object.assign({}, process.env, { Temp: path.join(WORK, 'stale-variant') });
    const r = st.spawnSuiteSync(process.execPath, ['-e', "process.stdout.write(require('os').tmpdir())"],
        { encoding: 'utf8', env: base }, { label: 'env', parent: mk('env-parent') });
    check("the child's os.tmpdir() is its root, even with a stale case variant in the base env",
        r.status === 0 && r.stdout === r.tmpRoot, `child=${r.stdout} root=${r.tmpRoot}`);
}

// --- 6. every runner routes through the helper ------------------------------
// The four places that start a suite as a child. A fifth runner added without
// the helper leaks again, so a new one belongs in this list.
const RUNNERS = ['test-all.js', 'check-suites-can-fail.js', 'find-untested-functions.js', 'find-vacuous-assertions.js'];
for (const f of RUNNERS) {
    const src = fs.readFileSync(path.join(TOOLING, f), 'utf8');
    check(`${f} requires suite-tmp.js and starts suites with spawnSuiteSync or spawnSuite`,
        /require\('\.\/suite-tmp\.js'\)/.test(src) && /spawnSuite(Sync)?\(/.test(src));
}

// --- 8. the output ceiling ---------------------------------------------------
// `[measured 2026-12-05]` spawnSync's maxBuffer caps stdout and stderr TOGETHER,
// so 700,000 bytes on each (1,400,000 combined, each under 1 MiB) overflows the
// default and must not overflow the ceiling.
{
    const parent = mk('buf-parent');
    const print = (out, err) => `process.stdout.write('o'.repeat(${out})); process.stderr.write('e'.repeat(${err}));`;
    const big = st.spawnSuiteSync(process.execPath, ['-e', print(700000, 700000)],
        { encoding: 'utf8' }, { label: 'buf-big', parent });
    check('a child printing 1,400,000 bytes across both streams completes under the ceiling',
        !big.error && big.status === 0 && big.signal === null,
        `error=${big.error && big.error.code} status=${big.status} signal=${big.signal}`);
    check('  and nothing is truncated: 700,000 bytes on each stream',
        String(big.stdout).length === 700000 && String(big.stderr).length === 700000,
        `stdout=${String(big.stdout).length} stderr=${String(big.stderr).length}`);
    check('the ceiling is 32 MiB (33,554,432 bytes)', st.SUITE_MAX_BUFFER === 33554432, String(st.SUITE_MAX_BUFFER));

    // Past the ceiling: killed, ENOBUFS, and a message a reader can act on.
    const over = st.spawnSuiteSync(process.execPath, ['-e', print(34000000, 0)],
        { encoding: 'utf8' }, { label: 'buf-over', parent });
    const msg = over.error ? over.error.message : '';
    check('a child printing 34,000,000 bytes is stopped as ENOBUFS, never a pass',
        Boolean(over.error) && over.error.code === 'ENOBUFS' && over.status !== 0,
        `error=${over.error && over.error.code} status=${over.status}`);
    check('  and the message names the 33554432-byte limit, stdout, and the fix',
        msg.includes('33554432-byte maxBuffer') && msg.includes('most of it on stdout')
            && msg.includes('SUITE_MAX_BUFFER in tooling/suite-tmp.js'), msg);
    check('  and its root is still removed', over.tmpRemoved === true, `tmpRemoved=${over.tmpRemoved}`);

    // A caller's own maxBuffer wins over the ceiling, and stderr is named when it
    // carries most of the output.
    const own = st.spawnSuiteSync(process.execPath, ['-e', print(1000, 100000)],
        { encoding: 'utf8', maxBuffer: 65536 }, { label: 'buf-own', parent });
    const ownMsg = own.error ? own.error.message : '';
    check("a caller's maxBuffer of 65,536 is kept, not raised to the ceiling",
        Boolean(own.error) && own.error.code === 'ENOBUFS' && ownMsg.includes('65536-byte maxBuffer'), ownMsg || 'no error');
    check('  and stderr is named when it carried most of the output',
        ownMsg.includes('most of it on stderr') && ownMsg.includes('1000 bytes on stdout'), ownMsg);
}

// --- 7. the async spawnSuite ------------------------------------------------
async function asyncCases() {
    const parent = mk('async-parent');
    {
        const chunks = [];
        let rootAtResolve = null;
        const r = await st.spawnSuite(process.execPath, ['-e', "process.stdout.write(require('os').tmpdir()); process.exitCode = 3"],
            { stdio: ['ignore', 'pipe', 'pipe'] }, { label: 'async-ok', parent, onStdout: (c) => chunks.push(c) });
        rootAtResolve = r.tmpRoot && fs.existsSync(r.tmpRoot);
        const saw = Buffer.concat(chunks).toString('utf8');
        check('spawnSuite resolves with the child\'s own status (3)', r.status === 3 && r.signal === null && !r.error, JSON.stringify(r));
        check('  the child ran in its root, and the root is gone BY THE TIME it resolves',
            saw === r.tmpRoot && rootAtResolve === false && r.tmpRemoved === true, `saw=${saw} root=${r.tmpRoot} existed=${rootAtResolve}`);
    }
    {
        const t0 = Date.now();
        const r = await st.spawnSuite(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
            { stdio: 'ignore', timeout: 1500 }, { label: 'async-timeout', parent });
        check('a timeout kill resolves with error ETIMEDOUT, like spawnSync',
            r.error && r.error.code === 'ETIMEDOUT' && Date.now() - t0 < 60000, JSON.stringify({ e: r.error && r.error.code, s: r.status, sig: r.signal }));
        check('  and its root is removed', r.tmpRemoved === true && !fs.existsSync(r.tmpRoot), r.tmpRoot);
    }
    {
        const r = await st.spawnSuite(path.join(WORK, 'no-such-executable'), [], { stdio: 'ignore' }, { label: 'async-enoent', parent });
        check('a spawn that never starts resolves with its error and removes the root',
            r.error && r.error.code === 'ENOENT' && r.tmpRemoved === true, JSON.stringify({ e: r.error && r.error.code, removed: r.tmpRemoved }));
    }
    {
        // A grandchild that inherits the pipes and outlives the child would hold
        // 'close' until it exits. The grace period ends that wait.
        const pidFile = path.join(WORK, 'grandchild.pid');
        const body = "const { spawn } = require('child_process');"
            + "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit', detached: true });"
            + `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); g.unref();`;
        const t0 = Date.now();
        const r = await st.spawnSuite(process.execPath, ['-e', body], { stdio: ['ignore', 'pipe', 'pipe'] },
            { label: 'async-held', parent, closeGraceMs: 1000, onStdout: () => {}, onStderr: () => {} });
        const took = Date.now() - t0;
        let gpid = null;
        try { gpid = Number(fs.readFileSync(pidFile, 'utf8')); } catch { /* checked below */ }
        if (gpid) { try { process.kill(gpid); } catch { /* already gone */ } }
        if (!gpid) {
            infra++;
            indeterminate.push('the held-pipe case never started its grandchild');
        } else {
            check('a grandchild holding the pipes does not hold the runner: resolved well before its 30 s',
                r.status === 0 && took < 20000, `took ${took} ms, status ${r.status}`);
            check('  and the result says the pipes were held', r.stdioHeld === true, JSON.stringify(r));
        }
    }
    // Execute the real supervisor with a simulated POSIX process table. This
    // checks TERM refusal and PID recycling on Windows without claiming a
    // Linux runtime check. Only the OS boundary is replaced.
    for (const recycle of [false, true]) {
        const root = 2000001, middle = 2000002, leaf = 2000003, stranger = 2000004;
        const started = Date.now();
        const born = Math.floor((started + 2000) / 1000) * 1000;
        const rows = new Map([
            [root, { parent: 0, born }], [middle, { parent: root, born }],
            [leaf, { parent: middle, born }], [stranger, { parent: 0, born }],
            [process.pid, { parent: 0, born: born - 10000 }],
        ]);
        const signals = [];
        let snapshots = 0, recycled = false;
        const send = (pid, signal) => {
            signals.push({ pid, signal, at: Date.now() });
            if (recycle && pid === leaf && signal === 'SIGTERM' && !recycled) {
                recycled = true;
                rows.set(leaf, { parent: 0, born: born + 10000 });
            } else if (signal === 'SIGKILL') rows.delete(pid);
        };
        const module = { exports: {} };
        const context = vm.createContext({ module, Buffer, setTimeout, clearTimeout,
            process: { pid: process.pid, platform: 'linux', env: {}, kill: send },
            require(name) {
                if (name !== 'node:child_process') throw new Error('Unexpected supervisor dependency: ' + name);
                return { spawn() {
                    snapshots++;
                    const child = new EventEmitter();
                    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
                    setImmediate(() => {
                        child.stdout.emit('data', [...rows].map(([pid, row]) =>
                            `${pid} ${row.parent} S ${new Date(row.born).toUTCString()}`).join('\n'));
                        child.emit('close', 0);
                    });
                    return child;
                } };
            },
        });
        vm.runInContext(fs.readFileSync(TREE_HELPER, 'utf8'), context, { filename: TREE_HELPER });
        const tree = module.exports.trackTree(root, started);
        let error;
        try { await tree.terminate(); } catch (e) { error = e; } finally { tree.stop(); }
        const forced = signals.filter(row => row.signal === 'SIGKILL');
        check(`POSIX simulation ${recycle}: live owner with an OS clock offset is supervised`, !error, error && error.message);
        check(`POSIX simulation ${recycle}: TERM refusal escalates and completes within 2500 ms`,
            forced.length > 0 && Date.now() - started < 2500
                && forced[0].at - signals[0].at >= 400,
            JSON.stringify({ snapshots, forced, signals: signals.slice(0, 3) }));
        check(`POSIX simulation ${recycle}: signals start with deepest descendant`,
            signals.slice(0, 3).map(row => row.pid).join(',') === [leaf, middle, root].join(','));
        check(`POSIX simulation ${recycle}: unrelated process survives`,
            rows.has(stranger) && !signals.some(row => row.pid === stranger));
        if (recycle) {
            check('PID recycling: replacement leaf survives and receives no KILL',
                recycled && rows.get(leaf)?.born === born + 10000 && !forced.some(row => row.pid === leaf));
        } else {
            check('POSIX simulation: every original owner is gone before resolve',
                snapshots > 1 && ![root, middle, leaf].some(pid => rows.has(pid)));
        }
    }
}

function report() {
let pass = 0, fail = 0;
for (const [label, ok, detail] of cases) {
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + label + (ok || !detail ? '' : '  -> ' + detail));
    ok ? pass++ : fail++;
}
console.log(`\n${tally(pass, fail, infra)}  (runners checked: ${RUNNERS.length}, subject: tooling/suite-tmp.js)`);
if (infra) console.log(`indeterminate: ${indeterminate.join(' | ')}`);
process.exitCode = exitCode(fail, infra);
}

asyncCases().then(report, (e) => { check('the async cases ran to the end', false, e && e.stack); report(); });
