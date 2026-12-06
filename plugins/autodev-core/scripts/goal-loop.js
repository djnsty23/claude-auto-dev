#!/usr/bin/env node
'use strict';
// The goal loop: named goals with completion conditions, checked until each is
// done or dropped.
//
// A session ends or is archived, and the rest of its goal is forgotten because
// nothing keeps asking "is this done yet?". A goal here carries explicit
// `done_when` conditions, like a Ralph loop's completion promise, and a cheap
// scheduled `tick` re-checks them and names the goals nobody is working on.
//
// How it relates to the other records:
//   prd.json        one project's sprint stories. A goal can point at one with a
//                   `prd` condition, read through prd-states.js summarise().
//   mission-queue   one session's commitments in one directory. A goal can point
//                   at a queue with a `mission` condition, or name it as the
//                   working owner. The queue stays the only record of its items.
//   goals           cross-session outcomes that outlive any one session. A goal
//                   stores conditions, evidence and pointers, never a copy of a
//                   story or an item.
//
// One file per goal: <goals dir>/<id>.json (AUTODEV_GOALS_DIR overrides
// ~/.claude/autodev/goals). A goal leaves the open set only as `done`, which
// re-runs every condition itself, or `dropped`, which needs --by-owner.
//
// Exit codes: 0 met or nothing to report, 1 unmet or refused, 2 could not tell.
// `check` with no id, `stalled` and `tick` print nothing when there is nothing
// to report.
//
// Run with --help for usage.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const KINDS = ['command', 'file', 'pr', 'prd', 'mission', 'manual', 'judge'];
const MACHINE = ['command', 'file', 'pr', 'prd', 'mission'];
const STATES = ['open', 'waiting', 'done', 'dropped'];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TICK_GOAL_CAP = 2;
const DEFAULT_STALE_HOURS = 24;
const CMD_TIMEOUT_S = 60;
const MAX_CMD_TIMEOUT_S = 120;
const TICK_BUDGET_S = 240;

class Usage extends Error {}

function configDir() {
    try { return require(path.join(__dirname, 'claude-paths.js')).configDir(); } catch { return path.join(os.homedir(), '.claude'); }
}
function goalsDir() { return process.env.AUTODEV_GOALS_DIR || path.join(configDir(), 'autodev', 'goals'); }
function nowMs() {
    const fixed = process.env.GOAL_LOOP_NOW ? Date.parse(process.env.GOAL_LOOP_NOW) : NaN;
    return Number.isFinite(fixed) ? fixed : Date.now();
}
function iso(ms = nowMs()) { return new Date(ms).toISOString(); }
function hoursSince(at, ms = nowMs()) { const t = Date.parse(at || ''); return Number.isFinite(t) ? (ms - t) / 3600e3 : Infinity; }
function expand(p) { return typeof p === 'string' && /^~(?=$|[\\/])/.test(p) ? path.join(os.homedir(), p.slice(1)) : p; }
function clip(s, n) { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; }

// ---------- storage ----------

function fileOf(id) { return path.join(goalsDir(), id + '.json'); }

function load(id) {
    if (!ID_RE.test(String(id || ''))) throw new Usage(`goal id must match ${ID_RE}`);
    let raw;
    try { raw = fs.readFileSync(fileOf(id), 'utf8'); } catch { throw new Usage(`no goal ${id}`); }
    const g = JSON.parse(raw);
    if (!g || g.id !== id || !Array.isArray(g.done_when)) throw new Error(`goal ${id}: malformed file`);
    return g;
}

function save(g) {
    const file = fileOf(g.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    g.updated_at = iso();
    g.rev = (Number(g.rev) || 0) + 1;
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(g, null, 1) + '\n');
    fs.renameSync(tmp, file);
}

/** Every goal file. A corrupt one comes back as { id, corrupt } so it is reported, never skipped. */
function listGoals() {
    let names = [];
    try { names = fs.readdirSync(goalsDir()).filter((n) => n.endsWith('.json') && n !== 'loop.json'); } catch { return []; }
    return names.sort().map((n) => {
        const id = n.slice(0, -5);
        try { return load(id); } catch (e) { return { id, corrupt: e.message }; }
    });
}

function logEvent(g, event, extra = {}) {
    g.log = Array.isArray(g.log) ? g.log : [];
    g.log.push({ at: iso(), event, ...extra });
    if (g.log.length > 100) g.log = g.log.slice(-100);
}

function loopConfigFile() { return path.join(goalsDir(), 'loop.json'); }
function loopConfig() { try { return JSON.parse(fs.readFileSync(loopConfigFile(), 'utf8')) || {}; } catch { return {}; } }
function saveLoopConfig(c) {
    fs.mkdirSync(goalsDir(), { recursive: true });
    const tmp = loopConfigFile() + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(c, null, 1) + '\n');
    fs.renameSync(tmp, loopConfigFile());
}

/**
 * Write back a goal a long check worked on, unless someone changed its file meanwhile
 * (a drop, a manual close, a new condition). Their write wins, and the next pass re-checks.
 */
function unchangedOnDisk(g) {
    let cur;
    try { cur = load(g.id); } catch { return false; }
    return (Number(cur.rev) || 0) === (Number(g.rev) || 0);
}
function saveIfUnchanged(g) {
    if (!unchangedOnDisk(g)) return false;
    save(g);
    return true;
}

// ---------- external reads ----------

function ghBin() { return process.env.GOAL_LOOP_GH || 'gh'; }
function runArgv(argv, opts = {}) {
    let [bin, ...args] = argv;
    if (bin === 'node') bin = process.execPath;
    else if (/\.(c?js|mjs)$/i.test(bin)) { args = [bin, ...args]; bin = process.execPath; }
    return spawnSync(bin, args, {
        cwd: opts.cwd ? expand(opts.cwd) : undefined, encoding: 'utf8', windowsHide: true, shell: false,
        timeout: Math.min(opts.timeoutS || CMD_TIMEOUT_S, MAX_CMD_TIMEOUT_S) * 1000, maxBuffer: 8 * 1024 * 1024,
    });
}

function parsePr(ref) {
    const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(String(ref || ''));
    return m ? { repo: m[1], number: m[2] } : null;
}

/** { state, updatedAt } or { error }. */
function prState(ref) {
    const pr = parsePr(ref);
    if (!pr) return { error: `bad PR reference ${ref} (want owner/repo#N)` };
    const r = runArgv([ghBin(), 'pr', 'view', pr.number, '--repo', pr.repo, '--json', 'state,updatedAt'], { timeoutS: 30 });
    if (r.error || r.status !== 0) return { error: `gh pr view ${ref}: ${r.error ? r.error.code || r.error.message : 'exit ' + r.status}` };
    try { const j = JSON.parse(r.stdout); return { state: j.state, updatedAt: j.updatedAt }; } catch { return { error: `gh pr view ${ref}: unparseable output` }; }
}

/** The desktop app's record for a session id, or null. */
function sessionRecord(sid) {
    if (!/^local_[0-9a-f-]{36}$/.test(String(sid || ''))) return null;
    let store = null;
    try { store = require(path.join(__dirname, 'claude-paths.js')).sessionStore(); } catch { store = null; }
    if (!store) return null;
    const sub = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name)); } catch { return []; } };
    for (const acct of sub(store)) {
        for (const org of sub(acct)) {
            const f = path.join(org, sid + '.json');
            try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* next folder */ }
        }
    }
    return null;
}

function missionQueue() { return require(path.join(__dirname, 'mission-queue.js')); }

// ---------- conditions ----------

/**
 * The exit code that means a command could not tell, or null when none does.
 * `expect.unknown_exit` names it. Otherwise it is 2 for a command with an expected
 * line: that one is a probe, and it gave no verdict. A plain command keeps 2 as a
 * failure, since tsc and others exit 2 on real errors.
 */
function unknownExit(want, wantExit) {
    if (want.unknown_exit !== undefined) return want.unknown_exit;
    return want.line && wantExit !== 2 ? 2 : null;
}

/** Evaluate one condition. Returns { result: met|unmet|unknown, evidence }. Never throws. */
function evaluate(c) {
    try {
        if (c.kind === 'manual') {
            return c.closed_by_owner ? { result: 'met', evidence: `closed by owner ${c.closed_by_owner.at}: ${clip(c.closed_by_owner.note, 120)}` }
                : { result: 'unmet', evidence: 'manual: only the owner closes it' };
        }
        if (c.kind === 'judge') {
            const v = c.verdict;
            if (v && v.result === 'met') {
                let text;
                try { text = fs.readFileSync(expand(c.source), 'utf8'); } catch { return { result: 'unmet', evidence: `judged source ${c.source} is gone` }; }
                if (crypto.createHash('sha256').update(text).digest('hex') !== v.sha256) return { result: 'unmet', evidence: `${c.source} changed since it was judged ${v.at}` };
            }
            return v && v.result === 'met' ? { result: 'met', evidence: `judged met ${v.at} on ${v.source} sha256 ${v.sha256.slice(0, 12)}` }
                : { result: 'unmet', evidence: v ? `judged unmet ${v.at}` : 'no verdict yet' };
        }
        if (c.kind === 'command') {
            const want = c.expect || {};
            const wantExit = Number.isInteger(want.exit) ? want.exit : 0;
            const r = runArgv(c.argv, { cwd: c.cwd, timeoutS: c.timeout_s });
            if (r.error) return { result: 'unknown', evidence: `could not run: ${r.error.code || r.error.message}` };
            if (r.status === null) return { result: 'unknown', evidence: `killed by ${r.signal || 'signal'}` };
            if (r.status === unknownExit(want, wantExit)) return { result: 'unknown', evidence: `exit ${r.status}: the command could not tell` };
            const lineOk = want.line ? String(r.stdout || '').split(/\r?\n/).some((l) => l.trim() === want.line) : true;
            const met = r.status === wantExit && lineOk;
            // Output is never stored: a command's stdout can carry a secret.
            return { result: met ? 'met' : 'unmet', evidence: `exit ${r.status} (want ${wantExit})${want.line ? `, expected line ${lineOk ? 'present' : 'absent'}` : ''}` };
        }
        if (c.kind === 'file') {
            const p = expand(c.path);
            let st;
            try { st = fs.statSync(p); } catch { return { result: 'unmet', evidence: 'file absent' }; }
            const min = Number.isInteger(c.min_bytes) ? c.min_bytes : 1;
            if (!st.isFile() || st.size < min) return { result: 'unmet', evidence: `${st.size} bytes, want at least ${min}` };
            if (c.line) {
                const has = fs.readFileSync(p, 'utf8').split(/\r?\n/).some((l) => l.includes(c.line));
                if (!has) return { result: 'unmet', evidence: `${st.size} bytes, expected text absent` };
            }
            return { result: 'met', evidence: `${st.size} bytes, modified ${new Date(st.mtimeMs).toISOString()}` };
        }
        if (c.kind === 'pr') {
            const s = prState(c.pr);
            if (s.error) return { result: 'unknown', evidence: s.error };
            const want = c.state || 'MERGED';
            return { result: s.state === want ? 'met' : 'unmet', evidence: `${c.pr} is ${s.state} (want ${want})` };
        }
        if (c.kind === 'prd') {
            let prd;
            try { prd = JSON.parse(fs.readFileSync(expand(c.path), 'utf8')); } catch (e) { return { result: 'unknown', evidence: `prd unreadable: ${e.code || 'parse error'}` }; }
            const ps = require(path.join(__dirname, 'prd-states.js'));
            const s = ps.summarise(ps.storiesOf(prd));
            const met = s.total > 0 && s.outstanding === 0 && s.unrecognised === 0;
            return { result: met ? 'met' : 'unmet', evidence: `${s.total} stories: done ${s.done}, outstanding ${s.outstanding}, unrecognised ${s.unrecognised}` };
        }
        if (c.kind === 'mission') {
            const q = missionQueue().read(expand(c.cwd));
            if (!q) return { result: 'unmet', evidence: 'no mission queue in that directory' };
            if (c.item) {
                const it = q.items.find((i) => i.id === c.item);
                return it ? { result: it.state === 'done' ? 'met' : 'unmet', evidence: `item ${c.item} is ${it.state}` } : { result: 'unmet', evidence: `no item ${c.item}` };
            }
            const open = q.items.filter((i) => !['done', 'dropped'].includes(i.state)).length;
            const done = q.items.filter((i) => i.state === 'done').length;
            return { result: open === 0 && done > 0 ? 'met' : 'unmet', evidence: `${q.items.length} items: ${done} done, ${open} open` };
        }
        return { result: 'unknown', evidence: `unknown kind ${c.kind}` };
    } catch (e) {
        return { result: 'unknown', evidence: `error: ${clip(e.message, 120)}` };
    }
}

function describe(c) {
    if (c.text) return clip(c.text, 90);
    if (c.kind === 'command') return `\`${clip(c.argv.join(' '), 70)}\` exits ${(c.expect && c.expect.exit) || 0}${c.expect && c.expect.line ? ` with "${clip(c.expect.line, 30)}"` : ''}`;
    if (c.kind === 'file') return `${c.path} exists${c.line ? ` with "${clip(c.line, 30)}"` : ''}`;
    if (c.kind === 'pr') return `${c.pr} is ${c.state || 'MERGED'}`;
    if (c.kind === 'prd') return `${c.path} has no outstanding story`;
    if (c.kind === 'mission') return `mission ${c.item || 'queue'} done in ${c.cwd}`;
    return c.kind;
}

function validateCondition(c) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Usage('a condition is a JSON object');
    if (!KINDS.includes(c.kind)) throw new Usage(`kind must be one of ${KINDS.join(', ')}`);
    if (c.kind === 'command' && !(Array.isArray(c.argv) && c.argv.length && c.argv.every((a) => typeof a === 'string'))) throw new Usage('a command condition needs argv: ["bin", "arg", ...]');
    if (c.kind === 'command' && c.expect && c.expect.unknown_exit !== undefined && c.expect.unknown_exit !== null) {
        const u = c.expect.unknown_exit;
        if (!Number.isInteger(u) || u === (Number.isInteger(c.expect.exit) ? c.expect.exit : 0)) throw new Usage('expect.unknown_exit must be null or a whole number other than expect.exit');
    }
    if (c.kind === 'file' && typeof c.path !== 'string') throw new Usage('a file condition needs path');
    if (c.kind === 'pr' && !parsePr(c.pr)) throw new Usage('a pr condition needs pr: "owner/repo#N"');
    if (c.kind === 'prd' && typeof c.path !== 'string') throw new Usage('a prd condition needs path');
    if (c.kind === 'mission' && typeof c.cwd !== 'string') throw new Usage('a mission condition needs cwd');
    if ((c.kind === 'manual' || c.kind === 'judge') && typeof c.text !== 'string') throw new Usage(`a ${c.kind} condition needs text`);
    if (c.kind === 'judge' && typeof c.source !== 'string') throw new Usage('a judge condition needs source: the file the judge reads');
    if (c.quality !== undefined && typeof c.quality !== 'boolean') throw new Usage('quality must be true or false');
    if (c.timeout_s !== undefined && !(Number.isInteger(c.timeout_s) && c.timeout_s > 0 && c.timeout_s <= MAX_CMD_TIMEOUT_S)) throw new Usage(`timeout_s must be a whole number of seconds from 1 to ${MAX_CMD_TIMEOUT_S}`);
    if (c.kind === 'pr' && c.state !== undefined) c.state = String(c.state).toUpperCase();
    // Paths are fixed where the condition is added: the hourly tick runs from another directory.
    for (const k of ['path', 'source', 'cwd']) if (typeof c[k] === 'string') c[k] = path.resolve(expand(c[k]));
    if (c.kind === 'command' && !c.cwd) c.cwd = process.cwd();
    for (const k of ['closed_by_owner', 'verdict', 'last']) delete c[k];
    return c;
}

/** Run every condition of one goal, record evidence. Returns { met, unmet, unknown, flipped }. */
function checkGoal(g) {
    const out = { met: [], unmet: [], unknown: [], flipped: [] };
    for (const c of g.done_when) {
        const r = evaluate(c);
        const prev = c.last && c.last.result;
        c.last = { at: iso(), result: r.result, evidence: r.evidence };
        out[r.result].push(c);
        if (r.result === 'met' && prev !== 'met') { out.flipped.push(c); g.last_progress_at = iso(); }
    }
    g.last_check_at = iso();
    return out;
}

function hasQuality(g) { return g.done_when.some((c) => c.quality === true); }

/** Close a goal only when every condition is met AND it carries a quality condition. "It works" never retires a goal. */
function closeIfMet(g, res, by) {
    if (!g.done_when.length || !hasQuality(g) || res.unmet.length || res.unknown.length) return false;
    g.state = 'done';
    g.closed = { at: iso(), by, evidence: g.done_when.map((c) => `${c.id}: ${c.last.evidence}`) };
    logEvent(g, 'done', { by });
    return true;
}

// ---------- ownership and staleness ----------

/** Is someone working on this goal? { live: bool, why, unknown? } */
function owner(g, ms = nowMs()) {
    const w = g.working_on || {};
    const win = g.stale_after_hours || DEFAULT_STALE_HOURS;
    const why = [];
    let unknown = null;
    if (w.session) {
        const rec = sessionRecord(w.session);
        if (!rec) why.push(`session ${w.session} not found`);
        else if (rec.isArchived) why.push(`session ${w.session} archived`);
        else {
            const h = (ms - Number(rec.lastActivityAt || 0)) / 3600e3;
            if (h < win) return { live: true, why: `session ${w.session} active ${h.toFixed(1)}h ago` };
            why.push(`session ${w.session} idle ${Math.round(h)}h`);
        }
    }
    if (w.pr) {
        const s = prState(w.pr);
        if (s.error) unknown = s.error;
        else if (s.state === 'OPEN' && hoursSince(s.updatedAt, ms) < win) return { live: true, why: `${w.pr} open, updated ${hoursSince(s.updatedAt, ms).toFixed(1)}h ago` };
        else why.push(`${w.pr} ${s.state === 'OPEN' ? `idle ${Math.round(hoursSince(s.updatedAt, ms))}h` : s.state}`);
    }
    if (w.mission_cwd) {
        let q;
        try { q = missionQueue().read(expand(w.mission_cwd)); } catch (e) { return { live: false, unknown: `mission queue at ${w.mission_cwd}: ${clip(e.message, 120)}`, why: 'mission queue unreadable' }; }
        const active = q && q.items.some((i) => ['pending', 'inflight'].includes(i.state));
        if (active && hoursSince(q.updatedAt, ms) < win) return { live: true, why: `mission queue active ${hoursSince(q.updatedAt, ms).toFixed(1)}h ago` };
        why.push(q ? 'mission queue idle' : 'no mission queue');
    }
    if (unknown) return { live: false, unknown, why: unknown };
    return { live: false, why: why.join(', ') || 'nobody assigned' };
}

function isOpen(g) { return !g.corrupt && (g.state === 'open' || g.state === 'waiting'); }

/** Open goals with unmet conditions, nobody live on them, past their stale window. */
function stalledGoals(goals, ms = nowMs(), deadline = Infinity) {
    const out = [];
    const errors = [];
    let deferred = 0;
    for (const g of goals) {
        if (g.corrupt) { errors.push({ id: g.id, error: g.corrupt }); continue; }
        if (!isOpen(g)) continue;
        if (g.state === 'waiting' && g.waiting && Date.parse(g.waiting.until || '') > ms) continue;
        const unmet = g.done_when.filter((c) => !c.last || c.last.result !== 'met');
        if (g.done_when.length && !unmet.length && hasQuality(g)) continue;
        const win = g.stale_after_hours || DEFAULT_STALE_HOURS;
        const idle = hoursSince(g.last_progress_at || g.created_at, ms);
        const waitExpired = g.state === 'waiting' && !!g.waiting;
        if (idle < win && !waitExpired) continue;
        // An owner read can call gh: past the deadline the rest wait for the next tick.
        if (Date.now() > deadline) { deferred++; continue; }
        const o = owner(g, ms);
        if (o.live) continue;
        if (o.unknown) { errors.push({ id: g.id, error: o.unknown, rev: Number(g.rev) || 0 }); continue; }
        out.push({ goal: g, unmet, idleHours: Math.round(idle), owner: o.why });
    }
    return { stalled: out, errors, deferred };
}

/** Goals whose only unmet conditions are manual wait on a person: they batch into one daily line. */
function splitSignoff(stalled) {
    const signoff = stalled.filter((s) => s.unmet.length && s.unmet.every((c) => c.kind === 'manual'));
    return { signoff, active: stalled.filter((s) => !signoff.includes(s)) };
}
function signoffLine(signoff) {
    const items = signoff.map((s) => `${s.goal.id} (${s.unmet.map((c) => clip(c.text, 40)).join(', ')})`).join('; ');
    return `- goal | sign-off | ${signoff.length} goal(s) wait only on a manual close | ${items}`;
}

function nextAction(s) {
    const g = s.goal;
    if (!g.done_when.length) return `add conditions: goal-loop.js condition ${g.id} add --spec '<json>'`;
    if (!s.unmet.length) return `add a quality condition, or it never closes: goal-loop.js condition ${g.id} add --spec '{..."quality":true}'`;
    if (g.next) return clip(g.next, 160);
    if (g.state === 'waiting') return `waiting on ${g.waiting && g.waiting.on} expired: chase them or re-date it`;
    if (s.unmet.length && s.unmet.every((c) => c.kind === 'manual')) return `ask the owner to close it: goal-loop.js condition ${g.id} close <cid> --by-owner`;
    return `dispatch a worker with the contract from: goal-loop.js brief ${g.id}`;
}

function stalledLines(s) {
    const g = s.goal;
    return [
        `- goal | ${g.id} | stalled ${s.idleHours}h, ${s.owner} | ${clip(g.title, 80)}`,
        `- goal | ${g.id} | unmet | ${s.unmet.length ? s.unmet.map((c) => `${c.id} ${describe(c)}`).join('; ') : g.done_when.length ? 'every condition met, but none is a quality condition' : 'no conditions yet'}`,
        `- goal | ${g.id} | next | ${nextAction(s)}`,
    ];
}

// ---------- the worker contract ----------

function brief(g) {
    const conds = g.done_when.map((c) => `- ${c.id} (${c.kind}${c.quality ? ', quality' : ''}): ${describe(c)}`).join('\n');
    const script = path.join(__dirname, 'goal-loop.js').replace(/\\/g, '/');
    return [
        `Completion contract for goal ${g.id}: ${g.title}`,
        'This goal is done only when every condition below is met:',
        conds,
        `Print GOAL-DONE ${g.id} only after \`node "${script}" done ${g.id}\` exits 0. It re-runs every condition and refuses while one is unmet.`,
        'Never edit or remove a condition to pass it. A manual condition is closed only by the owner.',
        'Working is not done: every quality condition must pass too, and no retry count or deadline closes the goal.',
        `Stopping early: run \`node "${script}" status ${g.id}\` and put its unmet lines in your report.`,
    ].join('\n');
}

// ---------- CLI ----------

function takeFlag(args, name, bool = false) {
    const i = args.indexOf('--' + name);
    if (i < 0) return undefined;
    if (bool) { args.splice(i, 1); return true; }
    const v = args[i + 1];
    if (v === undefined) throw new Usage(`--${name} needs a value`);
    args.splice(i, 2);
    return v;
}

function requireOwner(args, what) {
    const by = takeFlag(args, 'by-owner', true);
    const note = takeFlag(args, 'note');
    if (!by || !note) throw new Usage(`${what} needs --by-owner and --note "<the owner's reason>"`);
    return note;
}

const HELP = `goal-loop.js: named goals with completion conditions, checked until done or dropped.

  add <id> --title "<t>" [--why "<w>"] [--project <p>] [--stale-hours 24] [--next "<action>"]
  condition <id> add --spec '<json>'            kinds: ${KINDS.join(', ')}
  condition <id> remove <cid> --by-owner --note "<why>"
  condition <id> close <cid> --by-owner --note "<evidence>"   closes a manual condition
  assign <id> [--session local_<uuid>] [--pr owner/repo#N] [--mission-cwd <dir>] [--clear]
  wait <id> --on "<who>" --until <ISO date> | wait <id> --clear
  judge <id> <cid> --verdict met|unmet --read <file>   records a model verdict with the text read
  check [<id>]          run every machine condition; with <id>: exit 0 all met, 1 unmet, 2 could not tell
  status [<id>] [--json]
  stalled [--json]      unmet goals nobody is working on past stale_after_hours
  done <id>             re-runs every condition; refuses unless all are met
  drop <id> --by-owner --note "<reason>"
  brief <id>            the completion contract block for a worker brief
  tick [--every-minutes 60] [--budget-s 240]
                              the scheduled step: check, then stalled, deduped; silent unless enabled
  enable | disable      switch the scheduled tick on or off

Condition examples (JSON):
  {"kind":"command","argv":["node","x.js","--check"],"expect":{"exit":0,"line":"OK"},"cwd":"~/code/app"}
    a command with an expected line that exits 2 could not tell: "expect":{"unknown_exit":N} names another code, null turns it off
  {"kind":"file","path":"~/out/PICK.md","min_bytes":200,"line":"Decision:"}
  {"kind":"pr","pr":"owner/repo#12","state":"MERGED"}
  {"kind":"prd","path":"~/code/app/prd.json"}
  {"kind":"mission","cwd":"~/code/app","item":"ship-v2"}
  {"kind":"manual","text":"owner or client accepted it","quality":true}
Every goal needs at least one condition with "quality": true (its gate, a layout, contrast or
video check, an acceptance). A goal without one never closes: working is not done.
  {"kind":"judge","text":"the summary answers the question","source":"~/out/SUMMARY.md"}

Goals live in ${goalsDir()}. Exit codes: 0 ok, 1 unmet or refused, 2 could not tell.`;

function cmdAdd(args) {
    const id = args.shift();
    if (!ID_RE.test(String(id || ''))) throw new Usage(`add needs an id matching ${ID_RE}`);
    if (id === 'loop') throw new Usage('loop is reserved for the loop switch file');
    if (fs.existsSync(fileOf(id))) throw new Usage(`goal ${id} already exists`);
    const title = takeFlag(args, 'title');
    if (!title) throw new Usage('add needs --title');
    const stale = Number(takeFlag(args, 'stale-hours') || DEFAULT_STALE_HOURS);
    if (!(stale > 0)) throw new Usage('--stale-hours must be positive');
    const g = {
        version: 1, id, title, why: takeFlag(args, 'why') || '', project: takeFlag(args, 'project') || '',
        next: takeFlag(args, 'next') || '', state: 'open', stale_after_hours: stale, waiting: null, working_on: {},
        done_when: [], created_at: iso(), last_progress_at: iso(), last_check_at: null, last_notified_at: null, log: [],
    };
    logEvent(g, 'added');
    save(g);
    console.log(`goal ${id} added: add conditions with: condition ${id} add --spec '<json>'`);
    return 0;
}

function cmdCondition(args) {
    const id = args.shift();
    const op = args.shift();
    const g = load(id);
    if (op === 'add') {
        const raw = takeFlag(args, 'spec');
        const file = takeFlag(args, 'spec-file');
        let c;
        try { c = JSON.parse(file ? fs.readFileSync(file, 'utf8') : raw); } catch { throw new Usage("condition add needs --spec '<json>' or --spec-file <file>"); }
        validateCondition(c);
        let n = g.done_when.length + 1;
        while (g.done_when.some((x) => x.id === 'c' + n)) n++;
        c.id = c.id && /^[a-z0-9-]{1,32}$/.test(c.id) && !g.done_when.some((x) => x.id === c.id) ? c.id : 'c' + n;
        g.done_when.push(c);
        if (g.state === 'done') { g.state = 'open'; g.closed = null; }
        logEvent(g, 'condition-added', { cid: c.id });
        save(g);
        console.log(`${g.id} ${c.id} added: ${describe(c)}`);
        return 0;
    }
    if (op === 'remove' || op === 'close') {
        const cid = args.shift();
        const note = requireOwner(args, `condition ${op}`);
        const c = g.done_when.find((x) => x.id === cid);
        if (!c) throw new Usage(`goal ${id} has no condition ${cid}`);
        if (op === 'remove') g.done_when = g.done_when.filter((x) => x.id !== cid);
        else {
            if (c.kind !== 'manual') throw new Usage(`${cid} is a ${c.kind} condition: only a manual one is closed by hand`);
            c.closed_by_owner = { at: iso(), note };
            c.last = { at: iso(), ...evaluate(c) };
            g.last_progress_at = iso();
        }
        logEvent(g, `condition-${op}d`, { cid, by: 'owner', note });
        save(g);
        console.log(`${g.id} ${cid} ${op === 'remove' ? 'removed' : 'closed'} by owner`);
        return 0;
    }
    throw new Usage('condition needs add, remove or close');
}

function cmdAssign(args) {
    const g = load(args.shift());
    if (takeFlag(args, 'clear', true)) g.working_on = {};
    const session = takeFlag(args, 'session');
    const pr = takeFlag(args, 'pr');
    const mission = takeFlag(args, 'mission-cwd');
    if (pr && !parsePr(pr)) throw new Usage('--pr wants owner/repo#N');
    g.working_on = { ...(g.working_on || {}), ...(session ? { session } : {}), ...(pr ? { pr } : {}), ...(mission ? { mission_cwd: path.resolve(expand(mission)) } : {}) };
    // A new owner restarts the stale clock. Clearing a dead owner does not.
    if (session || pr || mission) g.last_progress_at = iso();
    logEvent(g, 'assigned', { working_on: g.working_on });
    save(g);
    console.log(`${g.id} working_on ${JSON.stringify(g.working_on)}`);
    return 0;
}

function cmdWait(args) {
    const g = load(args.shift());
    if (!isOpen(g)) throw new Usage(`goal ${g.id} is ${g.state}`);
    if (takeFlag(args, 'clear', true)) { g.state = 'open'; g.waiting = null; }
    else {
        const on = takeFlag(args, 'on');
        const until = takeFlag(args, 'until');
        if (!on || !Number.isFinite(Date.parse(until || ''))) throw new Usage('wait needs --on "<who>" and --until <ISO date>');
        g.state = 'waiting';
        g.waiting = { on, until: new Date(Date.parse(until)).toISOString() };
        // The wait's expiry is news of its own: an alert sent before the wait must not mute it.
        g.last_notified_at = null;
    }
    logEvent(g, 'wait', { waiting: g.waiting });
    save(g);
    console.log(`${g.id} ${g.state}${g.waiting ? ` on ${g.waiting.on} until ${g.waiting.until}` : ''}`);
    return 0;
}

function cmdJudge(args) {
    const g = load(args.shift());
    const cid = args.shift();
    const verdict = takeFlag(args, 'verdict');
    const read = takeFlag(args, 'read');
    const c = g.done_when.find((x) => x.id === cid);
    if (!c || c.kind !== 'judge') throw new Usage(`${cid} is not a judge condition of ${g.id}`);
    if (!['met', 'unmet'].includes(verdict) || !read) throw new Usage('judge needs --verdict met|unmet and --read <file>');
    const norm = (p) => { const r = path.resolve(expand(p)); return process.platform === 'win32' ? r.toLowerCase() : r; };
    if (norm(read) !== norm(c.source)) throw new Usage(`${cid} is judged on ${c.source}: --read must name that file`);
    let text;
    try { text = fs.readFileSync(expand(read), 'utf8'); } catch { throw new Usage(`cannot read ${read}`); }
    c.verdict = { at: iso(), result: verdict, source: read, sha256: crypto.createHash('sha256').update(text).digest('hex'), excerpt: clip(text, 600) };
    c.last = { at: iso(), ...evaluate(c) };
    if (verdict === 'met') g.last_progress_at = iso();
    logEvent(g, 'judged', { cid, verdict });
    save(g);
    console.log(`${g.id} ${cid} judged ${verdict}`);
    return 0;
}

function cmdCheck(args) {
    const id = args.shift();
    if (id) {
        const g = load(id);
        const res = checkGoal(g);
        if (!saveIfUnchanged(g)) { console.log(`${g.id} changed while it was checked: run check again`); return 2; }
        for (const c of g.done_when) console.log(`${c.last.result.padEnd(7)} ${c.id} ${c.kind}: ${describe(c)} | ${c.last.evidence}`);
        if (!g.done_when.length) { console.log(`${g.id}: no conditions, so nothing can be met`); return 1; }
        if (res.unknown.length) return 2;
        return res.unmet.length ? 1 : 0;
    }
    let code = 0;
    for (const g of listGoals()) {
        if (g.corrupt) { console.log(`- goal | ${g.id} | error | ${g.corrupt}`); code = 2; continue; }
        if (!isOpen(g)) continue;
        const res = checkGoal(g);
        const closed = closeIfMet(g, res, 'check');
        if (!saveIfUnchanged(g)) continue;
        for (const c of res.unknown) { console.log(`- goal | ${g.id} | error | ${c.id}: ${c.last.evidence}`); code = 2; }
        if (closed) console.log(`- goal | ${g.id} | done | every condition met: ${clip(g.title, 80)}`);
        else for (const c of res.flipped) console.log(`- goal | ${g.id} | met | ${c.id} ${describe(c)}`);
    }
    return code;
}

function cmdStatus(args, json) {
    const id = args.shift();
    const goals = id ? [load(id)] : listGoals();
    if (json) { console.log(JSON.stringify(goals)); return 0; }
    if (!goals.length) { console.log(`no goals in ${goalsDir()}`); return 0; }
    for (const g of goals) {
        if (g.corrupt) { console.log(`CORRUPT ${g.id}: ${g.corrupt}`); continue; }
        const met = g.done_when.filter((c) => c.last && c.last.result === 'met').length;
        const w = g.working_on || {};
        const on = [w.session, w.pr, w.mission_cwd].filter(Boolean).join(' ') || '-';
        if (isOpen(g) && !hasQuality(g)) console.log(`WARN    ${g.id}: no quality condition, so it can never close`);
        console.log(`${g.state.padEnd(7)} ${g.id}  ${met}/${g.done_when.length} met  on ${on}  checked ${g.last_check_at || 'never'}  | ${clip(g.title, 70)}`);
        if (id || isOpen(g)) for (const c of g.done_when) console.log(`          ${(c.last ? c.last.result : 'unchecked').padEnd(9)} ${c.id} ${c.kind}: ${describe(c)}${c.last ? ' | ' + c.last.evidence : ''}`);
    }
    return 0;
}

function cmdStalled(json) {
    const { stalled, errors } = stalledGoals(listGoals());
    if (json) { console.log(JSON.stringify({ stalled: stalled.map((s) => ({ id: s.goal.id, title: s.goal.title, idleHours: s.idleHours, owner: s.owner, unmet: s.unmet.map((c) => c.id), next: nextAction(s) })), errors })); return errors.length ? 2 : 0; }
    for (const e of errors) console.log(`- goal | ${e.id} | error | ${e.error}`);
    const { active, signoff } = splitSignoff(stalled);
    for (const s of active) for (const l of stalledLines(s)) console.log(l);
    if (signoff.length) console.log(signoffLine(signoff));
    return errors.length ? 2 : 0;
}

function cmdDone(args) {
    const g = load(args.shift());
    if (!isOpen(g)) throw new Usage(`goal ${g.id} is already ${g.state}`);
    const res = checkGoal(g);
    // The checks can take minutes. An owner's write meanwhile wins, and the worker runs done again.
    const changed = () => { console.log(`refused: ${g.id} changed while it was checked: run done again`); return 2; };
    if (!g.done_when.length) { if (!saveIfUnchanged(g)) return changed(); console.log(`refused: ${g.id} has no conditions`); return 1; }
    if (!hasQuality(g)) {
        logEvent(g, 'done-refused', { reason: 'no quality condition' });
        if (!saveIfUnchanged(g)) return changed();
        console.log(`refused: ${g.id} has no quality condition. Working is not done: add one with "quality": true`);
        return 1;
    }
    if (!closeIfMet(g, res, 'done')) {
        logEvent(g, 'done-refused', { unmet: res.unmet.map((c) => c.id), unknown: res.unknown.map((c) => c.id) });
        if (!saveIfUnchanged(g)) return changed();
        for (const c of [...res.unmet, ...res.unknown]) console.log(`refused: ${c.id} ${c.last.result}: ${describe(c)} | ${c.last.evidence}`);
        return res.unknown.length && !res.unmet.length ? 2 : 1;
    }
    if (!saveIfUnchanged(g)) return changed();
    console.log(`GOAL-DONE ${g.id}`);
    return 0;
}

function cmdDrop(args) {
    const g = load(args.shift());
    const note = requireOwner(args, 'drop');
    if (!isOpen(g)) throw new Usage(`goal ${g.id} is already ${g.state}`);
    g.state = 'dropped';
    g.closed = { at: iso(), by: 'owner', note };
    logEvent(g, 'dropped', { by: 'owner', note });
    save(g);
    console.log(`${g.id} dropped by owner`);
    return 0;
}

/** Seconds one goal's check can take at most. */
function worstCaseS(g) {
    return g.done_when.reduce((s, c) => s + (c.kind === 'command' ? Math.min(c.timeout_s || CMD_TIMEOUT_S, MAX_CMD_TIMEOUT_S) : c.kind === 'pr' ? 30 : 0), 0);
}

function cmdTick(args) {
    const every = Number(takeFlag(args, 'every-minutes') || 60);
    const b = Number(takeFlag(args, 'budget-s'));
    const budgetS = Number.isFinite(b) && b >= 0 ? b : TICK_BUDGET_S;
    const started = Date.now();
    const cfg = loopConfig();
    if (!cfg.enabled) return 0;
    const ms = nowMs();
    if (cfg.last_tick_at && (ms - Date.parse(cfg.last_tick_at)) / 60000 < every - 5) return 0;
    cfg.last_tick_at = iso(ms);
    saveLoopConfig(cfg);
    // Each line prints before its mark is saved, so a tick cut short never mutes an alert it did not show.
    const lines = [];
    const emit = (l) => { lines.push(l); console.log(l); };
    let code = 0;
    // Least recently checked first, so goals a cut-short tick skipped go first next time.
    const goals = listGoals().sort((a, b) => String(a.last_check_at || '').localeCompare(String(b.last_check_at || '')));
    let checked = 0;
    let skipped = 0;
    const skippedIds = new Set();
    for (const g of goals) {
        if (g.corrupt) { emit(`- goal | ${g.id} | error | ${g.corrupt}`); code = 2; continue; }
        if (!isOpen(g)) continue;
        // Reserve the goal's worst case, not just the time so far: a tick must end inside its caller's window.
        if (checked && (Date.now() - started) / 1000 + worstCaseS(g) > budgetS) { skipped++; skippedIds.add(g.id); continue; }
        checked++;
        const res = checkGoal(g);
        const closed = closeIfMet(g, res, 'tick');
        const out = [];
        g.last_errors = g.last_errors && typeof g.last_errors === 'object' ? g.last_errors : {};
        for (const c of res.unknown) {
            const prev = g.last_errors[c.id];
            if (!prev || prev.key !== c.last.evidence || hoursSince(prev.at, ms) >= 24) {
                out.push(`- goal | ${g.id} | error | ${c.id}: ${c.last.evidence}`);
                g.last_errors[c.id] = { key: c.last.evidence, at: iso(ms) };
            }
        }
        if (closed) out.push(`- goal | ${g.id} | done | every condition met: ${clip(g.title, 80)}`);
        const parked = g.state === 'waiting' && g.waiting && Date.parse(g.waiting.until || '') > ms;
        for (const c of g.done_when) {
            if (c.kind === 'judge' && !closed && !parked && c.last.result !== 'met' && hoursSince(c.prompted_at, ms) >= 24 && fs.existsSync(expand(c.source))) {
                out.push(`- goal | ${g.id} | judge | ${c.id} ${clip(c.text, 80)} | read ${c.source}, then: goal-loop.js judge ${g.id} ${c.id} --verdict met|unmet --read ${c.source}`);
                c.prompted_at = iso(ms);
            }
        }
        // Someone changed the goal while it was checked: their write wins and nothing is reported.
        if (!unchangedOnDisk(g)) continue;
        if (res.unknown.length && out.some((l) => l.includes(' | error | '))) code = 2;
        out.forEach(emit);
        save(g);
    }
    if (skipped) emit(`- goal | more | ${skipped} open goal(s) not checked within ${budgetS}s | the next tick checks them first`);
    // A goal skipped this tick has no fresh result to judge it on.
    const { stalled, errors, deferred } = stalledGoals(listGoals().filter((g) => !skippedIds.has(g.id)), ms, started + (budgetS + 60) * 1000);
    if (deferred) emit(`- goal | more | ${deferred} owner read(s) left past the time budget | the next tick reads them`);
    for (const e of errors) {
        if (lines.some((l) => l.startsWith(`- goal | ${e.id} | error`))) continue;
        let g = null;
        try { g = load(e.id); } catch { /* corrupt: report every time */ }
        // The owner changed it while owners were read: the next tick re-reads it.
        if (g && e.rev !== undefined && (Number(g.rev) || 0) !== e.rev) continue;
        const prev = g && g.last_errors && g.last_errors.owner;
        if (prev && prev.key === e.error && hoursSince(prev.at, ms) < 24) continue;
        emit(`- goal | ${e.id} | error | ${e.error}`); code = 2;
        if (g) { g.last_errors = { ...(g.last_errors || {}), owner: { key: e.error, at: iso(ms) } }; save(g); }
    }
    const { active, signoff } = splitSignoff(stalled);
    if (signoff.length && hoursSince(cfg.last_signoff_at, ms) >= 24) {
        emit(signoffLine(signoff));
        const c2 = loopConfig();
        c2.last_signoff_at = iso(ms);
        saveLoopConfig(c2);
    }
    const due = active.filter((s) => hoursSince(s.goal.last_notified_at, ms) >= (s.goal.stale_after_hours || DEFAULT_STALE_HOURS))
        .sort((a, b) => b.idleHours - a.idleHours);
    for (const s of due.slice(0, TICK_GOAL_CAP)) {
        // Re-read: the owner may have dropped, parked or reassigned it while the owners were read.
        let g;
        try { g = load(s.goal.id); } catch { continue; }
        if ((Number(g.rev) || 0) !== (Number(s.goal.rev) || 0)) continue;
        stalledLines(s).forEach(emit);
        g.last_notified_at = iso(ms);
        save(g);
    }
    if (due.length > TICK_GOAL_CAP) emit(`- goal | more | ${due.length - TICK_GOAL_CAP} more stalled | goal-loop.js stalled`);
    return code;
}

function main(argv) {
    const args = argv.slice();
    const json = takeFlag(args, 'json', true) === true;
    const verb = args.shift();
    if (!verb || verb === '--help' || verb === '-h' || verb === 'help') { console.log(HELP); return 0; }
    switch (verb) {
        case 'add': return cmdAdd(args);
        case 'condition': return cmdCondition(args);
        case 'assign': return cmdAssign(args);
        case 'wait': return cmdWait(args);
        case 'judge': return cmdJudge(args);
        case 'check': return cmdCheck(args);
        case 'status': return cmdStatus(args, json);
        case 'stalled': return cmdStalled(json);
        case 'done': return cmdDone(args);
        case 'drop': return cmdDrop(args);
        case 'brief': console.log(brief(load(args.shift()))); return 0;
        case 'tick': return cmdTick(args);
        case 'enable': case 'disable': {
            const cfg = loopConfig();
            cfg.enabled = verb === 'enable';
            cfg.changed_at = iso();
            saveLoopConfig(cfg);
            console.log(`goal loop ${verb}d (${loopConfigFile()})`);
            return 0;
        }
        default: throw new Usage(`unknown verb ${verb}; run with --help`);
    }
}

module.exports = { evaluate, checkGoal, stalledGoals, owner, brief, describe, validateCondition, STATES, KINDS, MACHINE };

if (require.main === module) {
    try { process.exitCode = main(process.argv.slice(2)); } catch (e) {
        console.error(e instanceof Usage ? e.message : `goal-loop: ${e.message}`);
        process.exitCode = e instanceof Usage ? 1 : 2;
    }
}
