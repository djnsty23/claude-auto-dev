#!/usr/bin/env node
'use strict';
/**
 * where-to-run.js - the one place a heavy start asks where it may run: this PC,
 * the second machine (the Mac), or nowhere yet.
 *
 * WHY. [measured 2027-01-01] a person started a game while the fleet's tests
 * filled the machine, and his mouse stopped moving smoothly. Every thread had to
 * be told by hand to stop, and the second machine stood partly idle meanwhile.
 *
 * THE SWITCH is `PC-QUIET.md` in the fleet state directory. A person or a
 * coordinator may write it by hand. pc-balance/play-watch.exe writes it while a
 * game is played and removes only its own copy. capacity.js reads the same
 * switch through quiet(), so a full gate waits by itself without asking here.
 * A switch play-watch wrote counts for STALE_MS after that program's last sign
 * of life: a watcher that died must not hold the fleet for good. A switch set
 * by hand never expires.
 *
 * THE ANSWER, for a kind of work and a repository:
 *   switch off  the PC, except that Safari tests and a full test that would wait
 *               for a PC lane go to the Mac when it is free and takes them
 *   switch on   tests and builds go to the Mac when it takes them, and wait when
 *               it does not or cannot be reached. Work that needs this PC
 *               (graphics card, Windows audio programs, Windows games) waits
 * "Cannot be reached" is never an answer of "PC": that would bring back the load
 * the switch exists to keep away.
 *
 * USAGE. `week record` keeps the plan readings a session hands it, `week report`
 * says in one line when the week will run out early and why, and prints nothing
 * otherwise. `order` sorts waiting work: products first always, and by weight
 * when the week runs out early. It reorders. It never drops, holds or stops a
 * job, whatever the usage.
 *
 *   node where-to-run.js ask --kind KIND [--repo NAME] [--json]   exit 0 PC, 10 Mac, 11 wait
 *   node where-to-run.js status [--json]
 *   node where-to-run.js week record --usage FILE
 *   node where-to-run.js week report [--json]
 *   node where-to-run.js order --jobs FILE
 *   KIND: full-test short-test build browser safari render gpu audio windows-game
 *
 * SETTINGS: `pc-balance.json` in the state directory (AUTODEV_STATE_DIR, default
 * <home>/.claude/autodev/state). `play` belongs to play-watch. Here:
 *   "mac": { "maxWaiting": 3,
 *            "repos": { "<name>": { "kinds": ["full-test"], "slug": "owner/name", "label": "runner-label", "how": "one line" } } },
 *   "weights": { "<project>": 10 }
 * TEST SEAM: AUTODEV_MAC_PROBE_FILE, a JSON answer in place of the GitHub probe.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const KINDS = ['full-test', 'short-test', 'build', 'browser', 'safari', 'render', 'gpu', 'audio', 'windows-game'];
const PC_ONLY = { render: 'it needs the graphics card in this PC', gpu: 'it needs the graphics card in this PC', audio: 'it needs the Windows audio programs', 'windows-game': 'it is a Windows game' };
const EXIT = { pc: 0, mac: 10, wait: 11 };
const MARK = '<!-- set by play-watch -->';
const STALE_MS = 15 * 60000;
const PROBE_KEEP_MS = 60000;
const HOUR = 3600000;
const WEEK = 168 * HOUR;
const EARLY_MS = 6 * HOUR;

function stateDir(env = process.env) { return env.AUTODEV_STATE_DIR ? path.resolve(env.AUTODEV_STATE_DIR) : path.join(os.homedir(), '.claude', 'autodev', 'state'); }

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return e.code === 'ENOENT' ? null : { unreadable: e.message }; }
}

/** The switch: { on, by: 'hand'|'play'|null, why }. A switch that exists and cannot be read is on. */
function quiet(dir = stateDir(), now = Date.now()) {
    let text;
    try { text = fs.readFileSync(path.join(dir, 'PC-QUIET.md'), 'utf8'); }
    catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { on: false, by: null, why: 'no quiet switch' };
        return { on: true, by: 'hand', why: `the quiet switch is there and cannot be read (${e.code})` };
    }
    const s = text.includes(MARK) ? readJson(path.join(dir, 'pc-play.json')) : null;
    // The watcher reports `hand` for its own file once somebody edited it.
    if (!s || s.switch !== 'play') return { on: true, by: 'hand', why: 'the quiet switch was set by hand, and stays until it is removed by hand' };
    const age = now - Date.parse(s.at);
    if (!(age <= STALE_MS)) return { on: false, by: 'play', why: `the quiet switch is left over: its watcher last answered ${Number.isFinite(age) ? `${Math.round(age / 60000)} min ago` : 'at an unknown time'}` };
    return { on: true, by: 'play', why: s.playing ? `a game is running (${s.game})` : 'a game just ended' };
}

/**
 * For a script that is a heavy start itself: '' when it may run here, else the
 * line to print before it leaves with exit 2 (not run, so neither pass nor fail).
 * AUTODEV_CAPACITY=off runs anyway, as it does for the gate queue.
 */
function heldBack(what, env = process.env, now = Date.now()) {
    if (String(env.AUTODEV_CAPACITY || '').trim().toLowerCase() === 'off') return '';
    const q = quiet(stateDir(env), now);
    return q.on ? `NOT RUN: ${what} is heavy and ${q.why}. where-to-run.js ask says whether the Mac takes it, otherwise wait.` : '';
}

/** Runners of `slug` with `label`: { reachable, free, why }. GitHub sees the machine, so no login to it is needed. */
function probeMac({ slug, label }, env = process.env) {
    if (env.AUTODEV_MAC_PROBE_FILE) return readJson(env.AUTODEV_MAC_PROBE_FILE) || { reachable: false, why: 'no probe answer' };
    const gh = (p, jq) => {
        const r = spawnSync('gh', ['api', p, '--jq', jq], { encoding: 'utf8', timeout: 20000, windowsHide: true });
        if (r.error || r.status !== 0) throw new Error(r.error ? r.error.code || r.error.message : `gh exit ${r.status}`);
        return JSON.parse(r.stdout);
    };
    try {
        const mine = gh(`repos/${slug}/actions/runners?per_page=100`, '[.runners[]|{status,busy,labels:[.labels[].name]}]').filter((r) => r.labels.includes(label));
        const up = mine.filter((r) => r.status === 'online');
        if (!up.length) return { reachable: false, why: mine.length ? 'its runner is offline' : `no runner carries the label ${label}` };
        const waiting = gh(`repos/${slug}/actions/runs?status=queued&per_page=1`, '.total_count');
        return { reachable: true, free: up.filter((r) => !r.busy).length, waiting };
    } catch (e) { return { reachable: false, why: `the question to GitHub failed: ${e.message}` }; }
}

/** probeMac with its last answer kept for a minute, so many askers cost one question. */
function mac(target, dir = stateDir(), { now = Date.now(), probe = probeMac } = {}) {
    const file = path.join(dir, 'mac-probe.json');
    const key = `${target.slug}|${target.label}`;
    const kept = readJson(file) || {};
    const hit = kept[key];
    if (hit && now - hit.at >= 0 && now - hit.at < PROBE_KEEP_MS) return hit;
    const answer = { ...probe(target), at: now };
    try {
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...(kept.unreadable ? {} : kept), [key]: answer }));
        fs.renameSync(tmp, file);
    } catch { /* asked again next time */ }
    return answer;
}

/**
 * The rule. `switchState` is quiet()'s answer, `target` the settings' entry for
 * the repository, `macState` a function that asks the Mac and runs only when its
 * answer matters, `pcLaneFree` whether a full test could start here now.
 */
function decide({ kind, switchState, target = null, macState = () => ({ reachable: false, why: 'not asked' }), pcLaneFree = true, maxWaiting = 3 }) {
    if (!KINDS.includes(kind)) throw new Error(`unknown kind ${JSON.stringify(kind)}, one of ${KINDS.join(', ')}`);
    const takes = Boolean(target && Array.isArray(target.kinds) && target.kinds.includes(kind));
    const how = target && target.how ? ` ${target.how}` : '';
    if (!switchState.on) {
        if (PC_ONLY[kind] || !takes || (kind !== 'safari' && !(kind === 'full-test' && !pcLaneFree))) return { where: 'pc', why: switchState.why };
        const m = macState();
        if (m.reachable && m.free > 0) return { where: 'mac', why: `${kind === 'safari' ? 'Safari tests run best there' : 'every lane on the PC is taken'} and the Mac is free.${how}` };
        return { where: 'pc', why: m.reachable ? 'the Mac is busy' : `the Mac does not answer (${m.why})` };
    }
    if (PC_ONLY[kind]) return { where: 'wait', why: `${switchState.why}, and ${PC_ONLY[kind]}` };
    if (!takes) return { where: 'wait', why: `${switchState.why}, and the Mac is not set up for ${kind} of this repository` };
    const m = macState();
    if (!m.reachable) return { where: 'wait', why: `${switchState.why}, and the Mac does not answer (${m.why})` };
    if (!m.free && m.waiting >= maxWaiting) return { where: 'wait', why: `${switchState.why}, and ${m.waiting} jobs already wait for the Mac` };
    return { where: 'mac', why: `${switchState.why}.${how}${m.free ? '' : ' It is busy, so the job takes its turn there.'}` };
}

/** Whether a full-gate lane is open. Unknown counts as open: the queue itself decides then. */
function laneFree() {
    try {
        const q = require(path.join(__dirname, 'full-gate-queue.js'));
        return q.readLaneLocks(q.defaultLockPath()).some((l) => !l.unreadable && (!l.lock || l.alive === false));
    } catch { return true; }
}

// ---- the week ----

/** The weekly line of a get_usage answer: { at, pct, resetsAt }, or null when it holds none. */
function reading(usage, now = Date.now()) {
    const w = usage && usage.plan && Array.isArray(usage.plan.windows) ? usage.plan.windows.find((x) => /^Weekly\b.*all models/i.test(x.label || '')) : null;
    if (!w || !Number.isFinite(w.percentUsed) || !Number.isFinite(Date.parse(w.resetsAt))) return null;
    return { at: now, pct: w.percentUsed, resetsAt: Date.parse(w.resetsAt) };
}

/**
 * When the week runs out at the present speed. The speed is that of the last 24
 * hours of this week's readings, or of the whole week so far when they span
 * under 2 hours. { known, early, runsOutAt, pct, perDay, resetsAt }.
 */
function forecast(readings, now = Date.now()) {
    const sane = readings.filter((r) => r && Number.isFinite(r.at) && Number.isFinite(r.pct) && r.at <= now && r.resetsAt > now && r.resetsAt - WEEK <= r.at);
    if (!sane.length) return { known: false, early: false };
    // The reset moves by seconds between answers, so one week is "within an hour".
    const last = sane.reduce((a, b) => (b.at >= a.at ? b : a));
    const week = sane.filter((r) => Math.abs(r.resetsAt - last.resetsAt) < HOUR && last.at - r.at <= 24 * HOUR).sort((a, b) => a.at - b.at);
    const from = last.at - week[0].at >= 2 * HOUR ? week[0] : { at: last.resetsAt - WEEK, pct: 0 };
    const perMs = Math.max(0, last.pct - from.pct) / Math.max(1, last.at - from.at);
    const runsOutAt = last.pct >= 100 ? last.at : perMs > 0 ? last.at + (100 - last.pct) / perMs : Infinity;
    return { known: true, early: runsOutAt < last.resetsAt - EARLY_MS, runsOutAt, pct: last.pct, perDay: perMs * 24 * HOUR, resetsAt: last.resetsAt, readAt: last.at };
}

/** One line for the daily report, or '' when the week lasts. `burn` is quota-burn's JSON, for the reason. */
function reportLine(f, burn = null, now = Date.now()) {
    if (!f.known) return 'Weekly usage: no reading of this week, so no forecast.';
    if (!f.early) return '';
    const day = (t) => new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    let why = `it grows ${Math.round(f.perDay)} points a day, and 14 would last the week`;
    const days = burn && burn.days ? Object.entries(burn.days).filter(([d, v]) => v && v.cost > 0 && Date.parse(d) >= now - 3 * 24 * HOUR) : [];
    if (days.length && burn.priorAvg > 0) {
        const [d, v] = days.reduce((a, b) => (b[1].cost > a[1].cost ? b : a));
        const times = v.cost / burn.priorAvg;
        if (times >= 1.5) why += `. ${d} alone used ${times.toFixed(1)} times an average day`;
    }
    const out = f.pct >= 100 ? 'The week is used up' : `The week runs out early, about ${day(f.runsOutAt)}`;
    return `${out}: ${Math.round(f.pct)}% is used and it resets ${day(f.resetsAt)}. Why: ${why}. No thread is stopped for this, products go first.`;
}

/**
 * Waiting jobs in the order to start them: { id, project, class?, arrived? }.
 * Products before the fleet's own tooling (class harness). While the week runs
 * out early, the heavier project first. Then first come. Every job comes back.
 */
function order(jobs, { early = false, weights = {} } = {}) {
    const cls = (j) => (j.class === 'harness' ? 1 : 0);
    const weight = (j) => (Number.isFinite(weights[j.project]) ? weights[j.project] : 0);
    const came = (j) => { const t = typeof j.arrived === 'number' ? j.arrived : Date.parse(j.arrived); return Number.isFinite(t) ? t : Infinity; };
    return jobs.map((j, i) => [j, i]).sort(([a, i], [b, k]) => cls(a) - cls(b) || (early ? weight(b) - weight(a) : 0)
        || (came(a) === came(b) ? 0 : came(a) - came(b)) || i - k).map(([j]) => j);
}

const weekFile = (dir) => path.join(dir, 'week-usage.jsonl');
function readWeek(dir) {
    let text;
    try { text = fs.readFileSync(weekFile(dir), 'utf8'); } catch { return []; }
    return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function usageError(msg) { console.error(`where-to-run: ${msg}\nrun with --help for the commands`); process.exitCode = 2; }

function main(argv = process.argv.slice(2), env = process.env) {
    if (!argv.length || argv.includes('--help')) {
        const text = fs.readFileSync(__filename, 'utf8');
        console.log(text.slice(text.indexOf('/**') + 3, text.indexOf('*/')).replace(/^ \* ?/gm, '').trim());
        return;
    }
    const val = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
    const dir = stateDir(env);
    const asJson = argv.includes('--json');
    const config = readJson(path.join(dir, 'pc-balance.json')) || {};
    if (config.unreadable) return usageError(`${path.join(dir, 'pc-balance.json')} cannot be read: ${config.unreadable}`);
    const macConfig = config.mac || {};
    const say = (o, line) => console.log(asJson ? JSON.stringify(o) : line);
    const cmd = argv[0];
    if (cmd === 'ask') {
        const kind = val('--kind');
        if (!KINDS.includes(kind)) return usageError(`--kind must be one of ${KINDS.join(', ')}`);
        const target = (macConfig.repos || {})[val('--repo')] || null;
        const a = decide({ kind, switchState: quiet(dir), target, macState: () => mac(target, dir, { probe: (t) => probeMac(t, env) }),
            pcLaneFree: kind === 'full-test' ? laneFree() : true, maxWaiting: macConfig.maxWaiting || 3 });
        say(a, `${{ pc: 'PC', mac: 'MAC', wait: 'WAIT' }[a.where]}: ${a.why}`);
        process.exitCode = EXIT[a.where];
        return;
    }
    if (cmd === 'status') {
        const q = quiet(dir);
        const f = forecast(readWeek(dir));
        say({ quiet: q, week: f }, `switch: ${q.on ? 'on' : 'off'}, ${q.why}\nweek: ${f.known ? `${Math.round(f.pct)}% used${f.early ? ', runs out early' : ', lasts'}` : 'no reading'}`);
        return;
    }
    if (cmd === 'week' && argv[1] === 'record') {
        const u = val('--usage') ? readJson(val('--usage')) : null;
        const r = reading(u);
        if (!r) return usageError('--usage FILE must hold a get_usage answer with the weekly line');
        const keep = readWeek(dir).filter((x) => r.at - x.at < 15 * 24 * HOUR);
        fs.mkdirSync(dir, { recursive: true });
        const tmp = `${weekFile(dir)}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, [...keep, r].map((x) => JSON.stringify(x)).join('\n') + '\n');
        fs.renameSync(tmp, weekFile(dir));
        console.log(`recorded ${r.pct}%`);
        return;
    }
    if (cmd === 'week' && argv[1] === 'report') {
        const f = forecast(readWeek(dir));
        const line = reportLine(f, readJson(path.join(dir, '..', '..', 'logs', 'quota-burn-latest.json')));
        if (asJson) console.log(JSON.stringify({ ...f, line })); else if (line) console.log(line);
        return;
    }
    if (cmd === 'order') {
        const jobs = val('--jobs') ? readJson(val('--jobs')) : null;
        if (!Array.isArray(jobs)) return usageError('--jobs FILE must hold a JSON list');
        console.log(JSON.stringify(order(jobs, { early: forecast(readWeek(dir)).early, weights: config.weights || {} }), null, 1));
        return;
    }
    usageError(`unknown command ${argv.slice(0, 2).join(' ')}`);
}

module.exports = { KINDS, EXIT, MARK, STALE_MS, stateDir, quiet, heldBack, mac, probeMac, decide, reading, forecast, reportLine, order };

if (require.main === module) main();
