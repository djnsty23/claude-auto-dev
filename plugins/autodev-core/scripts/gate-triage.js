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
// of memory. Vitest prints each unhandled error as one "Unhandled Error" block,
// and a block counts as a death when its text carries one of these.
const WORKER_DEATH = /Worker exited unexpectedly|Worker terminated due to reaching memory limit|Failed to start forks worker/;
const UNHANDLED_BLOCK = /^[\s\u23AF-]*Unhandled Error[\s\u23AF-]*$/gm;

/** The text of each "Unhandled Error" block, up to the next block or the summary. */
function unhandledBlocks(text) {
    const heads = [...text.matchAll(UNHANDLED_BLOCK)];
    const summary = text.search(/^ *Test Files +/m);
    return heads.map((h, i) => {
        const end = i + 1 < heads.length ? heads[i + 1].index : (summary > h.index ? summary : text.length);
        return text.slice(h.index, end);
    });
}

/** The last match of a line pattern: a step that ran vitest twice reports on its last run. */
function lastLine(text, re) {
    const all = [...text.matchAll(new RegExp(re.source, 'gm'))];
    return all.length ? all[all.length - 1] : null;
}

function lastRun(text) {
    const exits = [...text.matchAll(EXIT_RE)];
    if (!exits.length) return null;
    const last = exits[exits.length - 1];
    const prev = exits[exits.length - 2];
    const start = prev ? prev.index + prev[0].length : 0;
    // Anything after the last receipt line is a later run that never printed its
    // own: that run did not finish, so the earlier verdict does not stand for it.
    const after = text.slice(last.index + last[0].length);
    return { body: text.slice(start, last.index), exit: Number(last[1]), unfinished: /\S/.test(after) };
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
    if (run.unfinished) return { exit: 64, verdict: 'unreadable', why: 'output follows the last "gate-receipt: exit N" line, so a later run did not finish in this log' };
    if (run.exit === 0) return { exit: 0, verdict: 'green', why: 'gate-receipt: exit 0' };
    const red = (why) => ({ exit: 1, verdict: 'red', why: `exit ${run.exit} stands: ${why}` });
    const step = failedStep(run.body);
    const hit = RESOURCE.find((r) => r.re.test(step.text));
    if (!hit) return red('the failed step printed no memory or disk death');
    if (!/\bvitest\b/.test(step.name || '')) return red(`the ${hit.kind} death is in "${step.name || 'an unnamed step'}", which this cannot read for an independent failure`);
    const files = lastLine(step.text, /^ *Test Files +([^\r\n]+)$/);
    const tests = lastLine(step.text, /^ *Tests +([^\r\n]+)$/);
    if (!files || !tests) return red('vitest printed no summary, so what it did not run is unknown');
    if (/\b\d+ failed\b/.test(files[1]) || /\b\d+ failed\b/.test(tests[1])) {
        return red(`tests failed beside the ${hit.kind} death (${tests[1].trim()})`);
    }
    if (/^ *FAIL +\S/m.test(step.text)) return red(`a FAIL line beside the ${hit.kind} death`);
    const errs = lastLine(step.text, /^ *Errors +(\d+) errors?\b/);
    const errors = errs ? Number(errs[1]) : 0;
    if (!errors) return red(`vitest counted no unhandled error, so no worker death ended the run`);
    const blocks = unhandledBlocks(step.text);
    const deaths = blocks.filter((b) => WORKER_DEATH.test(b)).length;
    if (blocks.length !== errors) return red(`vitest counted ${errors} unhandled error(s) but printed ${blocks.length}, so they cannot all be read`);
    if (errors > deaths) return red(`${errors} unhandled error(s), but only ${deaths} are workers that died`);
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
            try { r = triage(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { r = { exit: 64, verdict: 'unreadable', why: `cannot read ${file} (${e.code || e.message})` }; }
        }
        if (args.includes('--json')) console.log(JSON.stringify(r));
        else console.log(`gate-triage: ${r.verdict.toUpperCase()}: ${r.why}`);
        process.exitCode = r.exit;
    }
}
