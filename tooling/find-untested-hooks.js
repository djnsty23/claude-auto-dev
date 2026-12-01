#!/usr/bin/env node
// find-untested-hooks.js — a hook wired into hooks.json that no suite EXECUTES.
//
// This is a class find-orphan-checks.js structurally cannot see. That tool asks
// "is this assertion script referenced by a runner?" — it is about scripts that
// CONTAIN checks. This asks the opposite question: "is this production hook the
// SUBJECT of any check?" A hook can be wired, run on every turn, and have no
// test at all, and nothing in this repo noticed until a silence sweep tripped
// over it by accident.
//
// THE AUDIT CORRECTION (codex adversarial audit 2026-08-30, F5). Coverage used
// to be a regex over suite source: a `path.resolve(..., 'hook.js')` literal was
// enough. The audit's mutation replaced a hook's only suite with one that kept
// the literal and exited BEFORE require(HOOK) — the vacuous suite passed, and
// this checker still printed "driven by a suite". A path literal is a REFERENCE;
// only execution is evidence.
//
// So the verdict is execution-based now. Each suite that statically references
// a hook is run once under NODE_V8_COVERAGE, and a hook counts as covered only
// when some suite's run actually LOADED the hook file — in-process or in a
// spawned child, since the env var propagates to children. The static matcher
// survives as the SELECTOR of which suites to execute, never as the verdict:
// that scoping is also what makes this checker non-recursive, because the
// acceptance test that drives it keeps hook basenames out of its own source and
// therefore is never selected.
//
// Known limit, inherited from V8: coverage is written on normal exit, never on
// SIGTERM. A suite that KILLS the process driving a hook contributes no
// evidence, and its hook lands in `untested`. Today no hook suite does that
// (hooks are run-to-completion scripts, unlike watch-panels/fleet-board); if
// one ever does, the fix is an execution manifest, not a looser matcher.
//
// Usage: node tooling/find-untested-hooks.js [--json]

const fs = require('fs');
const os = require('os');
const path = require('path');
const __sb = require('./spawn-budget.js');
// Deliberately exit 2 and NOT 1 here, unlike the suites that require this same
// helper. In this script exit 1 asserts a PROVEN GAP -- a wired hook nothing
// executes -- and a missing helper proves nothing of the sort. Letting the
// TypeError escape would have exited 1 and published a gap that was never
// measured. Exit 2 says what is true: this run could not measure.
if (typeof __sb.runBudgeted !== 'function') {
    console.error('spawn-budget.js does not export runBudgeted() -- this checker cannot run its '
        + 'candidate suites, so it measured nothing. Indeterminate, not a proven gap.');
    process.exit(2);
}
const { runBudgeted, lastWords } = __sb;
const { fileURLToPath } = require('url');

const ROOT = path.resolve(__dirname, '..');
const TOOLING = path.join(ROOT, 'tooling');
// `[measured 2026-09-02]` --help fell through to the coverage run and past a 10s
// budget, so a probe for what this does got a sweep; check-entrypoints.js gates it.
if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('usage: node tooling/find-untested-hooks.js [--json] [--referenced-only]\n' +
        'Lists hooks wired in hooks.json that no suite executes, measured under coverage.');
    process.exit(0);
}
const asJson = process.argv.includes('--json');

// STATIC PRECHECK MODE. validate calls this with --referenced-only because the
// execution phase runs every candidate suite (~40s), and validate itself runs
// inside suites that run inside sweeps - the full phase there blew runSuite
// timeouts, killed test-validate mid-fixture, and orphaned files in hooks/.
// In this mode the verdict is only "every wired hook is REFERENCED by a suite";
// execution evidence is gated by tooling/test-hook-execution-evidence.js, which
// npm test runs as a permanent suite. The audit blessed exactly this split:
// source inspection may remain as a fast precheck called "referenced", never
// "driven", and never as the execution gate. A child re-entry gets the same
// treatment for the same reason.
const referencedOnly = process.argv.includes('--referenced-only')
    || !!process.env.AUTODEV_HOOKCHECK_CHILD;

// --- every hook wired in every plugin's hooks.json ---
const wired = [];
for (const plugin of fs.readdirSync(path.join(ROOT, 'plugins'))) {
    const cfg = path.join(ROOT, 'plugins', plugin, 'hooks', 'hooks.json');
    if (!fs.existsSync(cfg)) continue;
    let json;
    try { json = JSON.parse(fs.readFileSync(cfg, 'utf8')); } catch { continue; }
    for (const [event, matchers] of Object.entries(json.hooks || {})) {
        for (const m of matchers || []) {
            for (const h of m.hooks || []) {
                // Exec form keeps the script path in `args`, shell form keeps it
                // in `command`. Join both so the .js matcher below sees either.
                const cmd = [h.command || '', ...(h.args || [])].join(' ');
                const hit = cmd.match(/([\w-]+\.js)/);
                if (!hit) continue;
                const file = path.join(ROOT, 'plugins', plugin, 'hooks', hit[1]);
                if (fs.existsSync(file)) wired.push({ plugin, event, name: hit[1], file });
            }
        }
    }
    // A hooks module (function hooks, early access) is wired by `modules`, not
    // by an event, and runs on every session where the host has the feature
    // on. It is production code exactly as a shell hook is, so it takes a row
    // here and needs a suite that LOADS it: an `import()` from a suite shows up
    // in V8 coverage under the module's file URL, which is what the evidence
    // phase below matches on.
    for (const m of Array.isArray(json.modules) ? json.modules : []) {
        if (typeof m !== 'string') continue;
        const file = path.join(ROOT, 'plugins', plugin, 'hooks', m);
        if (fs.existsSync(file)) wired.push({ plugin, event: 'modules', name: path.basename(m), file });
    }
}

// --- strip comments, so a stale header cannot select a suite for execution ---
function code(src) {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter((l) => !/^\s*\/\//.test(l))
        .join('\n');
}

const suites = fs.readdirSync(TOOLING)
    .filter((f) => /^test-.*\.js$/.test(f))
    .map((f) => ({ name: f, code: code(fs.readFileSync(path.join(TOOLING, f), 'utf8')) }));

// A suite is a CANDIDATE when it resolves or runs the hook — a path.join/resolve
// segment, or the filename handed to a run/spawn helper. A bare quoted mention
// is not enough (a test ABOUT this detector quotes hook names; counting it
// would let the detector's own test silence it).
const refRe = (name) => {
    const n = name.replace(/\./g, '\\.');
    return new RegExp(
        `(?:path\\.(?:join|resolve)\\([^)]*|\\w*(?:un|pawn)\\w*\\(\\s*(?:[^)]*,\\s*)?\\[?\\s*)['"\`]${n}['"\`]`
    );
};
const referenced = new Map();   // suite name -> Set of hook names it references
for (const h of wired) {
    const re = refRe(h.name);
    for (const s of suites) {
        if (!re.test(s.code)) continue;
        if (!referenced.has(s.name)) referenced.set(s.name, new Set());
        referenced.get(s.name).add(h.name);
    }
}

// POPULATION FLOOR. Zero wired hooks means hooks.json was not found or not
// parsed — not that every hook is tested. This is a hard gate in validate, so
// that distinction is the difference between a green run and a green LIE.
if (!wired.length) {
    const msg = 'REFUSING: found 0 wired hooks. hooks.json is missing, unparseable, or moved — '
        + 'this cannot report coverage for a population it never found.';
    if (asJson) console.log(JSON.stringify({ error: msg, wired: 0 }, null, 2));
    else console.error('\n' + msg + '\n');
    process.exit(1);
}

// --- execution evidence -----------------------------------------------------
// Each candidate suite runs once with V8 coverage on. The env flag stops a
// pathological candidate that spawned this checker from re-entering the
// execution phase; no current candidate does, and the flag keeps it that way.
// Folding follows the platform (Sol's round-5 blocker): unconditional
// lowercasing let case-distinct hooks share coverage on Linux, where Hook.js
// and hook.js are different files. Windows folds because its filesystem does.
const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
const hookByPath = new Map(wired.map((h) => [fold(h.file), h]));
const executedBy = new Map();   // hook name -> Set of suite names whose RUN loaded it
const failedSuites = [];

// WHY a producer failed, not only that it did. `[measured 2026-09-24]` a merge
// gate went INDETERMINATE on `test-stop-ledger-race.js exited 1` and nothing
// more: the suite's own FAIL line was in the result this loop held, and it was
// dropped. The same suite then passed ten standalone runs, so the one red that
// mattered could not be read after the fact. Suites print their assertions as
// they go, so a FAIL line is the reason. A child that printed none (a crash, a
// refusal) is described by its last words instead.
const FAIL_LINE = /^\s*(FAIL\b|not ok\b|\[FAIL\])/;
const whyFailed = (r) => {
    const fails = String((r && r.stdout) || '').split('\n')
        .filter((l) => FAIL_LINE.test(l)).slice(0, 3)
        .map((l) => { const t = l.trim(); return t.length > 160 ? t.slice(0, 157) + '...' : t; });
    return fails.length
        ? 'its FAIL line(s): ' + JSON.stringify(fails.join(' | '))
        : (typeof lastWords === 'function' ? lastWords(r, 300) : 'it printed no FAIL line');
};

// WHICH CANDIDATES MAY OVERLAP is the decision tooling/suite-isolation.json
// already records for test-all, read through test-all-pool.js so there is one
// writer of that rule. A candidate runs in parallel only when its entry says
// "parallel" AND its bytes still hash to the reviewed value. Every other
// candidate runs ALONE, one at a time, on this thread, exactly as before: a
// suite that touches the real profile, the shared .git, a lock or the repo
// never overlaps anything. A mutated suite (the acceptance test's vacuous and
// red fixtures) no longer matches its hash, so it always runs alone.
//
// `[measured 2026-10-07]` 11 of the 41 candidates are reviewed parallel and
// take ~31s of a ~148s serial pass on an idle machine.
//
// A parallel candidate runs in a worker thread that calls the same
// runBudgeted(), so its timeout, its contention-scaled retry and its result
// fields are the serial path's. The worker sends back only plain fields, and
// a worker that dies before reporting is a failed producer (exit 2), never a
// silent pass.
//
// AUTODEV_HOOKCHECK_POOL sets how many run at once, at most 8, and 0 or 1
// means every candidate runs serially. Unset, the width is half the machine's
// available parallelism, never below 4 and never above 8: a 2 to 4 core runner
// keeps the old fixed 4, and only a machine with 16 or more cores runs 8.
// An unreadable manifest or a broken test-all-pool.js also means serial, and
// the reason is reported in the JSON `pool.note`: the verdict is the same
// either way, only slower.
const POOL_ENV = 'AUTODEV_HOOKCHECK_POOL';
const POOL_FLOOR = 4;
const POOL_MAX = 8;
const poolDefault = () => {
    const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    return Math.min(POOL_MAX, Math.max(POOL_FLOOR, Math.floor(cores / 2)));
};
const poolPlan = (candidates) => {
    const raw = process.env[POOL_ENV];
    let size = poolDefault();
    let note = null;
    if (raw !== undefined && raw !== '') {
        if (/^\d+$/.test(String(raw).trim())) size = Math.min(POOL_MAX, Number(String(raw).trim()));
        else { size = 1; note = `${POOL_ENV}=${JSON.stringify(raw)} is not a whole number; every candidate runs serial`; }
    }
    if (size <= 1) return { size: 1, parallel: [], note };
    try {
        const pool = require('./test-all-pool.js');
        if (typeof pool.loadManifest !== 'function' || typeof pool.classify !== 'function') {
            throw new Error('it does not export loadManifest() and classify()');
        }
        const manifest = pool.loadManifest(path.join(TOOLING, pool.MANIFEST_FILE || 'suite-isolation.json'));
        if (manifest.error) return { size: 1, parallel: [], note: manifest.error };
        const classified = pool.classify(candidates.map((s) => ({ label: s.replace(/\.js$/, '') })), manifest.suites, TOOLING);
        const parallel = classified.filter((c) => c.mode === 'parallel').map((c) => c.item.label + '.js');
        // A suite reviewed as parallel whose bytes changed since the pin runs
        // serial without a word, and the checker slows until it misses its
        // budget. Seven had drifted that way by 2026-12-01. Name them.
        const stale = classified.filter((c) => c.why === 'changed').map((c) => c.item.label + '.js');
        return { size, parallel, stale, note };
    } catch (e) {
        return { size: 1, parallel: [], note: `test-all-pool.js is unusable (${e.message}); every candidate runs serial` };
    }
};

const WORKER_SRC = [
    "const { parentPort, workerData: w } = require('worker_threads');",
    'let r;',
    'try { r = require(w.helper).runBudgeted(w.command, w.args, w.opts); }',
    "catch (e) { r = { status: null, signal: null, pid: 0, stdout: '', stderr: '', error: e }; }",
    'parentPort.postMessage({ status: r.status, signal: r.signal, pid: r.pid, stdout: r.stdout, stderr: r.stderr,',
    '    error: r.error ? { code: r.error.code, message: r.error.message } : null,',
    '    budgetMs: r.budgetMs, attempts: r.attempts, factor: r.factor });',
].join('\n');
const runInWorker = (command, args, opts) => new Promise((resolve) => {
    const { Worker } = require('worker_threads');
    const lost = (why) => ({ status: null, signal: null, pid: 0, stdout: '', stderr: '',
        error: Object.assign(new Error(why), { code: 'EWORKER' }) });
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    let w;
    try {
        w = new Worker(WORKER_SRC, { eval: true,
            workerData: { helper: path.join(__dirname, 'spawn-budget.js'), command, args, opts } });
    } catch (e) { done(lost('worker did not start: ' + e.message)); return; }
    w.once('message', (m) => done(Object.assign(m, {
        error: m.error ? Object.assign(new Error(m.error.message), { code: m.error.code }) : undefined,
    })));
    w.once('error', (e) => done(lost('worker failed: ' + (e && e.message))));
    w.once('exit', (code) => done(lost('worker exited ' + code + ' before reporting')));
});

const suiteOpts = (covDir) => ({
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    // Hosted Windows runners can take a little over two minutes
    // when the same commit has push and pull_request jobs running.
    // A timeout is infrastructure, so leave enough headroom to
    // distinguish a slow evidence producer from a failed one.
    // Under concurrent load this fixed budget is what turned a
    // healthy run indeterminate, so a blown one is retried once at
    // a contention-scaled budget; the cap keeps it below the 900s
    // ceiling the acceptance suite gives this whole checker.
    timeout: 180000,
    maxTimeout: 600000,
    env: { ...process.env, NODE_V8_COVERAGE: covDir, AUTODEV_HOOKCHECK_CHILD: '1' },
});

// One candidate's result, folded into the evidence. Results are folded in
// candidate order after every run has finished, so failedSuites reads the same
// whichever way the runs were scheduled.
const fold1 = (suiteName, r, covDir) => {
    if (r.error || r.status !== 0) {
        // Sol's round-3 contract, and it corrected this block's first
        // wording ("its coverage still counts, its verdict does not").
        // A failed evidence producer makes its evidence untrustworthy:
        // the run's coverage is DISCARDED, and the overall result is
        // INDETERMINATE (exit 2) - distinct from exit 1, which asserts
        // a proven gap. Its canary proves the discard is real: the
        // forced-red suite still emits coverage, so a checker that
        // "discarded" nothing would show the hook covered.
        failedSuites.push(suiteName + ' exited '
            + (r.error ? String(r.error.code || r.error.message) : r.status)
            + ' - coverage from this run is DISCARDED, result is indeterminate'
            + ' · ' + whyFailed(r));
        return;
    }
    let dumps = [];
    try { dumps = fs.readdirSync(covDir).filter((f) => f.endsWith('.json')); } catch { /* none */ }
    for (const d of dumps) {
        let cov;
        try { cov = JSON.parse(fs.readFileSync(path.join(covDir, d), 'utf8')); } catch { continue; }
        for (const script of cov.result || []) {
            if (!script.url || !script.url.startsWith('file://')) continue;
            let p;
            try { p = fold(path.resolve(fileURLToPath(script.url))); } catch { continue; }
            const hook = hookByPath.get(p);
            if (!hook) continue;
            // Keyed by FULL FILE PATH, not basename (Sol's round-4
            // warning): two plugins wiring the same hook filename would
            // otherwise cross-populate - one file's coverage marking
            // both rows executed.
            if (!executedBy.has(hook.file)) executedBy.set(hook.file, new Set());
            executedBy.get(hook.file).add(suiteName);
        }
    }
};

const execute = async () => {
    const candidates = [...referenced.keys()];
    const plan = poolPlan(candidates);
    const overlap = new Set(plan.parallel);
    const covDirs = new Map();
    const got = new Map();
    try {
        for (const s of candidates) covDirs.set(s, fs.mkdtempSync(path.join(os.tmpdir(), 'hookcov-')));
        for (const s of candidates.filter((c) => !overlap.has(c))) {
            got.set(s, runBudgeted(process.execPath, [path.join(TOOLING, s)], suiteOpts(covDirs.get(s))));
        }
        const queue = candidates.filter((c) => overlap.has(c));
        const lane = async () => {
            while (queue.length) {
                const s = queue.shift();
                got.set(s, await runInWorker(process.execPath, [path.join(TOOLING, s)], suiteOpts(covDirs.get(s))));
            }
        };
        await Promise.all(Array.from({ length: Math.min(plan.size, queue.length) }, lane));
        for (const s of candidates) fold1(s, got.get(s), covDirs.get(s));
    } finally {
        for (const d of covDirs.values()) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    return plan;
};

// Everything after the evidence phase: the rows, the report and the exit code.
function finish(plan) {
    const rows = wired.map((h) => ({
        ...h,
        // `covering` is EXECUTION evidence. `referencedBy` is the static candidate
        // list, reported so a reader can see the two disagree — a referenced-but-
        // never-executed hook is precisely the audit's vacuous-suite case.
        covering: [...(executedBy.get(h.file) || [])].sort(),
        referencedBy: [...referenced.entries()]
            .filter(([, hooks]) => hooks.has(h.name)).map(([s]) => s).sort(),
    }));

    // In referenced-only mode the verdict basis is the static reference, and the
    // output must say so - "referenced" is a weaker claim than "executed", and
    // conflating them is the original F5 defect.
    const untested = rows.filter((r) =>
        (referencedOnly ? r.referencedBy : r.covering).length === 0);
    const indeterminate = !referencedOnly && failedSuites.length > 0;

    if (asJson) {
        console.log(JSON.stringify({
            mode: referencedOnly ? 'referenced-only' : 'execution',
            wired: rows.length,
            suitesExecuted: referencedOnly ? 0 : referenced.size,
        pool: plan,
            failedSuites,
            wiredRows: rows,
            untested,
        }, null, 2));
        process.exit(indeterminate ? 2 : (untested.length ? 1 : 0));
    }

    if (referencedOnly) {
        console.log(`\n${rows.length} wired hook(s) · STATIC PRECHECK ONLY · `
            + `${rows.length - untested.length} referenced by a suite · ${untested.length} referenced by nothing`);
        console.log('(execution evidence is NOT established in this mode - '
            + 'test-hook-execution-evidence.js gates that)\n');
    } else {
        console.log(`\n${rows.length} wired hook(s) · ${referenced.size} candidate suite(s) executed under coverage · `
            + `${rows.length - untested.length} EXECUTED by a suite · ${untested.length} with no execution evidence\n`);
        if (plan.parallel.length) console.log(`(${plan.parallel.length} reviewed-parallel candidate(s) ran up to ${plan.size} at a time)\n`);
        if (plan.note) console.log(`(pool: ${plan.note})\n`);
        if (plan.stale && plan.stale.length) {
            console.log(`(pool: ${plan.stale.length} reviewed-parallel suite(s) changed since their pin and ran serial: `
                + `${plan.stale.join(', ')}. Re-review each and re-pin it in suite-isolation.json)\n`);
        }
    }
    for (const w of failedSuites) console.log('  [FAIL] ' + w);

    if (indeterminate) {
        console.log('\nOne or more evidence producers FAILED. Their coverage is discarded and');
        console.log('this result is INDETERMINATE - fix the failing suite(s) and re-run.');
        console.log('An indeterminate check must never read as a pass or as a proven gap.\n');
        process.exit(2);
    }

    if (!untested.length) {
        console.log(referencedOnly
            ? 'Every wired hook is referenced by at least one suite.\n'
            : 'Every wired hook was actually loaded by at least one suite run.\n');
        process.exit(0);
    }

    console.log('Wired into production, executed by nothing:\n');
    for (const r of untested) {
        const lines = fs.readFileSync(r.file, 'utf8').split('\n').length;
        const ref = r.referencedBy.length
            ? `referenced by ${r.referencedBy.join(', ')} without ever loading it — a path literal is not a test`
            : 'referenced by nothing';
        console.log(`  ✗ ${r.plugin}/hooks/${r.name}  (${lines} lines, ${r.event}) — ${ref}`);
    }
    console.log('\nThese run on real sessions. A hook with no execution evidence is not a gap in');
    console.log('coverage — it is production code nobody has ever asserted anything about.\n');
    process.exit(1);
}

// An exception in the execution phase is a run that could not measure:
// exit 2, never the 1 that asserts a proven gap.
if (referencedOnly) finish(null);
else {
    execute().then(finish, (e) => {
        console.error('the execution phase failed: ' + ((e && (e.stack || e.message)) || e));
        process.exit(2);
    });
}
