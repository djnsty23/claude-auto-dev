#!/usr/bin/env node
// Acceptance test for F5: a suite must execute a wired hook before the hook is
// counted as tested. Expected failure before the fix: a matching path literal
// remains enough for check:hooks even when the suite exits before require(HOOK)
// and before every assertion.

const fs = require('fs');
const os = require('os');
const path = require('path');
const __sb = require('./spawn-budget.js');
// A STUBBED OR BROKEN HELPER IS A RED, NOT AN INDETERMINATE RUN.
// check-suites-can-fail.js proves a suite can fail by replacing its subject with
// `module.exports = {}` and requiring every covering suite to exit 1. Once these
// suites started requiring a shared helper, that stub made `runBudgeted`
// undefined; the resulting TypeError reached the uncaughtException handler,
// which correctly calls an unexpected throw INFRASTRUCTURE and exits 2 -- and
// the sweep reads a 2 as a REFUSAL, not a failure, so it reported a mid-sweep
// conflict and went INDETERMINATE. The honest classification poisoned the canary
// that proves the suite works. `[measured 2026-09-08]` found by the session on
// the same three suites; reproduced here at 55a841a with the stub applied by
// hand: two suites exited 2 and test-path-filter-deadlock, which has no
// uncaughtException handler, exited 1 -- three suites, one stub, two answers.
// A missing export is a defect in this repo's own code and belongs in the RED
// column. Only a CHILD PROCESS that produced no verdict is infrastructure.
for (const __fn of ['classify', 'reason', 'runBudgeted', 'tally']) {
    if (typeof __sb[__fn] !== 'function') {
        console.error('FAIL  spawn-budget.js does not export ' + __fn + '() -- this suite\'s own '
            + 'helper is missing or stubbed. That is a RED, not an indeterminate run.');
        process.exit(1);
    }
}
const { classify, reason, runBudgeted, tally } = __sb;
const { fileURLToPath } = require('url');

// Any uncaught throw in this suite is INFRASTRUCTURE: exit 2, never the
// ambient exit 1 the sweep could score as a canary red (Sol round-20).
process.on('uncaughtException', (e) => {
    console.error('infrastructure failure (uncaught): ' + ((e && (e.code || e.message)) || e));
    process.exit(2);
});

const ROOT = path.resolve(__dirname, '..');

// PRIVATE ISOLATION, as a COPY of the invoking tree (Sol's rounds 13-14).
// This suite mutates a suite file to exercise the checker; doing that in a
// shared tree was unfixable, and a worktree of HEAD tested the wrong
// population — an uncommitted wired hook or suite in the invoking tree was
// invisible to it. A file copy snapshots the tree exactly as it is,
// checker and population alike (under the stub sweep that means the
// stubbed checker, which is what keeps check:suites able to see this
// suite). No git metadata exists to strand: the sandbox is a plain temp
// dir, owned by the marker file it carries, reclaimed at startup when its
// owner pid is dead and removed on exit.
const crypto = require('crypto');
const SB_PREFIX = 'hookcheck-sb-';
const canonPath = (p) => {
    const r = path.resolve(p);
    let real;
    try { real = fs.realpathSync(r); } catch { real = r; }
    return process.platform === 'win32' ? real.toLowerCase() : real;
};
const CANON_ROOT = canonPath(ROOT);

// NO automatic reclamation of other runs' sandboxes (Sol's round-16
// recommendation, adopted whole — the same retreat that ended the lock-
// takeover spiral). Every ownership proof for a plain directory in a shared
// tmpdir is forgeable, and every claim/rollback dance has one more race, so
// this run deletes NOTHING it did not create. A stale sandbox is reported
// with its path and the human who can verify it deletes it.
const SB_SKIP = new Set(['.git', '.claude', 'node_modules']);
// Symlinks and junctions are SKIPPED, not copied: a link pointing outside
// the tree would let sandbox mutations escape the sandbox.
const sbKeep = (src) => !SB_SKIP.has(path.basename(src)) && !fs.lstatSync(src).isSymbolicLink();
// CONTENT+MODE manifest (Sol's round-16 blocker: size+mtime missed
// same-size edits, mode changes, and link swaps). Links are recorded, not
// skipped, so a file-to-link swap between the two source passes cannot
// hide; hashes make same-size edits visible.
const sbManifest = (root) => {
    const out = new Map();
    const walk = (rel) => {
        for (const e of fs.readdirSync(path.join(root, rel || '.'), { withFileTypes: true })) {
            if (SB_SKIP.has(e.name)) continue;
            const r = rel ? rel + '/' + e.name : e.name;
            const fp = path.join(root, r);
            const st = fs.lstatSync(fp);
            if (st.isSymbolicLink()) { out.set(r, 'LINK'); continue; }
            if (e.isDirectory()) walk(r);
            else out.set(r, crypto.createHash('sha1').update(fs.readFileSync(fp)).digest('hex')
                + ':' + (st.mode & 0o777));
        }
    };
    walk('');
    return out;
};
// Cleanup registers BEFORE creation, null-guarded (rounds 17-18: register
// after verification and a refusal strands the sandbox; register after
// mkdtemp and a creation-adjacent throw still can). And a FAILED cleanup is
// loud: swallowing an rmSync error let a locked sandbox survive a green
// exit (Sol's round-18 blocker) — it logs the path and forces exit 2.
let SANDBOX = null;
process.on('exit', () => {
    if (!SANDBOX) return;
    try { fs.rmSync(SANDBOX, { recursive: true, force: true }); }
    catch (e) {
        console.error('sandbox cleanup FAILED (' + (e.code || e.message) + ') — left at ' + SANDBOX);
        process.exitCode = 2;
    }
});
try {
    // Everything from temp enumeration to the snapshot proof is
    // INFRASTRUCTURE: any exception in it exits 2, because an exit 1 reads
    // as this suite going red, which the sweep could score as a canary
    // (rounds 17-18 moved this boundary out to cover the enumeration and
    // mkdtemp themselves).
    for (const d of fs.readdirSync(os.tmpdir())) {
        const m = d.match(new RegExp('^' + SB_PREFIX + '(\\d+)-'));
        if (!m) continue;
        let alive = false;
        try { process.kill(parseInt(m[1], 10), 0); alive = true; }
        catch (e) { alive = e.code === 'EPERM'; }
        if (!alive) {
            console.error('note: stale sandbox left by dead pid ' + m[1] + ' at '
                + path.join(os.tmpdir(), d) + ' — verify and delete it manually');
        }
    }
    // The snapshot would recurse into itself if tmpdir lives inside the
    // source tree; refuse rather than copy forever.
    if (canonPath(os.tmpdir()) === CANON_ROOT || canonPath(os.tmpdir()).startsWith(CANON_ROOT + path.sep)) {
        console.error('refusing: TMPDIR is inside the source tree — the snapshot would recurse into itself');
        process.exit(2);
    }
    SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), SB_PREFIX + process.pid + '-'));
    // Three-way proof: source-before, destination, source-after must agree,
    // and the destination traversal must contain no links at all. Any
    // disagreement is a mid-copy change or an escape vector, and the run
    // refuses rather than measures it.
    const before = sbManifest(ROOT);
    fs.cpSync(ROOT, SANDBOX, { recursive: true, filter: sbKeep });
    const dest = sbManifest(SANDBOX);
    const after = sbManifest(ROOT);
    const refuse = (why) => {
        console.error('refusing: ' + why + ' — re-run when the tree is quiet');
        process.exit(2);
    };
    if (before.size !== after.size) refuse('the source tree changed while it was being snapshotted');
    for (const [k, v] of before) if (after.get(k) !== v) refuse('the source tree changed while it was being snapshotted');
    let files = 0;
    for (const [k, v] of before) {
        if (v === 'LINK') { if (dest.has(k)) refuse('a link was copied into the sandbox'); continue; }
        files++;
        if (dest.get(k) !== v) refuse('the sandbox does not match the source it was copied from');
    }
    for (const v of dest.values()) if (v === 'LINK') refuse('the sandbox contains a link');
    if (dest.size !== files) refuse('the sandbox holds files the source manifest does not');
} catch (e) {
    // Snapshot INFRASTRUCTURE failing is indeterminate, not a finding: an
    // exit 1 here would read as this suite going red, which the sweep could
    // score as a successful canary (Sol's round-17 blocker).
    console.error('snapshot infrastructure failed: ' + (e.code || e.message));
    process.exit(2);
}
const CHECK = path.join(SANDBOX, 'tooling', 'find-untested-hooks.js');
if (process.env.HOOK_CHECK) fs.copyFileSync(path.resolve(process.env.HOOK_CHECK), CHECK);

const cases = [];
const check = (label, ok, detail) => cases.push([label, ok, detail]);
const detail = (r) => `status=${r.status} signal=${r.signal} error=${r.error?.message || 'none'}`;

/* THE LABEL MUST NOT OUTRUN THE OBSERVATION. The assertions here report what they
   saw, deliberately (see the note below), and that is right. What went wrong is
   the WORDING they report it under: when the checker exits 2 it has declared
   ITSELF indeterminate — an evidence-producing suite failed and its coverage was
   discarded — and an assertion named "exits 1 when a wired hook is never
   executed" then goes red saying, in effect, that a hook is untested. Nothing of
   the kind was established.

   `[measured 2026-09-11]` that is not hypothetical. Three suites went red on two
   PRs from ONE cause — an unclassified hook failing test-hooks-profile — and the
   brief written from those job logs diagnosed "each PR wires a hook that no suite
   drives", when `--json` on the same heads reported 26 wired, 26 executed, 0
   without evidence. The same cascade then recurred hours later on a different PR
   from a different upstream cause (a Windows-only failure in an unrelated suite),
   so it is a defect class, not an incident. find-untested-hooks.js already prints
   the honest sentence — "An indeterminate check must never read as a pass or as a
   proven gap" — and the assertion label one layer up threw it away.

   So the label carries the qualifier, attached to the same line a reader greps. */
const unresolved = (label, r, named) => (r && r.status === 2
    ? label + ' [UNRESOLVED, NOT A HOOK FINDING: the checker declared itself '
        + 'INDETERMINATE because evidence producer(s) failed and their coverage was '
        + 'discarded' + (named && named.length ? ' — ' + named.join('; ') : '')
        + '. Fix those suites and re-run; nothing here says a hook is untested.]'
    : label);

/* Covered directly, because the qualifier only ever appears when something else
   has already gone wrong — and a message that is only emitted during an incident
   is a message nobody has read before the incident. These cost no checker run. */
{
    const L = 'check:hooks exits 1 when a wired hook is never executed';
    const q = unresolved(L, { status: 2 }, ['test-foo.js exited 1']);
    check('the qualifier fires on a status-2 checker', q !== L && /UNRESOLVED/.test(q));
    check('  and it names the evidence producer that failed', /test-foo\.js exited 1/.test(q));
    check('  and it denies the hook reading in the LABEL, where a log grep will see it',
        /NOT A HOOK FINDING/.test(q));
    check('the label is untouched on a real verdict', unresolved(L, { status: 1 }, []) === L);
    check('  and on a green run', unresolved(L, { status: 0 }, []) === L);
    check('  and when there is no result at all', unresolved(L, null, []) === L);
}

// A child that errored, was signalled, or carries a null status produced no
// verdict; that is infrastructure (exitCode 2), while the assertions still
// report what they saw (Sol round-20).
//
// `[measured 2026-09-07]` that second half is why a timed-out run of this suite
// reads as a code defect. Under concurrent load the 240s checker budget blew,
// and the run printed `10 passed, 2 failed` with both failures reading
// `status=null signal=SIGTERM ETIMEDOUT` — the SAME timeout counted once here as
// infrastructure and again as two red assertions, with only the tally in front
// of the reader and only passed/failed in it. The assertions still report what
// they saw, deliberately; what is new is that the tally NAMES the indeterminate
// count, so the line a reader ends on agrees with the exit code.
const indeterminate = [];
const infra = (r, what, expect2 = false) => {
    // An UNEXPECTED child exit 2 is the child declaring itself indeterminate,
    // and demoting that to an outer assertion-failure 1 would let the sweep
    // read it as a red verdict (Sol round-21). Call sites that deliberately
    // provoke a 2 say so.
    if (classify(r, expect2 ? 'exit2' : undefined) === 'infrastructure') {
        const why = reason(r) + (r.attempts > 1 ? `; ${r.attempts} attempts, budget ${r.budgetMs}ms` : '');
        console.error('infrastructure: ' + what + ' did not produce a verdict (' + why + ')');
        indeterminate.push(what + ' (' + why + ')');
        process.exitCode = 2;
    }
    return r;
};

// `[measured 2026-12-08]` The whole checker took 232 s alone on 32 cores, so 240 s had no
// room: two gates in a row timed out, and the retry got the same 240 s because
// contentionFactor() reads 1.00 there. 450 s leaves the rest of this suite 150 s
// inside the 600 s its runners allow. A longer wait changes no verdict.
const CHECKER_BUDGET_MS = 450000;

// The checker exits 2 when ANY of its 27 candidate suites fails inside the
// sandbox, and it names them in `failedSuites`. Until 2026-09-08 this suite
// discarded that: a gate run reported only `the checker (status 2)`, so the
// culprit had to be re-derived by hand. A count with no members
// (rule-gate-integrity 4). The JSON still parses on a 2, so the names are read
// out of the same result and attached to the infrastructure line.
const runChecker = (expect2 = false, env = {}) => {
    // Compared AFTER the call, so the names are attached to the entry THIS call
    // pushed and never to one left by an earlier run.
    const before = indeterminate.length;
    const result = infra(runBudgeted(process.execPath, [CHECK, '--json'], {
        cwd: SANDBOX,
        env: { ...process.env, ...env },
        encoding: 'utf8',
        windowsHide: true,
        // Must exceed the checker's per-suite timeout. GitHub's hosted Windows
        // runners can need more than two minutes during duplicate CI runs.
        // On a timeout runBudgeted retries once at a contention-scaled budget;
        // the cap keeps the pair ordered (the checker's own per-suite budget
        // caps at 600s) and bounds how long `npm test` waits before being told
        // the run was indeterminate.
        timeout: CHECKER_BUDGET_MS,
        maxTimeout: 900000,
    }), 'the checker', expect2);
    let json = null;
    try { json = JSON.parse(result.stdout); } catch { /* reported by controls */ }
    const failed = (json && json.failedSuites) || [];
    if (failed.length && indeterminate.length > before) {
        indeterminate[indeterminate.length - 1] += ' — candidate suite(s) that failed inside the '
            + `sandbox: ${failed.join('; ')}`;
        console.error('  the checker named its failed candidate(s): ' + failed.join('; '));
    }
    return { result, json };
};

const runSuite = (file, extraEnv = {}) => infra(runBudgeted(process.execPath, [file], {
    cwd: SANDBOX,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    windowsHide: true,
    timeout: 60000,
    maxTimeout: 300000,
}), path.basename(file));

// Rename-based mutation inside the sandbox: the original is renamed aside
// (never rewritten), the mutant is created O_EXCL, and the original returns
// via link(). Artifact names are random, never PID-derived — PID reuse plus
// a replacing rename could clobber a preserved artifact from an earlier
// run. Unexpected states are reported and fail the run via
// process.exitCode, never silently absorbed.
let mutSeq = 0;
const installMutant = (file, content) => {
    const orig = file + '.orig-' + crypto.randomBytes(6).toString('hex');
    fs.renameSync(file, orig);
    try { fs.writeFileSync(file, content, { flag: 'wx' }); }
    catch (e) {
        try { fs.linkSync(orig, file); fs.unlinkSync(orig); }
        catch { console.error('original preserved at ' + orig); }
        throw e;
    }
    return orig;
};
const removeMutant = (file, orig, wrote) => {
    try {
        const cap = file + '.cap-' + crypto.randomBytes(6).toString('hex');
        let claimed = false;
        try { fs.renameSync(file, cap); claimed = true; }
        catch { console.error('NOT CLEANED: ' + file + ' was deleted while mutated'); process.exitCode = 2; }
        if (claimed) {
            if (fs.readFileSync(cap, 'utf8') === wrote) fs.unlinkSync(cap);
            else {
                console.error('NOT CLEANED: foreign content on ' + file + ' captured at ' + cap);
                process.exitCode = 2;
            }
        }
        fs.linkSync(orig, file);
        fs.unlinkSync(orig);
    } catch (e) {
        console.error('RESTORE INCOMPLETE for ' + file + ' (' + (e.code || e.message)
            + '); the original is at ' + orig);
        process.exitCode = 2;
    }
};

/* THE MUTATION PASSES RUN THE CHECKER ON THE TARGET HOOK ALONE.
   `[measured 2026-10-07]` this suite took 12m45s standalone and blew the
   test-all deadline under load. The profile: one checker pass runs every
   candidate suite serially under coverage (41 suites, ~150s idle), and the suite
   made three full passes. The baseline pass is the only execution-evidence gate
   on the real population (validate runs --referenced-only), so it stays whole.
   The two mutation passes grade the checker's verdict logic on ONE hook, and
   the target is chosen one-to-one: no other suite executes it and its suite
   executes nothing else. Dropping the other hooks therefore removes no evidence
   about the target. It removes 40 unrelated suites whose flake would turn the
   mutated verdict into exit 2 and leave the assertion UNRESOLVED.
   The population is narrowed in the sandbox's hooks.json files, never in the
   checker, so the checker under test runs its normal code path. The files are
   swapped with the same rename-and-restore discipline as the suite mutants and
   restored before any suite runs again. A control grades the narrowed
   population: had narrowing removed the target too, the checker would refuse
   with exit 1 on zero hooks, and "exits 1" would pass for the wrong reason. */
const wiresTarget = (h, target) => {
    const cmd = [h.command || '', ...(h.args || [])].join(' ');
    const at = cmd.indexOf(target.name);
    return at !== -1 && (at === 0 || !/[\w-]/.test(cmd[at - 1]));
};
const narrowPopulation = (target) => {
    const installed = [];
    try {
        for (const plugin of fs.readdirSync(path.join(SANDBOX, 'plugins'))) {
            const file = path.join(SANDBOX, 'plugins', plugin, 'hooks', 'hooks.json');
            if (!fs.existsSync(file)) continue;
            const json = JSON.parse(fs.readFileSync(file, 'utf8'));
            const mine = plugin === target.plugin;
            const hooks = {};
            for (const [event, matchers] of Object.entries(json.hooks || {})) {
                const kept = (matchers || [])
                    .map((m) => ({ ...m, hooks: (m.hooks || []).filter((h) => mine && wiresTarget(h, target)) }))
                    .filter((m) => m.hooks.length);
                if (kept.length) hooks[event] = kept;
            }
            const narrowed = { ...json, hooks };
            if (Array.isArray(json.modules)) {
                narrowed.modules = json.modules.filter((m) =>
                    mine && typeof m === 'string' && path.basename(m) === target.name);
            }
            const wrote = JSON.stringify(narrowed, null, 2) + '\n';
            installed.push([file, installMutant(file, wrote), wrote]);
        }
    } catch (e) {
        for (const [file, orig, wrote] of installed) removeMutant(file, orig, wrote);
        throw e;
    }
    return () => { for (const [file, orig, wrote] of installed) removeMutant(file, orig, wrote); };
};
const runNarrowedChecker = (target, which, expect2 = false, env = {}) => {
    const restore = narrowPopulation(target);
    let run;
    try { run = runChecker(expect2, env); } finally { restore(); }
    const rows = run.json?.wiredRows || [];
    check(`control: the ${which} checker pass sees the target hook alone`,
        rows.length > 0 && rows.every((r) => r.plugin === target.plugin && r.name === target.name),
        `wired=${JSON.stringify(rows.map((r) => r.plugin + '/' + r.name))} error=${JSON.stringify(run.json?.error)}`);
    return run;
};

const insertAfterShebang = (source, insertion) => {
    if (!source.startsWith('#!')) return `${insertion}\n${source}`;
    const lineEnd = source.indexOf('\n');
    if (lineEnd === -1) return `${source}\n${insertion}\n`;
    return `${source.slice(0, lineEnd + 1)}${insertion}\n${source.slice(lineEnd + 1)}`;
};

// Returns { found, expected, dumps, urls } rather than a bare boolean.
//
// The boolean version reported only `coverage dumps=2` when it failed, which is
// a count with no population behind it. It cannot distinguish "the hook never
// executed" from "it executed and the paths compare unequal", and those have
// opposite fixes. That ambiguity produced a wrong diagnosis: an 8.3 short-name
// theory, mechanically real and reproduced under a forced RUNNER~1-style TEMP,
// which did not reproduce this failure at all. A control that cannot say what
// it compared sends the reader somewhere else entirely.
const rawCoverageEvidence = (coverageDir, file) => {
    const expected = canonPath(file);
    const base = path.basename(file).toLowerCase();
    const dumps = fs.readdirSync(coverageDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'));
    const urls = new Set();
    let found = false;
    for (const entry of dumps) {
        let coverage;
        try { coverage = JSON.parse(fs.readFileSync(path.join(coverageDir, entry.name), 'utf8')); }
        catch { continue; }
        for (const script of coverage.result || []) {
            if (!script.url || !script.url.startsWith('file://')) continue;
            let resolved;
            try { resolved = canonPath(fileURLToPath(script.url)); } catch { continue; }
            if (resolved === expected) found = true;
            // Same-basename only: the full list is thousands of node internals,
            // and the near-miss is the whole diagnostic value.
            else if (path.basename(resolved) === base) urls.add(resolved);
        }
    }
    return { found, expected, dumps: dumps.length, urls: [...urls] };
};

// An empty AUTODEV_HOOKCHECK_POOL is the default pool size, so the baseline
// exercises the pooled path whatever the caller's environment says.
const baselineStart = Date.now();
const baseline = runChecker(false, { AUTODEV_HOOKCHECK_POOL: '' });
// The checker's own elapsed time against its budget, so a slow drift
// shows in the log before it becomes a timeout.
console.log(`baseline checker: ${Math.round((Date.now() - baselineStart) / 1000)} s of a ${CHECKER_BUDGET_MS / 1000} s budget, `
    + `pool width ${baseline.json?.pool?.size}, ${baseline.json?.pool?.parallel?.length} pooled`);
check(unresolved('control: the committed hook checker has a parseable green baseline',
    baseline.result, baseline.json?.failedSuites),
    baseline.result.status === 0 && baseline.json?.wiredRows?.length > 0,
    detail(baseline.result));
// The default width follows the machine: half its cores, between 4 and 8.
// The bounds are literals here so a change to the checker's constants shows.
{
    const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    const want = Math.min(8, Math.max(4, Math.floor(cores / 2)));
    check(`control: the default pool width is ${want} on ${cores} cores`,
        baseline.json?.pool?.size === want, `pool.size ${baseline.json?.pool?.size}`);
}

// Pick a one-to-one row dynamically. Keeping the hook basename out of this
// suite's source prevents the source-reference detector from treating this
// acceptance test itself as coverage for the hook it is challenging.
const suiteUse = new Map();
for (const row of baseline.json?.wiredRows || []) {
    for (const suite of row.covering || []) {
        suiteUse.set(suite, (suiteUse.get(suite) || 0) + 1);
    }
}
const target = (baseline.json?.wiredRows || []).find((row) =>
    row.covering?.length === 1 && suiteUse.get(row.covering[0]) === 1);
check('control: the population contains a hook with one dedicated suite',
    !!target,
    'no one-to-one hook/suite row is available for the execution mutation');

let mutatedCheck = null;
let targetSuite = null;
let original = null;
if (target) {
    targetSuite = path.join(SANDBOX, 'tooling', target.covering[0]);
    original = fs.readFileSync(targetSuite, 'utf8');
    const ordinary = runSuite(targetSuite);
    check('control: the dedicated suite is green before the mutation',
        ordinary.status === 0 && ordinary.signal === null && !ordinary.error,
        detail(ordinary));

    try {
        // Preserve the exact path-resolving literal the old checker recognizes,
        // then exit before the hook load. A correct execution-based checker must
        // reject this even though the mutated suite itself exits successfully.
        const vacuousSrc = [
            '#!/usr/bin/env node',
            "const path = require('path');",
            `const HOOK = path.resolve(__dirname, '..', 'plugins', ${JSON.stringify(target.plugin)}, 'hooks', ${JSON.stringify(target.name)});`,
            "console.log('vacuous fixture exited before its subject');",
            'process.exit(0);',
            'require(HOOK);',
            '',
        ].join('\n');
        var vacuousOrig = installMutant(targetSuite, vacuousSrc);
        var vacuousWrote = vacuousSrc;

        const vacuous = runSuite(targetSuite);
        check('control: the vacuous replacement exits 0 without loading its hook',
            vacuous.status === 0 && vacuous.signal === null && !vacuous.error,
            detail(vacuous));
        mutatedCheck = runNarrowedChecker(target, 'vacuous-suite');
    } finally {
        if (vacuousOrig) removeMutant(targetSuite, vacuousOrig, vacuousWrote);
    }

    const restored = runSuite(targetSuite);
    check('control: the dedicated suite is restored after the mutation',
        restored.status === 0 && restored.signal === null && !restored.error,
        detail(restored));
}

if (target && mutatedCheck) {
    const untestedNames = (mutatedCheck.json?.untested || []).map((row) => row.name);
    check('check:hooks marks the referenced-but-unexecuted hook untested',
        untestedNames.includes(target.name),
        `untested=${JSON.stringify(untestedNames)}`);
    check(unresolved('check:hooks exits 1 when a wired hook is never executed',
        mutatedCheck.result, mutatedCheck.json?.failedSuites),
        mutatedCheck.result.status === 1 && mutatedCheck.result.signal === null
            && !mutatedCheck.result.error,
        detail(mutatedCheck.result));
}

// THE POOL IS EXERCISED, not only configured. The checker runs reviewed-parallel
// candidates in worker threads (find-untested-hooks.js, AUTODEV_HOOKCHECK_POOL).
// A baseline whose pool ran nothing would leave the worker path ungated.
check('control: the baseline ran reviewed-parallel candidates in the checker\'s pool',
    baseline.json?.pool?.size > 1 && baseline.json.pool.parallel?.length > 0 && !baseline.json.pool.note,
    `pool=${JSON.stringify(baseline.json?.pool)}`);
// A reviewed-parallel suite edited after its pin runs serial and says nothing,
// which is how seven of them drifted and pushed the checker past its budget.
check('no reviewed-parallel hook suite is demoted to serial by a stale pin',
    Array.isArray(baseline.json?.pool?.stale) && baseline.json.pool.stale.length === 0,
    `stale=${JSON.stringify(baseline.json?.pool?.stale)}: re-review and re-pin each in suite-isolation.json`);

// The stale-pin count must fire: pin the target's suite as parallel with a hash
// no file has, in the SANDBOX manifest only, and run the narrowed checker.
if (target) {
    const manifestFile = path.join(SANDBOX, 'tooling', 'suite-isolation.json');
    const doc = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const suiteName = target.covering[0];
    doc.suites[suiteName] = { isolation: 'parallel', reason: 'acceptance fixture: a stale pin', sha256: '0'.repeat(64) };
    const wrote = JSON.stringify(doc, null, 2) + '\n';
    const orig = installMutant(manifestFile, wrote);
    let staleRun;
    try { staleRun = runNarrowedChecker(target, 'stale-pin', false, { AUTODEV_HOOKCHECK_POOL: '' }); }
    finally { removeMutant(manifestFile, orig, wrote); }
    const stale = staleRun.json?.pool?.stale;
    check('a planted stale pin is reported by name and its suite runs serial',
        staleRun.result.status === 0
        && Array.isArray(stale) && stale.length === 1 && stale[0] === suiteName
        && !(staleRun.json?.pool?.parallel || []).includes(suiteName),
        `exit=${staleRun.result.status} stale=${JSON.stringify(stale)} parallel=${JSON.stringify(staleRun.json?.pool?.parallel)}`);
}

let failedSuiteCheck = null;
let pooledRedCheck = null;
// A line only the forced-red suite prints, so the checker's report can be
// graded on carrying the REASON a producer failed and not only its exit code.
const plantedFail = 'planted-red-' + crypto.randomBytes(4).toString('hex');
if (target && targetSuite && original) {
    const coverageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-red-coverage-'));
    const targetHook = path.join(SANDBOX, 'plugins', target.plugin, 'hooks', target.name);
    try {
        // Expected failure before the amendment: suiteProblems is advisory, so
        // after a red run's unusable coverage leaves the hook untested, the
        // checker exits 1 instead of the infrastructure-failure status 2. A
        // failed evidence producer makes the whole check indeterminate.
        const exitWrapper = [
            'const acceptanceExit = process.exit.bind(process);',
            'process.exitCode = 1;',
            `console.log('FAIL  ${plantedFail} (forced by test-hook-execution-evidence)');`,
            'process.exit = (code) => acceptanceExit(code === 0 ? 1 : code);',
        ].join('\n');
        const redSrc = insertAfterShebang(original, exitWrapper);
        var redOrig = installMutant(targetSuite, redSrc);
        var redWroteNow = redSrc;
        const forcedRed = runSuite(targetSuite, { NODE_V8_COVERAGE: coverageDir });
        check('control: the dedicated suite is red after the injected failure',
            forcedRed.status === 1 && forcedRed.signal === null && !forcedRed.error,
            detail(forcedRed));
        const cov = rawCoverageEvidence(coverageDir, targetHook);
        check('control: the forced-red suite emits raw V8 coverage for its hook',
            cov.found,
            `dumps=${cov.dumps} expected=${cov.expected} `
            + `same-basename-urls=${cov.urls.length ? JSON.stringify(cov.urls) : 'NONE'} `
            + '(NONE means the hook never executed; a listed url means it ran and the paths compare unequal)');
        // Both calls deliberately provoke exit 2. The first is the serial path.
        failedSuiteCheck = runNarrowedChecker(target, 'red-suite', true, { AUTODEV_HOOKCHECK_POOL: '1' });
        // The second runs the same red producer inside a pool worker. The mutant's
        // bytes match no review, so it is marked parallel in the SANDBOX manifest
        // only, which is safe because the narrowed pass runs this one suite.
        const manifestFile = path.join(SANDBOX, 'tooling', 'suite-isolation.json');
        const doc = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        const suiteName = path.basename(targetSuite);
        doc.suites[suiteName] = {
            ...(doc.suites[suiteName] || { reason: 'acceptance fixture: the forced-red target, run in the pool' }),
            isolation: 'parallel',
            sha256: crypto.createHash('sha256').update(Buffer.from(redSrc, 'utf8')).digest('hex'),
        };
        const manifestWrote = JSON.stringify(doc, null, 2) + '\n';
        const manifestOrig = installMutant(manifestFile, manifestWrote);
        try {
            pooledRedCheck = runNarrowedChecker(target, 'pooled red-suite', true, { AUTODEV_HOOKCHECK_POOL: '' });
        } finally { removeMutant(manifestFile, manifestOrig, manifestWrote); }
    } finally {
        if (redOrig) removeMutant(targetSuite, redOrig, redWroteNow);
        fs.rmSync(coverageDir, { recursive: true, force: true });
    }

    const restored = runSuite(targetSuite);
    check('control: the dedicated suite is restored after the red-suite mutation',
        restored.status === 0 && restored.signal === null && !restored.error,
        detail(restored));
}

const gradeFailedCandidate = (run, how) => {
    const failedRow = (run.json?.wiredRows || [])
        .find((row) => row.name === target.name);
    check(`coverage from a failed candidate suite is discarded${how}`,
        !failedRow?.covering?.includes(target.covering[0])
            && (run.json?.untested || []).some((row) => row.name === target.name),
        `covering=${JSON.stringify(failedRow?.covering)} untested=${JSON.stringify((run.json?.untested || []).map((row) => row.name))}`);
    check(`a failed candidate suite makes check:hooks exit 2${how}`,
        run.result.status === 2 && run.result.signal === null && !run.result.error,
        detail(run.result));
    // `[measured 2026-09-24]` a gate log read "exited 1" and nothing else, and
    // the suite then passed ten standalone runs, so the reason was gone for good.
    const entry = (run.json?.failedSuites || [])
        .find((e) => e.startsWith(path.basename(targetSuite) + ' '));
    check(`a failed candidate carries its own FAIL line, not only its exit code${how}`,
        !!entry && entry.includes(plantedFail),
        `entry=${JSON.stringify(entry)}`);
};
if (target && failedSuiteCheck) gradeFailedCandidate(failedSuiteCheck, '');
if (target && pooledRedCheck) {
    check('control: the pooled red-suite pass ran its producer in a pool worker',
        (pooledRedCheck.json?.pool?.parallel || []).includes(path.basename(targetSuite)),
        `pool=${JSON.stringify(pooledRedCheck.json?.pool)}`);
    gradeFailedCandidate(pooledRedCheck, ' (pooled)');
}

let pass = 0;
let fail = 0;
for (const [label, ok, why] of cases) {
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + label + (ok || !why ? '' : '  -> ' + why));
    ok ? pass++ : fail++;
}
// Anything else that set exitCode 2 — a mutant that would not restore, a
// sandbox that would not delete — is indeterminate too, and must not reach the
// reader as a bare green tally either.
if (process.exitCode === 2 && indeterminate.length === 0) {
    indeterminate.push('the sandbox or a mutant could not be restored; see the lines above');
}
console.log(`\n${tally(pass, fail, indeterminate.length)}`);
if (indeterminate.length) console.log(`indeterminate: ${indeterminate.join(' | ')}`);
// A red cleanup (process.exitCode set by removeMutant) must survive a green
// check run — exit(0) here would override it (Sol's round-12 blocker).
// Precedence 2 -> 1 -> 0: an infrastructure problem outranks assertion
// failures, because a run that could not maintain its own sandbox is
// indeterminate, not red (Sol round-19).
process.exit(process.exitCode === 2 ? 2 : (fail > 0 ? 1 : 0));
