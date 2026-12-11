#!/usr/bin/env node
'use strict';
/**
 * gate-triage.js: is a red product gate receipt a verdict on the code, or a
 * run the machine cut short?
 *
 * A receipt is the wrapper log `{ git rev-parse HEAD; npm run gate; echo
 * "gate-receipt: exit $?"; } > r.log 2>&1`. Its red is INDETERMINATE (exit 2,
 * re-run, do not fix) only when all of these hold in its last run:
 *   - it ends `gate-receipt: exit N` with N not 0,
 *   - the step that failed printed a resource death: V8's "Fatal process out
 *     of memory", "JavaScript heap out of memory", ENOMEM or ENOSPC,
 *   - that step is vitest, its summary reports no failed test and no failed
 *     test file, and every unhandled error it counts is a worker that died
 *     ("Worker exited unexpectedly", "reaching memory limit") or one the pool
 *     could not start ("Failed to start forks worker").
 * Any failed test, any other unhandled error, or a log this cannot read keeps
 * the red (exit 1). A crash is no evidence about a test that never ran, and a
 * real failure beside a crash is still a real failure.
 *
 * [measured 2026-12-11] Project S, 6 receipts with "Fatal process out of
 * memory: Zone", all in `vitest run`: 4 had only worker crashes (exit 2
 * here), 2 also had failed tests (exit 1 here). One head went red on its
 * first and third runs with no memory death, so its second run's crash hid
 * nothing: re-running was the right answer.
 *
 * The harness gate (tooling/gate-lock.js) has its own, stricter rule in
 * tooling/gate-recovery.js, which needs machine evidence (event 2004, free
 * space under a floor). This reads product receipts, where no such sample
 * was taken.
 *
 *   node gate-triage.js <receipt.log> [--json]
 *   Exit 0 green, 1 red stands, 2 indeterminate (re-run), 64 usage or unreadable.
 */

const fs = require('fs');

const EXIT_RE = /^gate-receipt: exit (\d+)\s*$/gm;
const RESOURCE = [
    { kind: 'memory', re: /Fatal process out of memory|JavaScript heap out of memory|\bENOMEM\b/ },
    { kind: 'disk', re: /\bENOSPC\b/ },
];
// A worker that died, or one the pool could not start while the machine was out
// of memory. Each is one unhandled error in the vitest summary.
const WORKER_DEATH = /Worker exited unexpectedly|Worker terminated due to reaching memory limit|Failed to start forks worker/g;

function lastRun(text) {
    const exits = [...text.matchAll(EXIT_RE)];
    if (!exits.length) return null;
    const last = exits[exits.length - 1];
    const prev = exits[exits.length - 2];
    const start = prev ? prev.index + prev[0].length : 0;
    return { body: text.slice(start, last.index), exit: Number(last[1]) };
}

/** The text from the last `> <script>` npm header to the end of the run: the step that failed. */
function failedStep(body) {
    const heads = [...body.matchAll(/^> [^\r\n]+$/gm)];
    if (!heads.length) return { name: null, text: body };
    const from = heads.length > 1 && /^> \S+@\S+ /.test(heads[heads.length - 2][0]) ? heads[heads.length - 2] : heads[heads.length - 1];
    return { name: heads[heads.length - 1][0].slice(2).trim(), text: body.slice(from.index) };
}

function triage(text) {
    const run = lastRun(text);
    if (!run) return { exit: 64, verdict: 'unreadable', why: 'no "gate-receipt: exit N" line, so the gate did not finish in this log' };
    if (run.exit === 0) return { exit: 0, verdict: 'green', why: 'gate-receipt: exit 0' };
    const red = (why) => ({ exit: 1, verdict: 'red', why: `exit ${run.exit} stands: ${why}` });
    const step = failedStep(run.body);
    const hit = RESOURCE.find((r) => r.re.test(step.text));
    if (!hit) return red('the failed step printed no memory or disk death');
    if (!/\bvitest\b/.test(step.name || '')) return red(`the ${hit.kind} death is in "${step.name || 'an unnamed step'}", which this cannot read for an independent failure`);
    const files = step.text.match(/^ *Test Files +([^\r\n]+)$/m);
    const tests = step.text.match(/^ *Tests +([^\r\n]+)$/m);
    if (!files || !tests) return red('vitest printed no summary, so what it did not run is unknown');
    if (/\b\d+ failed\b/.test(files[1]) || /\b\d+ failed\b/.test(tests[1])) {
        return red(`tests failed beside the ${hit.kind} death (${tests[1].trim()})`);
    }
    if (/^ *FAIL +\S/m.test(step.text)) return red(`a FAIL line beside the ${hit.kind} death`);
    const errs = step.text.match(/^ *Errors +(\d+) errors?\b/m);
    const errors = errs ? Number(errs[1]) : 0;
    const deaths = (step.text.match(WORKER_DEATH) || []).length;
    if (errors > deaths) return red(`${errors} unhandled error(s), but only ${deaths} are workers that died`);
    if (!deaths) return red(`no vitest worker died, so the ${hit.kind} message did not end the run`);
    return { exit: 2, verdict: 'indeterminate', cause: hit.kind,
        why: `exit ${run.exit} is INDETERMINATE: ${deaths} vitest worker(s) died or could not start, out of ${hit.kind}, no test failed (${tests[1].trim()}). Re-run the gate, do not fix the code` };
}

module.exports = { triage, RESOURCE };

if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) {
        console.log('usage: node gate-triage.js <receipt.log> [--json]\nExit 0 green, 1 red stands, 2 indeterminate: a vitest worker died of memory or disk and no test failed, so re-run. 64 usage.');
    } else {
        const file = args.find((a) => !a.startsWith('--'));
        let r;
        if (!file) r = { exit: 64, verdict: 'usage', why: 'name a receipt log' };
        else {
            try { r = triage(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) { r = { exit: 64, verdict: 'unreadable', why: `cannot read ${file} (${e.code || e.message})` }; }
        }
        if (args.includes('--json')) console.log(JSON.stringify(r));
        else console.log(`gate-triage: ${r.verdict.toUpperCase()}: ${r.why}`);
        process.exitCode = r.exit;
    }
}
