#!/usr/bin/env node
'use strict';
/**
 * fleet-ledger.js - one append-only event log for every session in the fleet,
 * folded into a digest the coordinator reads in a few hundred tokens.
 *
 * Design and review findings: docs/fleet-ledger.md.
 *
 * Writers
 *   hooks/fleet-ledger-hook.js   PostToolUse on wrap_up: the turn's recap, ask, blocked
 *   hooks/panel-recommendation.js  an ask held while the operator is away
 *   this CLI                      status, claim, release, ack, wake
 *
 * Presence (who is alive, on which repo and branch) is NOT logged here. It is
 * read at digest time from the records session-register.js and
 * fleet-heartbeat.js already keep, so this adds one log, not one more registry.
 *
 * Files under the ledger dir (AUTODEV_LEDGER_DIR, else <config>/autodev/ledger):
 *   events.jsonl       the log. An event's seq is its 1-based line number.
 *   snapshot.json      a cache of the fold up to a byte offset, rebuilt when
 *                      missing, malformed or past the end of the log, and
 *                      published only over an older one (publishSnapshot)
 *   cursors/<r>.json   how far reader <r> has read: { gen, seq, at }
 *   digest-cost.jsonl  one line per digest: chars, tokens, lines, dropped
 *   config.json        { fleetDirs, wakeMailbox, wakeTtlMin, wakeCap }
 *
 * Hooks append one line with a single O_APPEND write and take no lock: a lock
 * that can stall or spawn has no place on a turn's critical path. Everything
 * that reads, folds or wakes is CLI only. A digest takes the snapshot lock
 * without waiting, and skips that one cache write when another session holds it.
 *
 * Usage
 *   fleet-ledger.js digest [--reader brain] [--since N] [--all] [--budget 1500] [--json] [--peek]
 *   fleet-ledger.js status [--as <id>] [--state S] [--recap T] [--next T] [--evidence T]
 *                          [--blocked-on operator|brain|<id>] [--ask T]
 *   fleet-ledger.js claim (--paths a,b | --topic x) [--as <id>] [--force]
 *   fleet-ledger.js release [--key K | --all] [--as <id>]
 *   fleet-ledger.js ack <seq> (--acted | --ignored) [--note T]
 *   fleet-ledger.js wake-check
 *
 * Exit codes: 0 ok, 1 usage or I/O error, 3 claim refused (a live owner holds it).
 */

const fs = require('fs');
const path = require('path');
const claudePaths = require('./claude-paths');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LINE = 4000;
const TEXT = { recap: 240, ask: 200, next: 200, evidence: 200, note: 200 };
const LIVE_MS = 2 * 3600 * 1000;
const STALE_MS = 30 * 60 * 1000;
const STALE_SLACK_MS = 2 * 60 * 1000;
const LINE_CHARS = 200;
const GEN = 0;
/** Clip a digest line to LINE_CHARS, keeping its trailing age and #seq so a reader can still ack it. */
function fit(line) {
    if (line.length <= LINE_CHARS) return line;
    const m = / \S+ #\d+$/.exec(line) || / #\d+$/.exec(line);
    const tail = m ? m[0] : '';
    return line.slice(0, LINE_CHARS - tail.length - 1) + '~' + tail;
}

const STATES = new Set(['working', 'idle', 'blocked', 'done-unverified', 'done']);

function dir() {
    return process.env.AUTODEV_LEDGER_DIR || path.join(claudePaths.configDir(), 'autodev', 'ledger');
}
const eventsFile = (d) => path.join(d, 'events.jsonl');

function validOwner(id) {
    return typeof id === 'string' && (HOST.test(id) || UUID.test(id));
}

function clip(s, n) {
    if (typeof s !== 'string') return s == null ? null : String(s).slice(0, n);
    const one = s.replace(/\s+/g, ' ').trim();
    return one.length > n ? one.slice(0, n - 1) + '~' : one;
}

/** Append one event. Never throws; returns true when the line was written. */
function append(event, d = dir()) {
    try {
        const ev = { ...event, at: event.at || new Date().toISOString() };
        for (const k of Object.keys(TEXT)) if (k in ev) ev[k] = clip(ev[k], TEXT[k]);
        const line = JSON.stringify(ev);
        if (Buffer.byteLength(line) > MAX_LINE) return false;
        fs.mkdirSync(d, { recursive: true });
        fs.appendFileSync(eventsFile(d), line + '\n');
        return true;
    } catch {
        return false;
    }
}

function writeJson(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, file);
}

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function emptyState() {
    return { sessions: {}, claims: {}, conflicts: {}, wakes: [], acks: {}, maxSeq: 0 };
}

const ownerOf = (ev) => (validOwner(ev.hostId) ? ev.hostId : validOwner(ev.sessionId) ? ev.sessionId : null);

const STATUS_FIELDS = ['sessionId', 'hostId', 'account', 'workerCode', 'state', 'recap', 'next', 'evidence',
    'ask', 'blocked', 'blockedOn', 'held', 'repo', 'repoName', 'branch', 'source'];

/** Apply one event to the folded state, in place. */
function apply(st, ev) {
    st.maxSeq = Math.max(st.maxSeq, ev.seq);
    const owner = ownerOf(ev);
    switch (ev.type) {
        case 'status': {
            if (!owner) return;
            const s = st.sessions[owner] || (st.sessions[owner] = { owner });
            // A held ask survives the recap-only wrap_up the hold itself asks for.
            // Only a Brain ack, a CLI status or a new ask or block replaces it.
            if (s.held === true && !st.acks[s.seq] && ev.source === 'wrap_up' && !ev.ask && !ev.blocked) {
                if (typeof ev.recap === 'string') s.recap = ev.recap;
                return;
            }
            for (const k of STATUS_FIELDS) if (ev[k] !== undefined) s[k] = ev[k];
            s.seq = ev.seq;
            s.at = ev.at;
            return;
        }
        case 'claim': {
            if (!owner || !Array.isArray(ev.keys)) return;
            for (const k of ev.keys) {
                if (typeof k !== 'string') continue;
                (st.claims[k] || (st.claims[k] = {}))[owner] = { seq: ev.seq, at: ev.at };
            }
            return;
        }
        case 'release': {
            if (!owner) return;
            for (const k of Object.keys(st.claims)) {
                if (ev.all || (Array.isArray(ev.keys) && ev.keys.includes(k))) delete st.claims[k][owner];
                if (!Object.keys(st.claims[k]).length) delete st.claims[k];
            }
            return;
        }
        case 'conflict': {
            if (typeof ev.id !== 'string') return;
            if (!st.conflicts[ev.id]) st.conflicts[ev.id] = { id: ev.id, key: ev.key, owners: ev.owners, implicit: ev.implicit === true, seq: ev.seq, at: ev.at, acked: false };
            return;
        }
        case 'ack': {
            if (!Number.isInteger(ev.target)) return;
            st.acks[ev.target] = { acted: !!ev.acted, note: ev.note || null, at: ev.at };
            for (const c of Object.values(st.conflicts)) if (c.seq === ev.target) c.acked = true;
            return;
        }
        case 'wake': {
            st.wakes.push({ seq: ev.seq, at: ev.at, upto: ev.upto, n: ev.n, file: ev.file });
            if (st.wakes.length > 50) st.wakes.shift();
            return;
        }
        default:
    }
}

/**
 * True when a snapshot lines up with the log open at fd: same gen, offset
 * inside the file, the byte before the offset a newline, and a state of the
 * right shape (stateFits). Any other snapshot is rebuilt from zero.
 */
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const mapOf = (v, ok) => isMap(v) && Object.values(v).every(ok);

/** True when a snapshot's state has the shape apply() and digest() read: every map of objects, wakes a list. */
function stateFits(st) {
    return isMap(st) && Number.isInteger(st.maxSeq) && st.maxSeq >= 0
        && mapOf(st.sessions, isMap) && mapOf(st.claims, (c) => mapOf(c, isMap))
        && mapOf(st.conflicts, isMap) && mapOf(st.acks, isMap)
        && Array.isArray(st.wakes) && st.wakes.every(isMap);
}

function snapshotFits(snap, fd, size) {
    if (!(snap && snap.gen === GEN && Number.isInteger(snap.bytes) && Number.isInteger(snap.lines)
        && snap.bytes > 0 && snap.bytes <= size && snap.lines >= 0 && stateFits(snap.state))) return false;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, snap.bytes - 1);
    return b[0] === 0x0a;
}

/**
 * Publish a fold as the snapshot, unless the one on disk already reaches as far.
 * Two sessions fold at once, and the slower one holds the older fold: without
 * the check its late write put an older snapshot over a newer one. The check
 * and the write share one lock, tried once and never waited for. Held by a live
 * session: skip, the log is the record and the next fold reads further. Left by
 * a dead one: reclaimed on this same try. Returns true when it wrote.
 */
function publishSnapshot(d, next) {
    const { acquireLock, writeAtomic } = require('./ledger-lock.js');
    const snapFile = path.join(d, 'snapshot.json');
    const held = acquireLock(`${snapFile}.write-lock`, { waitMs: 0 });
    if (!held.acquired) return false;
    try {
        const onDisk = readJson(snapFile);
        const fd = fs.openSync(eventsFile(d), 'r');
        try {
            if (snapshotFits(onDisk, fd, fs.fstatSync(fd).size) && onDisk.bytes >= next.bytes) return false;
        } finally { fs.closeSync(fd); }
        writeAtomic(snapFile, JSON.stringify(next));
        return true;
    } finally { held.release(); }
}

/**
 * Fold the log into state. Starts from snapshot.json when it still lines up
 * with the log (snapshotFits), else from zero. A trailing line with no newline is a write still in
 * flight and is left for the next fold. A malformed line still takes a seq, so
 * seq stays the line number.
 */
function fold(d = dir(), { writeSnapshot = false } = {}) {
    const file = eventsFile(d);
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return emptyState(); }

    let st = emptyState();
    let offset = 0;
    let line = 0;
    const snap = readJson(path.join(d, 'snapshot.json'));
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        if (snapshotFits(snap, fd, size)) { st = snap.state; offset = snap.bytes; line = snap.lines; }
        const buf = Buffer.alloc(size - offset);
        if (buf.length) fs.readSync(fd, buf, 0, buf.length, offset);
        const end = buf.lastIndexOf(0x0a);
        if (end >= 0) {
            for (const raw of buf.subarray(0, end).toString('utf8').split('\n')) {
                line += 1;
                let ev;
                try { ev = JSON.parse(raw); } catch { continue; }
                if (!ev || typeof ev !== 'object') continue;
                ev.seq = line;
                apply(st, ev);
            }
            offset += end + 1;
        }
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
    st.maxSeq = Math.max(st.maxSeq, line);
    if (writeSnapshot) {
        try { publishSnapshot(d, { gen: GEN, bytes: offset, lines: line, state: st }); } catch { /* a cache */ }
    }
    return st;
}

function config(d = dir()) {
    const c = readJson(path.join(d, 'config.json')) || {};
    const defFleet = process.env.AUTODEV_FLEET_DIR || path.join(claudePaths.configDir(), 'fleet');
    return {
        fleetDirs: Array.isArray(c.fleetDirs) && c.fleetDirs.length ? c.fleetDirs : [defFleet],
        wakeMailbox: typeof c.wakeMailbox === 'string' ? c.wakeMailbox : null,
        wakeTtlMin: Number.isFinite(c.wakeTtlMin) ? c.wakeTtlMin : 45,
        wakeCap: Number.isFinite(c.wakeCap) ? c.wakeCap : 12,
    };
}

function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function listJson(d) {
    try { return fs.readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(d, f))).filter(Boolean); } catch { return []; }
}

/**
 * Who is alive now, from session-register records joined to heartbeats on the
 * cli session id. Owner is the desktop host id when known, else the cli id, so
 * /clear and a resumed fork keep one owner.
 */
function presence(fleetDirs, now = Date.now()) {
    const beats = new Map();
    const out = [];
    for (const fd of fleetDirs) {
        for (const b of listJson(fd)) if (b && typeof b.cliSessionId === 'string') beats.set(b.cliSessionId, b);
    }
    for (const fd of fleetDirs) {
        for (const r of listJson(path.join(fd, 'sessions'))) {
            if (!r || typeof r.sessionId !== 'string') continue;
            const beat = beats.get(r.sessionId) || null;
            const stoppedAt = beat ? Date.parse(beat.stoppedAt) || 0 : 0;
            const refreshed = Date.parse(r.refreshedAt || r.startedAt) || 0;
            const alivePid = pidAlive(r.pid);
            const live = !r.endedAt && (alivePid || now - Math.max(stoppedAt, refreshed) < LIVE_MS);
            let stale = false;
            if (live && alivePid && r.transcriptPath) {
                try {
                    const m = fs.statSync(r.transcriptPath).mtimeMs;
                    // Quiet past the last Stop means mid-turn. With no Stop beat
                    // there is no turn boundary to compare, so nothing is stale.
                    stale = stoppedAt > 0 && m > stoppedAt + STALE_SLACK_MS && now - m > STALE_MS;
                } catch { /* no transcript yet */ }
            }
            out.push({
                owner: validOwner(r.hostId) ? r.hostId : r.sessionId,
                sessionId: r.sessionId, hostId: r.hostId || null, account: r.configDir || null,
                repo: r.repo || (beat && beat.repo) || null, repoName: r.repoName || (beat && beat.repoName) || null,
                branch: (beat && beat.branch) || r.branch || null, cwd: r.cwd || null,
                workerCode: r.workerCode || null, live, stale, stoppedAt,
            });
        }
    }
    return out;
}

function normPath(p) {
    let s = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
    if (process.platform === 'win32') s = s.toLowerCase();
    return s;
}

// True when one normalised cwd is the other or sits inside it, by whole segments.
function sameCheckout(a, b) {
    return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

function overlaps(a, b) {
    if (a === b) return true;
    if (a.startsWith('path:') && b.startsWith('path:')) return a.startsWith(b + '/') || b.startsWith(a + '/');
    return false;
}

const TRUNK = new Set(['main', 'master']);

/**
 * Every pair of distinct live owners whose claims overlap, explicit claims and
 * the implicit branch claim alike. Returns { id, key, owners } per pair.
 */
function findConflicts(st, pres, now = Date.now()) {
    const liveOwners = new Set(pres.filter((p) => p.live).map((p) => p.owner));
    const isLive = (owner, at) => liveOwners.has(owner) || now - (Date.parse(at) || 0) < LIVE_MS;
    const held = [];
    for (const [key, owners] of Object.entries(st.claims)) {
        for (const [owner, c] of Object.entries(owners)) if (isLive(owner, c.at)) held.push({ key, owner });
    }
    for (const p of pres) {
        if (p.live && p.repo && p.branch && !TRUNK.has(p.branch)) {
            held.push({ key: `branch:${normPath(p.repo)}#${p.branch}`, owner: p.owner, cwd: p.cwd ? normPath(p.cwd) : null });
        }
    }
    const pairs = new Map();
    for (let i = 0; i < held.length; i++) {
        for (let j = i + 1; j < held.length; j++) {
            const a = held[i], b = held[j];
            if (a.owner === b.owner || !overlaps(a.key, b.key)) continue;
            // Two sessions in one checkout (a side session in its parent's
            // worktree, or in a subfolder of it) share the branch by design:
            // not a conflict. git refuses one branch in two worktrees, so a
            // nested cwd is almost always this case.
            if (a.cwd && b.cwd && sameCheckout(a.cwd, b.cwd)) continue;
            const owners = [a.owner, b.owner].sort();
            const key = a.key.length <= b.key.length ? a.key : b.key;
            const id = `${key}|${owners.join('|')}`;
            const implicit = a.cwd !== undefined && b.cwd !== undefined;
            if (!pairs.has(id)) pairs.set(id, implicit ? { id, key, owners, implicit } : { id, key, owners });
        }
    }
    return [...pairs.values()];
}

/** Record any new conflict once, then return the refolded state. */
function settle(d, now = Date.now()) {
    let st = fold(d);
    const pres = presence(config(d).fleetDirs, now);
    let added = 0;
    for (const c of findConflicts(st, pres, now)) {
        if (!st.conflicts[c.id]) { append({ type: 'conflict', ...c }, d); added++; }
    }
    if (added) st = fold(d);
    return { st, pres };
}

function readCursor(d, reader) {
    const c = readJson(path.join(d, 'cursors', `${reader}.json`));
    return c && c.gen === GEN && Number.isInteger(c.seq) ? c.seq : 0;
}

const ago = (at, now) => {
    const m = Math.round((now - (Date.parse(at) || now)) / 60000);
    return m < 60 ? `${m}m` : m < 2880 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};
const short = (id) => (typeof id === 'string' ? id.replace(/^local_/, '').slice(0, 8) : '?');
const keyLabel = (k) => k.replace(/^branch:.*[\\/]([^\\/]+)[\\/]\.git#/, 'branch:$1#');

function rankOf(s, acks) {
    if (acks[s.seq]) return 6;
    if (s.held || s.blockedOn === 'brain') return 2;
    if (s.blocked || s.ask || s.state === 'blocked') return 3;
    if (s.state === 'done-unverified') return 4;
    return 6;
}

/** Ranked items: conflicts, session statuses and stale live sessions. */
function items(st, pres, now) {
    const out = [];
    // A recorded conflict shows only while both owners still hold the key, so
    // it settles by itself once one of them ends or releases.
    const current = new Set(findConflicts(st, pres, now).map((c) => c.id));
    for (const c of Object.values(st.conflicts)) {
        if (c.acked || !current.has(c.id)) continue;
        out.push({ rank: c.implicit ? 3 : 1, seq: c.seq, text: `conflict ${keyLabel(c.key)} owners ${c.owners.join(',')} ack: ack ${c.seq}` });
    }
    const presBy = new Map(pres.map((p) => [p.owner, p]));
    for (const s of Object.values(st.sessions)) {
        const rank = rankOf(s, st.acks);
        const p = presBy.get(s.owner);
        if (p && !p.live && rank >= 4) continue;
        if (s.state === 'done' && rank === 6) continue;
        const who = rank <= 3 ? s.owner : short(s.owner);
        const where = s.repoName || (p && p.repoName) ? `${s.repoName || p.repoName}@${s.branch || (p && p.branch) || '-'}` : '';
        const bits = [who, where, s.state || '', s.blockedOn ? `on:${s.blockedOn}` : '',
            s.ask ? `ask:"${s.ask}"` : '', s.recap ? `"${s.recap}"` : '', s.next ? `next:"${s.next}"` : '',
            `${ago(s.at, now)} #${s.seq}`].filter(Boolean);
        out.push({ rank, seq: s.seq, text: bits.join(' ') });
    }
    for (const p of pres) {
        if (!p.stale) continue;
        out.push({ rank: 5, seq: null, text: `stale ${p.owner} ${p.repoName || ''}@${p.branch || '-'} mid-turn, transcript quiet 30m+` });
    }
    return out.sort((a, b) => a.rank - b.rank || (b.seq || 0) - (a.seq || 0));
}

/**
 * The digest. Items newer than the reader's cursor (or all with --all), ranked,
 * cut to the token budget except ranks 1-2, which always print. The cursor
 * moves only past what was printed: to one before the oldest dropped seq.
 */
function digest({ d = dir(), reader = null, since = null, all = false, budget = 1500, peek = false, now = Date.now() } = {}) {
    const { st, pres } = settle(d, now);
    const cursor = since != null ? since : reader ? readCursor(d, reader) : 0;
    const pool = items(st, pres, now).filter((it) => all || it.seq == null || it.seq > cursor);
    const live = pres.filter((p) => p.live).length;
    const head = `fleet-ledger since=${all ? 0 : cursor} upto=${st.maxSeq} live=${live} sessions=${Object.keys(st.sessions).length}`;
    const lines = [head];
    let tokens = Math.ceil(head.length / 4);
    const dropped = [];
    for (const it of pool) {
        const text = fit(`[R${it.rank}] ${it.text}`);
        const t = Math.ceil((text.length + 1) / 4);
        if (it.rank > 2 && tokens + t > budget) { dropped.push(it); continue; }
        lines.push(text);
        tokens += t;
    }
    const lastWake = st.wakes[st.wakes.length - 1];
    const brainCursor = readCursor(d, 'brain');
    const unread = st.wakes.filter((w) => w.upto > brainCursor).length;
    const open = items(st, pres, now).filter((it) => it.rank <= 3 && it.seq != null && it.seq <= cursor).length;
    lines.push(`-- dropped=${dropped.length} open-older=${open} wakes-unread=${unread}${lastWake ? ` last-wake=${ago(lastWake.at, now)}` : ''}`);
    const text = lines.join('\n');
    const withSeq = dropped.filter((x) => x.seq != null).map((x) => x.seq);
    const next = withSeq.length ? Math.min(...withSeq) - 1 : st.maxSeq;
    const newCursor = Math.max(cursor, next);
    if (reader && !peek) {
        writeJson(path.join(d, 'cursors', `${reader}.json`), { gen: GEN, seq: newCursor, at: new Date(now).toISOString() });
        try { fold(d, { writeSnapshot: true }); } catch { /* cache */ }
    }
    try {
        fs.appendFileSync(path.join(d, 'digest-cost.jsonl'), JSON.stringify({
            at: new Date(now).toISOString(), reader, since: cursor, chars: text.length,
            tokens: Math.ceil(text.length / 4), lines: lines.length, dropped: dropped.length,
        }) + '\n');
    } catch { /* a measurement */ }
    return { text, cursor: newCursor, tokens: Math.ceil(text.length / 4), dropped: dropped.length, items: pool };
}

/**
 * Wake the coordinator by brain-mail when rank 1-2 items are newer than its
 * cursor. The wake event is appended only after the mail is on disk, so a
 * failed send never suppresses the next try. An unread wake holds further
 * wakes for wakeTtlMin, then re-sends. At most wakeCap wakes a UTC day.
 */
function wakeCheck({ d = dir(), now = Date.now() } = {}) {
    const cfg = config(d);
    if (!cfg.wakeMailbox) return { woke: false, line: 'ledger: no wakeMailbox configured' };
    const { withLedgerLock } = require('./ledger-lock');
    fs.mkdirSync(d, { recursive: true });
    return withLedgerLock(path.join(d, 'wake'), () => {
        const { st, pres } = settle(d, now);
        const cursor = readCursor(d, 'brain');
        const pending = items(st, pres, now).filter((it) => it.rank <= 2 && it.seq > cursor);
        if (!pending.length) return { woke: false, line: 'ledger: nothing for the brain' };
        const last = st.wakes[st.wakes.length - 1];
        if (last && cursor < last.upto && now - (Date.parse(last.at) || 0) < cfg.wakeTtlMin * 60000) {
            return { woke: false, line: `ledger: wake ${ago(last.at, now)} old still unread` };
        }
        const day = new Date(now).toISOString().slice(0, 10);
        if (st.wakes.filter((w) => String(w.at).startsWith(day)).length >= cfg.wakeCap) {
            return { woke: false, line: `ledger: wake cap ${cfg.wakeCap} reached today` };
        }
        const upto = Math.max(...pending.map((p) => p.seq));
        const iso = new Date(now).toISOString();
        const id = `${iso.replace(/[:.]/g, '-')}-fleet-ledger`;
        const body = `from: fleet-ledger\nsent: ${iso}\n\n${pending.length} fleet item(s) need the brain:\n`
            + pending.slice(0, 3).map((p) => fit(`[R${p.rank}] ${p.text}`)).join('\n')
            + `\nRead: node ${JSON.stringify(__filename)} digest --reader brain\n`;
        fs.mkdirSync(cfg.wakeMailbox, { recursive: true });
        const file = path.join(cfg.wakeMailbox, id + '.md');
        const tmp = path.join(cfg.wakeMailbox, `${id}.${process.pid}.tmp`);
        fs.writeFileSync(tmp, body);
        fs.renameSync(tmp, file);
        append({ type: 'wake', upto, n: pending.length, file, at: iso }, d);
        return { woke: true, line: `ledger: woke the brain, ${pending.length} item(s) up to #${upto}` };
    });
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
    const o = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) { o._.push(a); continue; }
        const k = a.slice(2);
        const v = argv[i + 1];
        if (v === undefined || v.startsWith('--')) o[k] = true;
        else { o[k] = v; i++; }
    }
    return o;
}

function selfOwner(o) {
    if (typeof o.as === 'string') return o.as;
    const h = process.env.CLAUDE_CODE_HOST_SESSION_ID;
    if (validOwner(h)) return h;
    return process.env.CLAUDE_CODE_SESSION_ID || null;
}

function ownerFields(id) {
    return HOST.test(id) ? { hostId: id } : { sessionId: id };
}

const USAGE = 'usage: fleet-ledger.js digest|status|claim|release|ack|wake-check [options]\n'
    + 'See the header of this file or docs/fleet-ledger.md.\n';

function cli(argv, out = process.stdout, err = process.stderr) {
    const o = parseArgs(argv);
    const verb = o._[0];
    const d = dir();
    const str = (v) => (typeof v === 'string' ? v : undefined);
    if (verb === 'digest') {
        const r = digest({
            d, reader: str(o.reader) || null, since: o.since != null ? Number(o.since) : null,
            all: !!o.all, budget: o.budget ? Number(o.budget) : 1500, peek: !!o.peek,
        });
        out.write(o.json ? JSON.stringify(r) + '\n' : r.text + '\n');
        return 0;
    }
    if (verb === 'wake-check') {
        out.write(wakeCheck({ d }).line + '\n');
        return 0;
    }
    if (verb === 'ack') {
        const target = Number(o._[1]);
        if (!Number.isInteger(target) || target < 1 || (!o.acted && !o.ignored)) { err.write(USAGE); return 1; }
        return append({ type: 'ack', target, acted: !!o.acted, note: str(o.note) || null }, d) ? 0 : 1;
    }
    const me = selfOwner(o);
    if (!validOwner(me)) { err.write('fleet-ledger: no session id (set --as local_<uuid> or a cli uuid)\n'); return 1; }
    if (verb === 'status') {
        if (o.state && !STATES.has(o.state)) { err.write(`fleet-ledger: --state is one of ${[...STATES].join('|')}\n`); return 1; }
        const ev = { type: 'status', ...ownerFields(me), source: 'cli' };
        if (o.state) ev.state = o.state;
        for (const k of ['recap', 'next', 'evidence', 'ask']) if (str(o[k]) !== undefined) ev[k] = o[k];
        if (str(o['blocked-on'])) { ev.blockedOn = o['blocked-on']; ev.blocked = true; }
        if (o.unblock) { ev.blockedOn = null; ev.blocked = false; ev.ask = null; ev.held = false; }
        if (str(o.repo)) ev.repoName = o.repo;
        if (str(o.branch)) ev.branch = o.branch;
        return append(ev, d) ? 0 : 1;
    }
    if (verb === 'claim') {
        const keys = [];
        if (str(o.paths)) for (const p of o.paths.split(',').filter(Boolean)) keys.push('path:' + normPath(p));
        if (str(o.topic)) keys.push('topic:' + o.topic.trim().toLowerCase());
        if (!keys.length) { err.write(USAGE); return 1; }
        const now = Date.now();
        const st = fold(d);
        const pres = presence(config(d).fleetDirs, now);
        const liveOwners = new Set(pres.filter((p) => p.live).map((p) => p.owner));
        const holders = [];
        for (const [k, owners] of Object.entries(st.claims)) {
            if (!keys.some((mine) => overlaps(mine, k))) continue;
            for (const [owner, c] of Object.entries(owners)) {
                if (owner !== me && (liveOwners.has(owner) || now - (Date.parse(c.at) || 0) < LIVE_MS)) holders.push({ k, owner });
            }
        }
        if (holders.length && !o.force) {
            err.write(holders.map((h) => `claimed: ${h.k} by ${h.owner}`).join('\n') + '\n'
                + 'Coordinate with that session, or pass --force to record the overlap as a conflict.\n');
            return 3;
        }
        if (!append({ type: 'claim', ...ownerFields(me), keys }, d)) return 1;
        for (const h of holders) {
            const owners = [me, h.owner].sort();
            for (const mine of keys.filter((k) => overlaps(k, h.k))) {
                // The same id findConflicts gives the pair: the shorter key.
                const key = mine.length <= h.k.length ? mine : h.k;
                append({ type: 'conflict', id: `${key}|${owners.join('|')}`, key, owners }, d);
            }
        }
        return 0;
    }
    if (verb === 'release') {
        const ev = { type: 'release', ...ownerFields(me) };
        if (o.all) ev.all = true;
        else if (str(o.key)) ev.keys = [o.key];
        else { err.write(USAGE); return 1; }
        return append(ev, d) ? 0 : 1;
    }
    err.write(USAGE);
    return 1;
}

module.exports = {
    dir, append, fold, apply, presence, findConflicts, digest, wakeCheck, config, items, cli,
    validOwner, normPath, overlaps, HOST, UUID,
};

if (require.main === module) {
    let code = 1;
    try { code = cli(process.argv.slice(2)); } catch (e) {
        process.stderr.write(`fleet-ledger: ${e && e.message ? e.message : e}\n`);
        code = 1;
    }
    process.exitCode = code;
}
