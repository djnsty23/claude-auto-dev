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
 *   T14 a death message in test output, no unhandled error counted        -> 1
 *   T15 2 errors, one block naming two death messages, one other error   -> 1
 *   T16 vitest ran twice in the step, the last run failed a test         -> 1
 *   T17 a later run appended after the receipt never finished            -> 64
 *
 * PLANTS. The subject is copied with one check removed, and exactly the
 * cases that check alone decides must go red, by name.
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
const twice = '⎯⎯ Unhandled Error ⎯⎯\nError: Worker terminated due to reaching memory limit: JS heap out of memory\nCaused by: Error: Worker exited unexpectedly\n';
const vitestRun = (body, summary) => `${body}\n${summary}\n   Duration  12.00s\n`;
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
    ['T14', 'a death message printed by a test, but vitest counted no unhandled error: 1',
        vitest(` ✓ src/pool.test.ts > logs "Worker exited unexpectedly" (2 tests)${oom}`, sum('973 passed (973)', '16500 passed (16500)', 0), 1), 1],
    ['T15', '2 unhandled errors, one block naming two death messages, the other a TypeError: 1',
        vitest(`${oom}${twice}${other}`, sum('972 passed (973)', '16492 passed (16500)', 2), 1), 1],
    ['T16', 'vitest ran twice in the step: the first run only crashed, the last failed a test: 1',
        vitest(vitestRun(`${oom}${death}`, sum('972 passed (973)', '16492 passed (16500)', 1)) + ' × src/f.test.ts > f > fails',
            sum('1 failed | 40 passed (41)', '1 failed | 399 passed (400)', 0), 1), 1],
    ['T17', 'a run that died of memory, then a later run appended with no receipt of its own: 64',
        `${vitest(`${oom}${death}`, sum('972 passed (973)', '16492 passed (16500)', 1), 1)}${SHA}\n\n> shop@0.0.0 gate\n> npm run lint && npm run test\n`, 64],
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

// PLANTS: each removes one check. Exactly the named cases must go red.
const PLANTS = [
    { what: 'the failed-count check off', expect: ['T2', 'T16'],
        anchor: "if (/\\b\\d+ failed\\b/.test(files[1]) || /\\b\\d+ failed\\b/.test(tests[1])) {", to: 'if (false) {' },
    { what: 'the no-unhandled-error check off', expect: ['T14', 'T5'],
        anchor: 'if (!errors) return red(', to: 'if (false) return red(' },
    { what: 'deaths counted by message, not by block', expect: ['T15'],
        anchor: 'blocks.filter((b) => WORKER_DEATH.test(b)).length', to: "(step.text.match(new RegExp(WORKER_DEATH.source, 'g')) || []).length" },
    { what: 'the first summary read, not the last', expect: ['T16'],
        anchor: "const all = [...text.matchAll(new RegExp(re.source, 'gm'))];\n    return all.length ? all[all.length - 1] : null;", to: "return text.match(new RegExp(re.source, 'm'));" },
    { what: 'output after the last receipt ignored', expect: ['T17'],
        anchor: 'unfinished: /\\S/.test(after)', to: 'unfinished: false' },
];
const src = fs.readFileSync(SUBJECT, 'utf8');
PLANTS.forEach((p, i) => {
    const label = `PLANT ${p.what}: exactly ${p.expect.join(' and ')} went red`;
    if (src.split(p.anchor).length !== 2) { failed++; console.log(`FAIL  ${label}  (the anchor is not in the subject exactly once)`); return; }
    const dir = path.join(tmp, `plant-${i}`);
    fs.mkdirSync(dir);
    const copy = path.join(dir, 'gate-triage.js');
    fs.writeFileSync(copy, src.replace(p.anchor, p.to));
    const red = Object.entries(runCases(copy)).filter(([, c]) => !c.ok).map(([id]) => id).sort();
    if (JSON.stringify(red) === JSON.stringify([...p.expect].sort())) { passed++; console.log(`PASS  ${label}`); } else { failed++; console.log(`FAIL  ${label}  (red ${red.join(', ') || 'none'})`); }
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold a handle */ }
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
