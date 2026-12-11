#!/usr/bin/env node
/**
 * fleet-notify.js - tap you when a session becomes blocked.
 *
 * WHY THIS EXISTS ALONGSIDE THE BOARD: a pending panel is perishable.
 * `[measured]` 2026-08-21, three scans minutes apart found 2 blocked, then 0,
 * then 1, and two panels caught at 19:24 were answered inside fifteen minutes.
 * A board you have to remember to open misses exactly the window it exists for.
 * This inverts it - the fleet taps you.
 *
 * FIRES ONCE PER PANEL, NOT PER SCAN. The state key is sessionId + askedAt, so:
 *   - re-scanning the same open panel is silent
 *   - a NEW panel in the same session notifies again (askedAt changed)
 *   - a session that unblocks and later re-blocks notifies again
 * A notifier that repeats itself gets muted, and a muted notifier is worse than
 * none because it also stops you checking manually.
 *
 * A WORKER'S ASK TAPS YOU TOO. A headless worker or a runs/ job asks by writing
 * ask.json, and before 2026-09-24 only fleet-view.js showed it, on a page you had to
 * open. The asks come from fleet-view's own openAsks(), so the toast and the
 * page read the same files through the same code. An ask is keyed on its file
 * and stamped with its decision and input version (owner-asks.js), never its
 * mtime: once per ask, again only if the worker changes what it asks. Each toast
 * that returns is recorded as os-submitted, which owner-asks reads as delivery
 * UNKNOWN until the owner's own receipt or answer is recorded.
 *
 * THE QUOTA TRIPWIRE RIDES THE SAME PASS. quota-tripwire.js was written to run
 * under a Monitor, which only exists while a session is open, so at night it
 * rang for nobody. Each pass now runs it once (`--once`) and toasts two things:
 *   - a PREP HANDOVER, keyed on the tripwire's own `firedAt`, so a toast the OS
 *     refused is retried on the next pass like any other
 *   - a DIAGNOSTIC that needs a human (no ceiling, a stale calibration, a broken
 *     source), at most once per code per local week, Monday to Sunday. A daily
 *     toast for a condition nobody can cure that day teaches the reader to
 *     skip the toast. A different code in the same week does toast: it is a
 *     new problem. `insufficient-samples` and `span-too-short` clear on the
 *     next pass by themselves and never toast.
 * Silence from the tripwire stays silent. `AUTODEV_QUOTA_TRIPWIRE=off` skips it.
 *
 * A STOPPED BRAIN CLOCK RIDES IT TOO. The clock cannot report that it is not
 * running: a launch the pinned runtime refuses runs none of the clock's code, and
 * the hidden launcher reports 0 to Task Scheduler. On a machine with an active
 * runtime release, each pass reads what the launcher and the clock last wrote and
 * toasts a refusal, or no pass for 15 minutes, once per local day until it clears.
 *
 * Usage:
 *   node fleet-notify.js                # one pass
 *   node fleet-notify.js --watch 120    # every 120s until stopped
 *   node fleet-notify.js --dry          # print what WOULD fire, notify nothing
 *   node fleet-notify.js --test         # fire one sample toast and exit
 *
 * Always exits 0 in normal operation. Prints the population every pass, so a
 * quiet run is distinguishable from a broken one. The one silent exit is a
 * pass that finds another pass holding the lock (see LOCK below).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const claudePaths = require('./claude-paths.js');
const { execFile, execFileSync, spawnSync } = require('child_process');
const { scanFleet } = require(path.join(__dirname, 'fleet-status.js'));
const fleetView = require(path.join(__dirname, 'fleet-view.js'));
const owner = require(path.join(__dirname, 'owner-asks.js'));

// Overridable so the dedup test can exercise real state writes without touching
// the live file. The dedup is the load-bearing behaviour here, so it has to be
// testable against a real read/write cycle rather than mocked away.
const STATE = process.env.AUTODEV_FLEET_STATE
    || path.join(claudePaths.configDir(), 'fleet', '.notified.json');
const TOAST = path.join(__dirname, 'toast.ps1');
// Overridable for the same reason as STATE: the suite points it at a stub, and
// every older case turns it off so no fixture run reads the live window.
const TRIPWIRE = process.env.AUTODEV_QUOTA_TRIPWIRE || path.join(__dirname, 'quota-tripwire.js');
const QUOTA_STATE = process.env.AUTODEV_QUOTA_STATE
    || path.join(claudePaths.configDir(), 'quota-tripwire-state.json');
// Diagnostics the next pass clears without anyone acting: a first sample after
// a rollover or a sleep, or two samples too close together to rate.
const SELF_CLEARING = new Set(['insufficient-samples', 'span-too-short']);

// The operating layer's folders, resolved as runtime-release.js resolves them.
const AUTODEV = path.join(process.env.BRAIN_CLOCK_CLAUDE_DIR || path.join(os.homedir(), '.claude'), 'autodev');
const RUNTIME = process.env.AUTODEV_RUNTIME_DIR || path.join(AUTODEV, 'runtime');
const MARKER = path.join(path.dirname(STATE), '.notify-last-run.json');
// brain-clock.js's own health limit: three of its five-minute passes.
const CLOCK_LIMIT_MIN = 15;

// ONE PASS AT A TIME, AND NONE PAST THE NEXT SLOT. The scheduled task starts
// wscript, which launches node hidden and exits at once, so Task Scheduler's
// IgnoreNew never sees a running instance. `[measured 2026-12-11]` six passes
// were alive at once, started about 10 minutes apart, each holding 1.1 to
// 1.55 GB, about 9 GB of commit between them. So the pass guards itself:
//   - a lock file holding pid and start time. A live holder younger than
//     LOCK_STALE_MS means this pass exits 0 with no output. A dead holder, or
//     one older than that, is taken over: an old live pid is a reused pid or a
//     pass that outlived its deadline, and neither should block the notifier.
//   - a deadline checked between transcripts and before each later step. A
//     pass cut short sends nothing and prunes nothing, because its view of the
//     fleet is a subset.
// The task repeats every 10 minutes (PT10M). The deadline leaves room for the
// toasts (15 s each) before the next slot, and the stale limit sits above both.
const LOCK = process.env.AUTODEV_FLEET_NOTIFY_LOCK || path.join(AUTODEV, 'locks', 'fleet-notify.lock');
// 0 is accepted so a test can start a pass already at its deadline.
const DEADLINE_MS = (() => {
    const v = process.env.AUTODEV_FLEET_NOTIFY_DEADLINE_MS;
    return v !== undefined && v !== '' && Number(v) >= 0 ? Number(v) : 6 * 60000;
})();
const LOCK_STALE_MS = 15 * 60000;
// Above the tripwire's own 180 s source timeout, so a slow source is reported
// by the tripwire as source-failed rather than killed here. Killing the
// tripwire would orphan its quota-burn child, which has no timer of its own.
const TRIPWIRE_TIMEOUT_MS = 200000;

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const DRY = has('--dry');
const DAYS = Number(val('--days', 2));
// Beyond this many at once, send one summary instead of a stack of toasts.
const MAX_INDIVIDUAL = 3;

// Do not notify until a panel has been open this long.
//
// This number is measured, not chosen. Across 606 panels over 7 days: median
// open time is 2.2 minutes and 47% are answered inside 2 minutes, so notifying
// on sight would have fired 46 times a day with a worst hour of 24. That gets
// muted within a day, and a muted notifier is worse than none.
//
//   min-age   toasts/day   worst hour   hours with >6
//      2m        46.3          24            16
//      5m        28.1          18             7
//     10m        15.6           9             2
//     15m        11.0           6             0     <- the knee
//     30m         5.6           6             0
//
// 15m is the smallest threshold at which no hour is overwhelming, and it lines
// up with the measured p90 of 16.2 minutes: a panel open that long is in the
// tail, i.e. genuinely waiting rather than mid-conversation.
const MIN_AGE_MIN = Number(val('--min-age', 15));

function readJson(p) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function readState() {
    return readJson(STATE) || {};
}
function writeState(s) {
    try {
        fs.mkdirSync(path.dirname(STATE), { recursive: true });
        fs.writeFileSync(STATE, JSON.stringify(s, null, 1) + '\n');
    } catch { /* unwritable state just means we may notify twice */ }
}

// Swappable so the dedup test can count notifications without firing real
// toasts at a human who did not ask for four of them.
let notifier = null;
function setNotifier(fn) { notifier = fn; }

function toast(title, body) {
    if (notifier) { notifier(title, body); return; }
    if (DRY) { console.log(`  [dry] ${title} :: ${body}`); return; }
    // Windows-only today: toast.ps1 uses the WinRT notifier. Say so plainly
    // rather than letting the powershell spawn fail with a confusing message —
    // the macOS equivalent is `osascript -e 'display notification ...'` and
    // nobody has written it. fleet-publish.js is platform-neutral, so a Mac can
    // still contribute to the board without this. See docs/fleet-cross-machine.md
    if (process.platform !== 'win32') {
        console.error(`  notifications are Windows-only (this is ${process.platform}); `
            + 'nothing was sent. Publishing still works — see docs/fleet-cross-machine.md');
        return;
    }
    try {
        execFileSync('powershell', [
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', TOAST,
            '-Title', title, '-Body', body,
        ], { stdio: 'ignore', timeout: 15000 });
    } catch (e) {
        // A failed toast must not kill the watch loop - the next pass retries,
        // and the state is only written for panels that actually notified.
        console.error('  toast failed: ' + e.message);
        throw e;
    }
}

// Old enough to be worth a toast? An UNPARSEABLE askedAt counts as old enough:
// for a notifier, missing a real block is worse than one extra toast, so the
// unknown case falls to the safe side rather than the quiet one.
function oldEnough(askedAt) {
    const t = Date.parse(askedAt);
    if (!t) return true;
    return (Date.now() - t) / 60000 >= MIN_AGE_MIN;
}

/** A blocked Desktop panel as one toast item, keyed on the session. */
function panelItem(s) {
    const q0 = s.pending.questions[0];
    const q = (q0 && q0.question) || 'a question';
    const n = (q0 && q0.options || []).length;
    return {
        key: s.sessionId, stamp: s.pending.askedAt, due: oldEnough(s.pending.askedAt),
        title: s.title || 'A session is waiting', body: `${q}${n ? `  (${n} options)` : ''}`,
        short: s.title || '?', name: s.title || s.sessionId,
    };
}

/**
 * Every open worker ask as a toast item. No min-age: that threshold was measured
 * on Desktop panels, where a person already in the conversation answers half of
 * them inside 2 minutes. Nobody is in a headless worker's conversation, so there
 * is no quick answer to wait for. Nor has the rate ever burst: `[measured
 * 2026-09-24]` 150 headless records since 09-21 wrote 0 asks, and 32 runs wrote 11.
 */
function askItems() {
    const configArgs = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--config-dir') configArgs.push(argv[i], argv[++i] || '');
        else if (argv[i].startsWith('--config-dir=')) configArgs.push(argv[i]);
    }
    const settings = fleetView.settings(fleetView.parseArgs(configArgs));
    let found;
    try { found = fleetView.openAsks(settings); } catch (e) {
        return { items: [], sources: [`asks: COULD NOT READ (${e.message})`] };
    }
    const items = found.rows.map((r) => {
        // Stamped with the ask's decision and input version, never its mtime: a
        // worker rewriting the same question is the same ask (owner-asks.js).
        const id = owner.identityOfFile(r.askFile, fleetView.askDecision(r));
        let ask = null;
        try { ask = JSON.parse(fs.readFileSync(r.askFile, 'utf8')); } catch { /* the identity already covers an unparsed ask */ }
        const n = r.question.options.length;
        const name = r.configDir ? `${r.code} [${r.configDir}]` : r.code;
        return {
            key: 'ask:' + r.askFile, stamp: id ? id.key : 'unknown', due: true,
            title: `${name} is asking`, body: `${r.question.text}${n ? `  (${n} options)` : ''}`,
            short: name, name, owner: id ? { id, ask, source: r.source,
                ledger: owner.ledgerPath(r.configDir ? path.join(r.configDir, 'autodev') : settings.autodev) } : null,
        };
    });
    return { items, sources: found.sources.map((src) => src.population) };
}

const localDay = (d = new Date()) => [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    .map((n) => String(n).padStart(2, '0')).join('-');
// The local Monday of d's week. Built from local fields, so a DST change or a
// month boundary cannot move it.
const localWeek = (d = new Date()) =>
    localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)));

/**
 * Run the quota tripwire once and turn what it said into toast items.
 *
 * `--diag-repeat-minutes 0` hands the dedup to this file: the tripwire prints
 * its diagnostic on every pass, and the once-per-code-per-week stamp below
 * decides whether it reaches a human. Not run under --dry, because a tripwire run advances its
 * own state and would disarm on an alert that --dry then never shows.
 */
function quotaItems(deadline = Infinity) {
    if (/^(0|off)$/i.test(TRIPWIRE)) return { items: [], status: 'off' };
    if (DRY) return { items: [], status: 'not run under --dry' };
    // Not started at all when its full timeout no longer fits the deadline: a
    // shorter timeout would kill the tripwire mid-run and orphan quota-burn.
    if (deadline - Date.now() < TRIPWIRE_TIMEOUT_MS) return { items: [], status: 'skipped: deadline' };
    const r = spawnSync(process.execPath,
        [TRIPWIRE, '--once', '--diag-repeat-minutes', '0', '--state', QUOTA_STATE],
        { encoding: 'utf8', timeout: TRIPWIRE_TIMEOUT_MS, windowsHide: true });
    const lines = String(r.stdout || '').split('\n').map((l) => l.trimEnd());
    const alert = lines.find((l) => l.startsWith('QUOTA TRIPWIRE  PREP HANDOVER'));
    let diag = null;
    for (const l of lines) {
        const m = l.match(/^QUOTA TRIPWIRE DIAGNOSTIC {2}code=(\S+) .*?: (.*?)(?: {2}\| |$)/);
        if (m) { diag = { code: m[1], detail: m[2] }; break; }
    }
    if (!diag && (r.error || r.status !== 0)) {
        diag = { code: 'tripwire-run-failed', detail: r.error ? r.error.message
            : `exit ${r.status}: ${String(r.stderr || '').trim().slice(0, 160) || '(no stderr)'}` };
    }

    const items = [];
    // Keyed on the tripwire's own record of firing, not on the one line it
    // prints: that line appears once, so a refused toast would lose it.
    let firedAt = null;
    try { firedAt = JSON.parse(fs.readFileSync(QUOTA_STATE, 'utf8')).firedAt; } catch { /* no state yet */ }
    if (Number.isFinite(firedAt)) {
        items.push({
            key: 'quota:alert', stamp: String(firedAt), due: true, alone: true,
            title: 'Quota: prep handover',
            body: alert ? alert.slice('QUOTA TRIPWIRE  PREP HANDOVER  '.length, 240)
                : `the tripwire fired at ${new Date(firedAt).toISOString()}. Run quota-tripwire.js --status`,
            short: 'quota', name: 'quota tripwire alert',
        });
    }
    if (diag && !SELF_CLEARING.has(diag.code)) {
        items.push({
            key: 'quota:diag', stamp: `${diag.code} week of ${localWeek()}`, due: true, alone: true,
            title: 'Quota tripwire cannot project',
            body: `code=${diag.code}: ${diag.detail}`.slice(0, 240),
            short: 'quota', name: `quota tripwire diagnostic ${diag.code}`,
        });
    }
    const status = alert ? 'alert' : diag ? `diagnostic ${diag.code}` : 'silent';
    return { items, status };
}

/**
 * The Brain clock as at most one toast item, stamped with the local day. A
 * machine with no active release and no refusal has no clock to miss.
 *
 * A machine that slept missed its passes for a good reason. Two notifier passes
 * further apart than the limit mean it was off, so the clock's time counts from
 * the later of its last pass and the moment the notifier came back (awakeSince).
 * A refusal needs no such wait: the launcher ran and said no.
 */
function clockItems() {
    const now = Date.now();
    const last = readJson(MARKER) || {};
    const awake = now - Date.parse(last.at) <= CLOCK_LIMIT_MIN * 60000;
    const awakeSince = awake ? Date.parse(last.awakeSince) || now : now;
    const found = (status, problem) => ({
        status, awakeSince: new Date(awakeSince).toISOString(),
        items: problem ? [{
            key: 'clock', stamp: localDay(), due: true, alone: true,
            title: 'The Brain clock is not running', body: problem.slice(0, 240),
            short: 'clock', name: `Brain clock ${status}`,
        }] : [],
    });
    const refusal = (readJson(path.join(RUNTIME, 'launch-state.json')) || {}).lastRefusal;
    if (refusal) return found('refused', `Its launch is refused. ${refusal}`);
    if (!fs.existsSync(path.join(RUNTIME, 'current.json'))) return found('not installed');
    const passAt = Date.parse((readJson(path.join(AUTODEV, 'brain-clock', 'last.json')) || {}).at);
    const minutes = (t) => (now - t) / 60000;
    if (minutes(passAt) <= CLOCK_LIMIT_MIN) return found('ok');
    if (minutes(awakeSince) <= CLOCK_LIMIT_MIN) return found('waiting after a sleep');
    return found('stale', Number.isFinite(passAt) ? `It has made no pass for ${Math.round(minutes(passAt))} minutes.`
        : 'A release is active and no pass is on record.');
}

/**
 * A pass past its deadline stops here: no toast, no prune, no state write, so
 * a blocked session the scan never reached keeps its key and does not toast
 * again next pass. The marker still records that the pass ran and where it
 * stopped, and keeps awakeSince, so the clock check does not read a sleep.
 */
function cutShort(step, transcripts, ms) {
    console.log(`${new Date().toISOString()}  cut short at the ${DEADLINE_MS / 1000}s deadline during the ${step} `
        + `after ${transcripts} transcripts. Nothing sent, nothing pruned`);
    if (DRY) return 0;
    const last = readJson(MARKER) || {};
    try {
        fs.mkdirSync(path.dirname(MARKER), { recursive: true });
        fs.writeFileSync(MARKER, JSON.stringify({
            at: new Date().toISOString(), cutShort: step, transcripts, ms,
            awakeSince: last.awakeSince || new Date().toISOString(),
        }) + '\n');
    } catch { /* an unwritable marker must not stop the next pass */ }
    return 0;
}

/** One scan-and-notify pass. Returns how many notifications fired. */
function pass() {
    const start = Date.now();
    const deadline = start + DEADLINE_MS;
    // Milliseconds per step, in the marker every pass: a pass near its deadline
    // names the step that took the time without anyone re-running it.
    const ms = {};
    const timed = (step, fn) => { const t = Date.now(); try { return fn(); } finally { ms[step] = Date.now() - t; } };
    const fleet = timed('scan', () => scanFleet(DAYS, { deadline }));
    if (fleet.cutShort) return cutShort('fleet scan', fleet.population.transcripts, ms);
    const blocked = fleet.sessions.filter((s) => s.pending);
    const asks = timed('asks', () => askItems());
    if (Date.now() >= deadline) return cutShort('worker asks', fleet.population.transcripts, ms);
    // No check after it: the tripwire starts only when its whole timeout fits,
    // so it ends by the deadline, and a run it already made (which advances
    // its own state) is never thrown away.
    const quota = timed('quota', () => quotaItems(deadline));
    const clock = timed('clock', () => clockItems());
    ms.total = Date.now() - start;
    if (process.env.AUTODEV_FLEET_NOTIFY_TIMING) console.log(`  timing ms: ${JSON.stringify(ms)}`);
    const items = [...blocked.map(panelItem), ...asks.items, ...quota.items, ...clock.items];
    const state = readState();

    // Drop state for anything no longer waiting, so a later block re-notifies.
    // This week's diagnostic key stays until the week ends: a diagnostic that
    // clears and comes back within the week must not toast a second time. Nor
    // must a clock that stops twice in one day.
    const liveKeys = new Set(items.map((i) => i.key));
    const before = Object.keys(state).length;
    for (const k of Object.keys(state)) {
        if (liveKeys.has(k) || (k === 'clock' && state[k] === localDay()) || (k === 'quota:diag' && String(state[k]).endsWith(' week of ' + localWeek()))) continue;
        delete state[k];
    }
    const didPrune = Object.keys(state).length !== before;

    const due = items.filter((i) => state[i.key] !== i.stamp).filter((i) => i.due);
    // Every fresh worker ask is raised in the owner-asks ledger before any toast,
    // so a toast the OS refuses leaves it queued. An unchanged ask the owner was
    // already sent (a rerun's new ask.json, same decision and input) is recorded
    // as a re-raise and not toasted again. Never under --dry.
    const reraised = new Set();
    if (!DRY) {
        const summaries = new Map();
        for (const i of due.filter((x) => x.owner)) {
            try {
                const o = i.owner;
                if (!summaries.has(o.ledger)) summaries.set(o.ledger, owner.summarise(owner.readLedger(o.ledger).events));
                const prior = summaries.get(o.ledger).asks.find((a) => a.key === o.id.key);
                owner.raise(o.ledger, o.id, { ask: o.ask, source: o.source });
                if (prior && (prior.state === 'os-submitted' || prior.state === 'receipted')) reraised.add(i);
            } catch (e) { console.error(`  owner-asks ledger not written: ${e.code || e.message}`); }
        }
    }
    const fresh = due.filter((i) => !reraised.has(i));
    for (const i of reraised) { state[i.key] = i.stamp; console.log(`  re-raised, not re-sent: ${i.name} (${i.stamp})`); }
    const markSubmitted = (list, via) => {
        if (DRY) return;
        for (const i of list) {
            if (!i.owner) continue;
            try { owner.submitted(i.owner.ledger, i.owner.id.key, via, 0); } catch (e) { console.error(`  owner-asks ledger not written: ${e.code || e.message}`); }
        }
    };

    // Population every pass: a report that prints only a verdict cannot be told
    // apart from a probe that returned nothing.
    console.log(`${new Date().toISOString()}  ${fleet.population.transcripts} transcripts, `
        + `${blocked.length} blocked, ${asks.items.length} asking, ${fresh.length} new, quota ${quota.status}`);
    console.log(`  clock: ${clock.status}`);

    // A run marker, written EVERY pass whether or not anything fired.
    //
    // Without it this is unauditable when scheduled: Task Scheduler's result
    // code reports whether the LAUNCHER started, not whether the work ran, so a
    // wscript that spawns a node that dies instantly still reports 0. And on a
    // quiet fleet the notifier's only other output is silence — indistinguishable
    // from never having run. The marker is the artifact to check.
    try {
        fs.mkdirSync(path.dirname(STATE), { recursive: true });
        fs.writeFileSync(MARKER,
            JSON.stringify({
                at: new Date().toISOString(),
                transcripts: fleet.population.transcripts,
                blocked: blocked.length,
                asking: asks.items.length,
                fresh: fresh.length,
                dry: DRY,
                // A missing ledger reads the same as an empty one in the count,
                // so each source says here what it read or why it could not.
                askSources: asks.sources,
                quota: quota.status,
                clock: clock.status,
                awakeSince: clock.awakeSince,
                ms,
            }) + '\n');
    } catch { /* an unwritable marker must not stop a notification */ }

    // The prune must be PERSISTED even when nothing new fires, or a session that
    // unblocks stays marked seen forever and re-blocking is silent. Returning
    // early here without writing was a real bug, caught by the dedup test.
    if (!fresh.length) {
        if ((didPrune || reraised.size) && !DRY) writeState(state);
        return 0;
    }

    // A quota or clock toast always stands alone: "4 sessions are waiting on
    // you" must never be where a PREP HANDOVER ends up.
    const waiting = fresh.filter((i) => !i.alone);
    // os-submitted means the notifier returned. It is not a delivery: owner-asks reads UNKNOWN until a receipt.
    const via = notifier ? 'notifier-seam' : 'toast.ps1';
    let fired = 0;
    try {
        for (const i of fresh.filter((x) => x.alone)) {
            toast(i.title, i.body);
            fired++;
        }
        if (waiting.length > MAX_INDIVIDUAL) {
            const names = waiting.slice(0, 3).map((i) => i.short).join(', ');
            toast(`${waiting.length} sessions are waiting on you`,
                `${names} and ${waiting.length - 3} more. Open the fleet board.`);
            fired++;
            markSubmitted(waiting, via + ' (summary)');
        } else {
            for (const i of waiting) {
                toast(i.title, i.body);
                fired++;
                markSubmitted([i], via);
            }
        }
    } catch {
        return 0;   // notify failed: leave state untouched so the next pass retries
    }

    for (const i of fresh) state[i.key] = i.stamp;
    if (!DRY) writeState(state);
    for (const i of fresh) console.log(`  notified: ${i.name}`);
    return fired;
}

function main() {
    // A pass can now toast a quota diagnostic on an empty fixture, so a --help
    // probe that fell through to pass() would put a real toast on the screen.
    if (has('--help') || has('-h')) {
        console.log([
            'fleet-notify.js - toast when a session blocks, a worker asks, the quota tripwire fires, or the Brain clock stops',
            '',
            '  node fleet-notify.js                # one pass',
            '  node fleet-notify.js --watch 120    # every 120s until stopped',
            '  node fleet-notify.js --dry          # print what WOULD fire, notify nothing',
            '  node fleet-notify.js --test         # fire one sample toast and exit',
            '  node fleet-notify.js --min-age 15   # minutes a panel waits before it toasts',
            '  --config-dir <dir>                 # repeat to read worker asks from each account',
            '  AUTODEV_FLEET_CONFIG_DIRS          # JSON array of dirs, overridden by flags',
            '',
            'AUTODEV_QUOTA_TRIPWIRE=off skips the quota tripwire.',
        ].join('\n'));
        return;
    }
    if (has('--test')) {
        toast('Fleet — test', 'The notifier can reach you. No action needed.');
        console.log('sent one test toast (exit 0 means the API accepted it, not that it rendered)');
        return;
    }
    if (!fs.existsSync(TOAST)) {
        console.error('missing toast.ps1 beside this script — cannot notify');
        process.exit(0);
    }

    const watch = Number(val('--watch', 0));
    if (!watch) { guarded(); return; }

    console.log(`watching every ${watch}s — ctrl-c to stop`);
    guarded();
    setInterval(() => {
        try { guarded(); } catch (e) { console.error('pass failed: ' + e.message); }
    }, watch * 1000);
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * Take the single-instance lock. Returns { ok: true } when this process holds
 * it (or cannot write it at all, see below), or { ok: false, holder } when a
 * live pass younger than LOCK_STALE_MS holds it or won a takeover race.
 */
function acquireLock() {
    const me = { pid: process.pid, startedAt: new Date().toISOString() };
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            fs.mkdirSync(path.dirname(LOCK), { recursive: true });
            fs.writeFileSync(LOCK, JSON.stringify(me) + '\n', { flag: 'wx' });
            return { ok: true, me };
        } catch (e) {
            // A lock that cannot be written at all must not silence the
            // notifier: a missed block is worse than an overlapping pass.
            if (e.code !== 'EEXIST') return { ok: true, me: null, unguarded: e.code || e.message };
        }
        let raw, holder = null;
        // A read that fails is not a verdict on the holder: the file is gone
        // (try wx again) or busy mid-write (never delete what was not read).
        try { raw = fs.readFileSync(LOCK, 'utf8'); } catch { continue; }
        try { holder = JSON.parse(raw); } catch { /* unparseable reads as stale */ }
        const age = Date.now() - Date.parse(holder && holder.startedAt);
        if (holder && Number.isInteger(holder.pid) && holder.pid > 0 && Number.isFinite(age) && age < LOCK_STALE_MS && pidAlive(holder.pid)) {
            return { ok: false, holder };
        }
        // Dead or stale: remove it, but only if it is still the file judged
        // stale. A pass that took it over meanwhile keeps its lock.
        try { if (fs.readFileSync(LOCK, 'utf8') === raw) fs.unlinkSync(LOCK); } catch { /* gone already */ }
    }
    return { ok: false, holder: null };
}

function releaseLock(me) {
    if (!me) return;
    try {
        const h = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
        if (h.pid === me.pid && h.startedAt === me.startedAt) fs.unlinkSync(LOCK);
    } catch { /* already gone, or a successor's */ }
}

/** One pass under the lock. A live holder means exit 0 with no output, except under --dry. */
function guarded() {
    const lock = acquireLock();
    if (!lock.ok) {
        if (DRY) console.log(`another pass holds ${LOCK}${lock.holder ? ` (pid ${lock.holder.pid} since ${lock.holder.startedAt})` : ''}. Nothing scanned`);
        return 0;
    }
    if (lock.unguarded) console.error(`  lock not taken (${lock.unguarded}): this pass runs unguarded`);
    const release = () => releaseLock(lock.me);
    process.once('exit', release);
    try { return pass(); } finally { release(); process.removeListener('exit', release); }
}

if (require.main === module) main();
module.exports = { pass, setNotifier };
