#!/usr/bin/env node
/**
 * test-gate-triage.js: a red product receipt whose only failure is a vitest
 * worker killed by memory or disk is INDETERMINATE (exit 2). Anything else
 * keeps its red.
 *
 * Subject: plugins/autodev-core/scripts/gate-triage.js, run as a subprocess
 * on hand-written receipts shaped like the Project S logs of 2026-12-11.
 *
 *   T1  worker died of "Fatal process out of memory", no test failed      -> 2
 *   T2  the same plus 2 failed tests                                     -> 1
 *   T3  the same plus a FAIL line but a summary with no failed count     -> 1
 *   T4  3 unhandled errors, only 1 a dead worker                         -> 1
 *   T5  a memory death and no worker died                                -> 1
 *   T6  a memory death in "next build", not vitest                       -> 1
 *   T7  red with no memory or disk death                                 -> 1
 *   T8  green                                                            -> 0
 *   T9  ENOSPC and a dead worker, no test failed                         -> 2
 *   T10 no gate-receipt line                                             -> 64
 *   T11 a memory death in an EARLIER run of the same log, last run red   -> 1
 *   T12 a pool that could not start workers, out of memory, none failed  -> 2
 *   T13 --json prints the verdict object
 *
 * PLANT. The subject is copied with the failed-count check removed, and
 * exactly T2 must go red.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'gate-triage.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-triage-'));
const SHA = '0123456789abcdef0123456789abcdef01234567';
let passed = 0;
let failed = 0;

const head = `${SHA}\n\n> shop@0.0.0 gate\n> npm run lint && npm run test\n\n> shop@0.0.0 lint\n> eslint .\n\n`;
const vitest = (body, summary, code) => `${head}> shop@0.0.0 test\n> vitest run\n\n${body}\n${summary}\n   Duration  298.32s\n\ngate-receipt: exit ${code}\n`;
const oom = '\n<--- Last few GCs --->\n#\n# Fatal process out of memory: Zone\n#\n';
const death = '⎯⎯ Unhandled Error ⎯⎯\nError: [vitest-pool]: Worker forks emitted error.\nCaused by: Error: Worker exited unexpectedly\n';
const noStart = '⎯⎯ Unhandled Error ⎯⎯\nError: [vitest-pool]: Failed to start forks worker for test files src/a.test.ts.\nCaused by: Error: [vitest-pool-runner]: Timeout waiting for worker to respond\n';
const other = '⎯⎯ Unhandled Error ⎯⎯\nTypeError: Cannot read properties of undefined (reading \'id\')\n';
const sum = (files, tests, errors) => ` Test Files  ${files}\n      Tests  ${tests}\n${errors ? `     Errors  ${errors} error${errors > 1 ? 's' : ''}\n` : ''}`;

const CASES = [
    ['T1', 'a vitest worker died of memory and no test failed: 2', vitest(` ✓ src/a.test.ts (4 tests)${oom}${death}`, sum('972 passed (973)', '16492 passed | 6 skipped (16500)', 1), 1), 2],
    ['T2', 'the same with 2 failed tests: 1', vitest(` × src/b.test.ts > b > times out 39037ms${oom}${death}`, sum('1 failed | 964 passed (977)', '2 failed | 16075 passed (16504)', 1), 1), 1],
    ['T3', 'a FAIL line beside the crash, though the summary counts no failure: 1', vitest(` FAIL  |node| src/c.test.ts > c > breaks${oom}${death}`, sum('972 passed (973)', '16492 passed (16500)', 1), 1), 1],
    ['T4', '3 unhandled errors, only 1 a dead worker: 1', vitest(`${oom}${death}${other}${other}`, sum('970 passed (972)', '16416 passed (16483)', 3), 1), 1],
    ['T5', 'a memory death but no worker died: 1', vitest(oom, sum('973 passed (973)', '16500 passed (16500)', 0), 1), 1],
    ['T6', 'a memory death in next build, not vitest: 1', `${head}> shop@0.0.0 build\n> next build\n${oom}\ngate-receipt: exit 1\n`, 1],
    ['T7', 'red with no memory or disk death: 1', vitest(` × src/d.test.ts > d > fails`, sum('1 failed | 972 passed (973)', '1 failed | 16491 passed (16500)', 0), 1), 1],
    ['T8', 'green: 0', vitest(' ✓ src/a.test.ts (4 tests)', sum('973 passed (973)', '16500 passed (16500)', 0), 0), 0],
    ['T9', 'ENOSPC and a dead worker, no test failed: 2', vitest(`Error: ENOSPC: no space left on device, write\n${death}`, sum('972 passed (973)', '16492 passed (16500)', 1), 1), 2],
    ['T10', 'no gate-receipt line: 64', `${head}> vitest run\n${oom}`, 64],
    ['T11', 'the memory death was in an earlier run, the last run is an ordinary red: 1',
        vitest(`${oom}${death}`, sum('972 passed (973)', '16492 passed (16500)', 1), 1)
        + vitest(' × src/e.test.ts > e > fails', sum('1 failed | 972 passed (973)', '1 failed | 16491 passed (16500)', 0), 1), 1],
    ['T12', 'out of memory and the pool could not start 2 workers, none failed: 2', vitest(`${oom}${noStart}${noStart}`, sum('952 passed (957)', '15937 passed (16154)', 2), 1), 2],
];

function runCases(subject) {
    const res = {};
    for (const [id, name, text, want] of CASES) {
        const f = path.join(tmp, `${id}.log`);
        fs.writeFileSync(f, text);
        const r = spawnSync(process.execPath, [subject, f], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
        res[id] = { name, ok: r.status === want, got: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
    }
    return res;
}

const real = runCases(SUBJECT);
for (const [id, c] of Object.entries(real)) {
    if (c.ok) { passed++; console.log(`PASS  ${id}. ${c.name}`); } else { failed++; console.log(`FAIL  ${id}. ${c.name}  (exit ${c.got}; ${c.out.slice(0, 240)})`); }
}

{
    const f = path.join(tmp, 'T1.log');
    const r = spawnSync(process.execPath, [SUBJECT, f, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* checked below */ }
    const ok = r.status === 2 && j && j.verdict === 'indeterminate' && j.cause === 'memory' && /Re-run the gate/.test(j.why);
    if (ok) { passed++; console.log('PASS  T13. --json prints the verdict, the cause and the advice'); } else { failed++; console.log(`FAIL  T13. --json  (exit ${r.status}; ${String(r.stdout).slice(0, 200)})`); }
}

// PLANT: the failed-count check removed. Only T2 relies on it alone.
{
    const anchor = "if (/\\b\\d+ failed\\b/.test(files[1]) || /\\b\\d+ failed\\b/.test(tests[1])) {";
    const src = fs.readFileSync(SUBJECT, 'utf8');
    const dir = path.join(tmp, 'plant');
    fs.mkdirSync(dir);
    const copy = path.join(dir, 'gate-triage.js');
    if (src.split(anchor).length !== 2) { failed++; console.log('FAIL  PLANT: the anchor is not in the subject exactly once'); } else {
        fs.writeFileSync(copy, src.replace(anchor, 'if (false) {'));
        const res = runCases(copy);
        const red = Object.entries(res).filter(([, c]) => !c.ok).map(([id]) => id);
        if (JSON.stringify(red) === JSON.stringify(['T2'])) { passed++; console.log('PASS  PLANT the failed-count check off: exactly T2 went red'); } else { failed++; console.log(`FAIL  PLANT the failed-count check off: red ${red.join(', ') || 'none'}, expected T2`); }
    }
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
