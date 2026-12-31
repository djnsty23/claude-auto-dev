#!/usr/bin/env node
/**
 * test-gate-fast-caps.js: a suite named in gate-fast's cap map runs under its own
 * deadline, every other suite keeps the 600 s default, and each suite line prints
 * its time and its cap.
 *
 *   C1  test-merge-lock.js, under any folder, and test-session-sweep.js have a 1500 s cap
 *   C2  an unlisted suite, and a name that only contains the listed one, keep 600 s
 *   C3  runSuite on a listed suite with no explicit cap records 1500 s and passes
 *   C4  runSuite on an unlisted suite with no explicit cap records 600 s
 *   C5  the cap is the kill deadline: a 4 s suite under a 1 s cap is INDETERMINATE,
 *       marked timed out, and its tail names the cap
 *   C6  the report line prints "of 1500s cap" and "of 600s cap", and TIMED OUT
 *
 * PLANT. gate-fast.js is copied with the map emptied (its relative requires made
 * absolute), and exactly C1, C3 and C6 must go red.
 *
 * The suites are real child processes. Only the 1 s cap in C5 is passed in.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.join(__dirname, 'gate-fast.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-fast-caps-'));

function cases(subjectPath) {
    const gf = require(subjectPath);
    const out = {};
    const check = (id, name, ok, detail) => { out[id] = { name, ok: Boolean(ok), detail }; };
    const dir = fs.mkdtempSync(path.join(tmp, 'suites-'));
    fs.mkdirSync(path.join(dir, 'tooling'));
    const suite = (name, ms, code) => {
        const p = path.join(dir, 'tooling', name);
        fs.writeFileSync(p, `setTimeout(() => { console.log('${name} done'); process.exitCode = ${code}; }, ${ms});\n`);
        return path.join('tooling', name);
    };
    const listed = suite('test-merge-lock.js', 50, 0);
    const plain = suite('test-something-else.js', 50, 0);
    const slow = suite('test-slow-one.js', 4000, 0);

    check('C1', 'test-merge-lock.js under any folder, and test-session-sweep.js, have a 1500 s cap',
        gf.suiteCapMs('tooling/test-merge-lock.js') === 1500000 && gf.suiteCapMs(path.join('a', 'b', 'test-merge-lock.js')) === 1500000
            && gf.suiteCapMs('tooling/test-session-sweep.js') === 1500000,
        `${gf.suiteCapMs('tooling/test-merge-lock.js')}`);
    check('C2', 'an unlisted suite and a look-alike name keep the 600 s default',
        gf.suiteCapMs('tooling/test-gate-fast.js') === 600000 && gf.suiteCapMs('tooling/test-merge-lock.js.bak') === 600000
            && gf.suiteCapMs('tooling/xtest-merge-lock.js') === 600000 && gf.SUITE_TIMEOUT_MS === 600000,
        `${gf.suiteCapMs('tooling/test-gate-fast.js')}`);
    return Promise.all([
        gf.runSuite(listed, dir),
        gf.runSuite(plain, dir),
        gf.runSuite(slow, dir, null, 1000),
    ]).then(([a, b, c]) => {
        check('C3', 'a listed suite with no explicit cap runs under 1500 s and passes', a.status === 'PASS' && a.capMs === 1500000 && !a.timedOut, JSON.stringify({ s: a.status, cap: a.capMs }));
        check('C4', 'an unlisted suite with no explicit cap runs under 600 s', b.status === 'PASS' && b.capMs === 600000, JSON.stringify({ s: b.status, cap: b.capMs }));
        check('C5', 'a 4 s suite under a 1 s cap is INDETERMINATE, timed out, and says so',
            c.status === 'INDETERMINATE' && c.timedOut === true && c.ms < 3500 && /timed out after 1 s/.test(c.tail.text),
            JSON.stringify({ s: c.status, ms: c.ms, t: c.tail.text.slice(-80) }));
        const text = gf.render([], [], 0, { ran: [a, b, c], suites: 3, files: 1, base: 'f'.repeat(40) });
        check('C6', 'the report prints each suite\'s time and cap, and TIMED OUT',
            /test-merge-lock\.js  exit=0  [\d.]+s of 1500s cap  \(touched\)/.test(text)
                && /test-something-else\.js  exit=0  [\d.]+s of 600s cap  \(touched\)/.test(text)
                && /test-slow-one\.js  exit=\S+  [\d.]+s of 1s cap, TIMED OUT  \(touched\)/.test(text),
            text.split('\n').filter((l) => /touched\)/.test(l)).join(' | '));
        return out;
    });
}

(async () => {
    let passed = 0;
    let failed = 0;
    const real = await cases(SUBJECT);
    for (const [id, c] of Object.entries(real)) {
        if (c.ok) { passed++; console.log(`PASS  ${id}. ${c.name}`); } else { failed++; console.log(`FAIL  ${id}. ${c.name}  (${c.detail})`); }
    }

    // PLANT: the map emptied. Relative requires point back at the real tooling folder.
    const anchor = "Object.freeze({ 'test-merge-lock.js': 1500000, 'test-session-sweep.js': 1500000 })";
    const src = fs.readFileSync(SUBJECT, 'utf8');
    if (src.split(anchor).length !== 2) { failed++; console.log('FAIL  PLANT: the anchor is not in gate-fast.js exactly once'); } else {
        const toolDir = __dirname.split(path.sep).join('/');
        const planted = src.replace(anchor, 'Object.freeze({})')
            .replace(/require\('\.\/([^']+)'\)/g, (m, p) => `require(${JSON.stringify(`${toolDir}/${p}`)})`)
            .replace(/require\('\.\.\/([^']+)'\)/g, (m, p) => `require(${JSON.stringify(`${path.dirname(__dirname).split(path.sep).join('/')}/${p}`)})`);
        const copy = path.join(tmp, 'gate-fast-planted.js');
        fs.writeFileSync(copy, planted);
        const res = await cases(copy);
        const red = Object.entries(res).filter(([, c]) => !c.ok).map(([id]) => id);
        if (JSON.stringify(red) === JSON.stringify(['C1', 'C3', 'C6'])) { passed++; console.log('PASS  PLANT the cap map emptied: exactly C1, C3 and C6 went red'); } else { failed++; console.log(`FAIL  PLANT the cap map emptied: red ${red.join(', ') || 'none'}, expected C1, C3, C6`); }
    }

    // The CLI still runs as a script, and requiring it does not start a gate.
    const r = spawnSync(process.execPath, [SUBJECT, '--help'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (r.status === 0 && /usage: node tooling\/gate-fast\.js/.test(r.stdout)) { passed++; console.log('PASS  CLI. --help still runs as a script'); } else { failed++; console.log(`FAIL  CLI. --help  (exit ${r.status})`); }

    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
})();
