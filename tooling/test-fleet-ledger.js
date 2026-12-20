#!/usr/bin/env node
'use strict';
/**
 * test-fleet-ledger.js - the fleet ledger's fold, ranking, budget, cursor,
 * claims and wake policy (plugins/autodev-core/scripts/fleet-ledger.js).
 *
 * Every case runs in a private ledger dir and a private fleet dir, so the
 * operator's ledger is never read or written.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'fleet-ledger.js');
const L = require(SCRIPT);

let fails = 0;
function check(name, cond, detail) {
    if (cond) console.log(`  ok   ${name}`);
    else { fails++; console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ledger-test-'));
let n = 0;
function fresh() {
    n += 1;
    const d = path.join(root, `case-${n}`);
    const fleet = path.join(d, 'fleet');
    fs.mkdirSync(path.join(fleet, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ fleetDirs: [fleet] }));
    return { d, fleet };
}
const id = (k) => `${String(k).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`;
const host = (k) => `local_${id(k)}`;
const lines = (d) => { try { return fs.readFileSync(path.join(d, 'events.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };

function cli(args, env) {
    return spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: 'utf8', timeout: 20000,
        env: Object.assign({}, process.env, { CLAUDE_CODE_HOST_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '' }, env),
    });
}

// ---- append and fold
{
    const { d } = fresh();
    check('append writes one line', L.append({ type: 'status', sessionId: id(1), state: 'working', recap: 'a' }, d) && lines(d).length === 1);
    L.append({ type: 'status', sessionId: id(1), recap: 'x'.repeat(1000) }, d);
    const ev = JSON.parse(lines(d)[1]);
    check('long text is clipped to its field cap', ev.recap.length === 240 && ev.recap.endsWith('~'));
    check('an oversized line is refused, not truncated', L.append({ type: 'status', sessionId: id(1), blob: 'y'.repeat(5000) }, d) === false && lines(d).length === 2);
    check('append never throws on an unwritable dir', L.append({ type: 'status' }, path.join(d, 'events.jsonl', 'sub')) === false);
    const st = L.fold(d);
    check('fold keeps the latest status and the earlier state', st.sessions[id(1)].state === 'working' && st.sessions[id(1)].recap.length === 240 && st.maxSeq === 2);
}
{
    const { d } = fresh();
    L.append({ type: 'status', sessionId: id(1), state: 'idle' }, d);
    fs.appendFileSync(path.join(d, 'events.jsonl'), 'not json\n');
    L.append({ type: 'status', sessionId: id(2), state: 'idle' }, d);
    fs.appendFileSync(path.join(d, 'events.jsonl'), '{"type":"status","sessionId":"' + id(3));
    const st = L.fold(d);
    check('a malformed line still takes a seq', st.sessions[id(2)].seq === 3);
    check('a partial last line is left for the next fold', !st.sessions[id(3)] && st.maxSeq === 3);
}
{
    const { d } = fresh();
    L.append({ type: 'status', sessionId: id(1), state: 'idle' }, d);
    L.fold(d, { writeSnapshot: true });
    L.append({ type: 'status', sessionId: id(2), state: 'working' }, d);
    const a = L.fold(d);
    check('fold from a snapshot sees later lines', a.sessions[id(1)] && a.sessions[id(2)] && a.maxSeq === 2);
    fs.writeFileSync(path.join(d, 'snapshot.json'), JSON.stringify({ gen: 0, bytes: 999999, lines: 9, state: { sessions: {} } }));
    const b = L.fold(d);
    check('a snapshot past the end of the log is rebuilt from zero', b.sessions[id(1)] && b.maxSeq === 2);
    fs.writeFileSync(path.join(d, 'snapshot.json'), '{broken');
    check('a malformed snapshot is rebuilt from zero', L.fold(d).maxSeq === 2);
    fs.writeFileSync(path.join(d, 'snapshot.json'), JSON.stringify({ gen: 0, bytes: 5, lines: 1, state: { sessions: {} } }));
    check('a snapshot not on a line boundary is rebuilt', Object.keys(L.fold(d).sessions).length === 2);
    // A snapshot on a real line boundary whose state has the wrong shape is rebuilt, and the digest still runs.
    const first = Buffer.byteLength(lines(d)[0]) + 1;
    const bad = [
        ['a string state', 'x'],
        ['a state with no claims', { sessions: {} }],
        ['an array of wakes that is an object', { sessions: {}, claims: {}, conflicts: {}, wakes: {}, acks: {}, maxSeq: 1 }],
        ['a null session', { sessions: { [id(9)]: null }, claims: {}, conflicts: {}, wakes: [], acks: {}, maxSeq: 1 }],
        ['a null claim holder', { sessions: {}, claims: { k: { o: null } }, conflicts: {}, wakes: [], acks: {}, maxSeq: 1 }],
        ['a maxSeq that is text', { sessions: {}, claims: {}, conflicts: {}, wakes: [], acks: {}, maxSeq: 'x' }],
    ];
    for (const [what, state] of bad) {
        fs.writeFileSync(path.join(d, 'snapshot.json'), JSON.stringify({ gen: 0, bytes: first, lines: 1, state }));
        let st = null;
        let err = null;
        try { st = L.fold(d); L.digest({ d, all: true, peek: true }); } catch (e) { err = e; }
        check(`a snapshot with ${what} is rebuilt from zero`, !err && st && Object.keys(st.sessions).length === 2 && st.maxSeq === 2, err ? err.stack.split('\n').slice(0, 2).join(' | ') : JSON.stringify(st && st.sessions));
    }
}
{
    const { d } = fresh();
    L.append({ type: 'status', hostId: host(1), sessionId: id(1), state: 'working' }, d);
    L.append({ type: 'status', hostId: host(1), sessionId: id(9), state: 'idle' }, d);
    const st = L.fold(d);
    check('the host id is the owner across a cli id change', Object.keys(st.sessions).length === 1 && st.sessions[host(1)].state === 'idle');
    L.append({ type: 'status', sessionId: 'worker-cli', state: 'idle' }, d);
    check('a fixture id owns nothing', Object.keys(L.fold(d).sessions).length === 1);
}

// ---- two sessions folding at once
{
    // Real processes, one held at a chosen point by a preload, so the interleaving is the same every run.
    // "read" holds it after its last fold read the log and before it publishes, "publish" at the rename itself.
    const preload = path.join(root, 'pause.js');
    fs.writeFileSync(preload, `
const fs = require('fs');
const path = require('path');
const at = process.env.FLEET_LEDGER_PAUSE;
const mark = (n) => path.join(process.env.AUTODEV_LEDGER_DIR, n);
const cell = new Int32Array(new SharedArrayBuffer(4));
let armed = false;
let held = false;
function hold() {
    if (held) return;
    held = true;
    fs.writeFileSync(mark('paused'), '');
    const end = Date.now() + 30000;
    while (!fs.existsSync(mark('go')) && Date.now() < end) Atomics.wait(cell, 0, 0, 5);
}
const rename = fs.renameSync;
fs.renameSync = function (from, to) {
    if (at === 'publish' && path.basename(String(to)) === 'snapshot.json') hold();
    const r = rename.apply(this, arguments);
    // The cursor moves just before the fold that writes the snapshot.
    if (path.basename(path.dirname(String(to))) === 'cursors') armed = true;
    return r;
};
const close = fs.closeSync;
fs.closeSync = function (fd) {
    const r = close.apply(this, arguments);
    if (at === 'read' && armed) hold();
    return r;
};
process.on('exit', (code) => { fs.writeFileSync(mark('exited'), String(code)); });
`);
    const cell = new Int32Array(new SharedArrayBuffer(4));
    const until = (file) => {
        const end = Date.now() + 30000;
        while (!fs.existsSync(file) && Date.now() < end) Atomics.wait(cell, 0, 0, 5);
        return fs.existsSync(file);
    };
    const snapOf = (d) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'snapshot.json'), 'utf8')); } catch { return null; } };
    /** The state the log alone gives, with no snapshot to start from. */
    const fromZero = (d) => {
        const c = fresh().d;
        fs.copyFileSync(path.join(d, 'events.jsonl'), path.join(c, 'events.jsonl'));
        return L.fold(c);
    };
    const same = (d) => JSON.stringify(L.fold(d)) === JSON.stringify(fromZero(d));
    /** Session A digests and stops at the point named, "during" runs, then A finishes. */
    const race = (at, d, during) => {
        for (const m of ['paused', 'go', 'exited']) fs.rmSync(path.join(d, m), { force: true });
        const a = spawn(process.execPath, ['--require', preload, SCRIPT, 'digest', '--reader', 'a'], {
            stdio: 'ignore', windowsHide: true,
            env: { ...process.env, AUTODEV_LEDGER_DIR: d, FLEET_LEDGER_PAUSE: at },
        });
        a.unref();
        const paused = until(path.join(d, 'paused'));
        const out = during();
        fs.writeFileSync(path.join(d, 'go'), '');
        const done = until(path.join(d, 'exited'));
        return { paused, out, code: done ? fs.readFileSync(path.join(d, 'exited'), 'utf8') : 'never exited' };
    };
    const add = (d, from, to) => { for (let i = from; i <= to; i++) L.append({ type: 'status', sessionId: id(i), state: 'working', recap: `r${i}` }, d); };

    const { d } = fresh();
    add(d, 1, 5);
    const r1 = race('read', d, () => {
        add(d, 6, 10);
        const b = cli(['digest', '--reader', 'b'], { AUTODEV_LEDGER_DIR: d });
        return { status: b.status, lines: (snapOf(d) || {}).lines };
    });
    check('control: A was held mid-fold while B published 10 lines', r1.paused && r1.out.status === 0 && r1.out.lines === 10 && r1.code === '0', JSON.stringify(r1));
    check('an older fold never replaces a newer snapshot', (snapOf(d) || {}).lines === 10, `snapshot went from 10 lines back to ${(snapOf(d) || {}).lines}`);
    check('no event is lost when two sessions fold at once', same(d) && Object.keys(L.fold(d).sessions).length === 10);

    const { d: d2 } = fresh();
    add(d2, 1, 5);
    const r2 = race('publish', d2, () => {
        add(d2, 6, 10);
        const t0 = Date.now();
        const b = cli(['digest', '--reader', 'b'], { AUTODEV_LEDGER_DIR: d2 });
        return { status: b.status, all: /sessions=10/.test(b.stdout), err: b.stderr, ms: Date.now() - t0 };
    });
    check('a digest while another session holds the snapshot still prints every session', r2.paused && r2.out.status === 0 && r2.out.all && r2.out.err === '' && r2.code === '0', JSON.stringify(r2));
    check('no event is lost when the second snapshot write is skipped', same(d2) && Object.keys(L.fold(d2).sessions).length === 10);

    // The lock of a session that died holding it is reclaimed by the next digest.
    const gone = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
    const lock = path.join(d2, 'snapshot.json.write-lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: gone, start: new Date().toISOString(), token: 'dead' }));
    const r3 = cli(['digest', '--reader', 'c'], { AUTODEV_LEDGER_DIR: d2 });
    check('a dead holder never stops the snapshot from moving on', r3.status === 0 && (snapOf(d2) || {}).lines === 10 && !fs.existsSync(lock), JSON.stringify({ status: r3.status, lines: (snapOf(d2) || {}).lines, err: r3.stderr }));

    // A live holder leaves the snapshot alone, and an append never looks at the lock.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, start: new Date(Date.now() - process.uptime() * 1000).toISOString(), token: 'live' }));
    add(d2, 11, 11);
    const r4 = cli(['digest', '--reader', 'd'], { AUTODEV_LEDGER_DIR: d2 });
    check('a live holder costs the next digest its cache write and nothing else', r4.status === 0 && /sessions=11/.test(r4.stdout) && (snapOf(d2) || {}).lines === 10 && fs.existsSync(lock), JSON.stringify({ status: r4.status, lines: (snapOf(d2) || {}).lines }));
    fs.rmSync(lock, { force: true });
    fs.writeFileSync(path.join(d2, 'snapshot.json'), JSON.stringify({ gen: 0, bytes: 999999, lines: 999, state: { sessions: {} } }));
    L.fold(d2, { writeSnapshot: true });
    check('a snapshot past the end of the log is replaced, not kept as newer', (snapOf(d2) || {}).lines === 11, JSON.stringify((snapOf(d2) || {}).lines));

    const hookPath = spawnSync(process.execPath, ['-e', `
        const L = require(process.argv[1]);
        const ok = L.append({ type: 'status', sessionId: process.argv[2], state: 'idle' }, process.argv[3]);
        console.log(ok, Object.keys(require.cache).some((f) => /ledger-lock/.test(f)));
    `, SCRIPT, id(12), d2], { encoding: 'utf8', windowsHide: true });
    check('an append, all a hook does, never loads the lock', hookPath.stdout.trim() === 'true false', hookPath.stdout + hookPath.stderr);
}

// ---- ranking, budget, cursor
{
    const { d } = fresh();
    L.append({ type: 'status', sessionId: id(1), state: 'working', recap: 'plain work' }, d);
    L.append({ type: 'status', sessionId: id(2), state: 'blocked', blocked: true, blockedOn: 'operator', ask: 'Merge?' }, d);
    L.append({ type: 'status', sessionId: id(3), state: 'blocked', held: true, blockedOn: 'brain', ask: 'held' }, d);
    L.append({ type: 'status', sessionId: id(4), state: 'done-unverified', recap: 'shipped' }, d);
    const r = L.digest({ d, all: true, peek: true });
    const body = r.text.split('\n').slice(1, -1);
    check('ranks print in order R2, R3, R4, R6', /^\[R2\]/.test(body[0]) && /^\[R3\]/.test(body[1]) && /^\[R4\]/.test(body[2]) && /^\[R6\]/.test(body[3]), r.text);
    check('ranks 1-3 print the full owner id', body[0].includes(id(3)) && body[1].includes(id(2)));
    check('the footer counts dropped and open items', /^-- dropped=0 open-older=0 wakes-unread=0/.test(r.text.split('\n').pop()));
    check('a digest logs its cost', lines(d).length === 4 && fs.readFileSync(path.join(d, 'digest-cost.jsonl'), 'utf8').trim().split('\n').length === 1);
}
{
    const { d } = fresh();
    for (let i = 1; i <= 40; i++) L.append({ type: 'status', sessionId: id(i), state: 'working', recap: `recap ${i} ${'z'.repeat(150)}` }, d);
    L.append({ type: 'status', sessionId: id(99), held: true, blockedOn: 'brain', ask: 'held ask' }, d);
    const r = L.digest({ d, reader: 'brain', budget: 120 });
    check('the budget drops rank 3+ items', r.dropped > 30 && r.tokens <= 200, `tokens=${r.tokens} dropped=${r.dropped}`);
    check('rank 2 always prints under any budget', /\[R2\].*held ask/.test(r.text));
    const cur = JSON.parse(fs.readFileSync(path.join(d, 'cursors', 'brain.json'), 'utf8')).seq;
    const minDropped = Math.min(...r.items.filter((x) => !new RegExp('#' + x.seq + '\\b').test(r.text)).map((x) => x.seq));
    check('the cursor stops before the oldest dropped item', cur === minDropped - 1, `cursor=${cur} minDropped=${minDropped}`);
    const r2 = L.digest({ d, reader: 'brain', budget: 100000 });
    const droppedSeqs = r.items.filter((x) => !new RegExp('#' + x.seq + '\\b').test(r.text)).map((x) => x.seq);
    check('the next read picks up what was dropped', droppedSeqs.length === r.dropped && droppedSeqs.every((q) => new RegExp('#' + q + '\\b').test(r2.text)), r2.text.slice(0, 300));
    const r3 = L.digest({ d, reader: 'brain' });
    check('a read with nothing new prints only head and footer', r3.text.split('\n').length === 2, r3.text);
    check('a peek never moves the cursor', (() => {
        L.append({ type: 'status', sessionId: id(5), state: 'blocked', ask: 'new' }, d);
        L.digest({ d, reader: 'brain', peek: true });
        return /ask:"new"/.test(L.digest({ d, reader: 'brain', peek: true }).text);
    })());
}
{
    const { d } = fresh();
    L.append({ type: 'status', sessionId: id(1), state: 'blocked', ask: 'q' }, d);
    L.append({ type: 'ack', target: 1, acted: true }, d);
    const r = L.digest({ d, all: true, peek: true });
    check('an acked status drops to rank 6', /\[R6\]/.test(r.text) && !/\[R3\]/.test(r.text), r.text);
}

// ---- presence and conflicts
{
    const { d, fleet } = fresh();
    const now = Date.now();
    const rec = (k, branch, extra) => fs.writeFileSync(path.join(fleet, 'sessions', `${k}.json`), JSON.stringify(Object.assign({
        sessionId: id(k), hostId: host(k), pid: 0, startedAt: new Date(now).toISOString(),
        refreshedAt: new Date(now).toISOString(), repo: '/r/.git', repoName: 'r', branch,
    }, extra || {})));
    rec(1, 'feat/x');
    rec(2, 'feat/x');
    rec(3, 'main');
    rec(4, 'main');
    rec(5, 'feat/x', { endedAt: new Date(now).toISOString() });
    const pres = L.presence([fleet], now);
    check('presence marks recent records live and ended ones not', pres.filter((p) => p.live).length === 4);
    const r = L.digest({ d, all: true, peek: true, now });
    const conflicts = r.text.split('\n').filter((l) => l.includes('conflict '));
    check('two live sessions on one branch are one rank-3 conflict, never rank 1',
        conflicts.length === 1 && conflicts[0].startsWith('[R3]') && conflicts[0].includes('feat/x'), r.text);
    check('sessions on main are no conflict', !r.text.includes('#main'));
    L.digest({ d, all: true, peek: true, now });
    check('a conflict is recorded once', lines(d).filter((l) => l.includes('"type":"conflict"')).length === 1);
    const seq = lines(d).findIndex((l) => l.includes('"type":"conflict"')) + 1;
    L.append({ type: 'ack', target: seq, acted: false }, d);
    check('an acked conflict leaves the digest', !L.digest({ d, all: true, peek: true, now }).text.includes('conflict '));
}
{
    // A side session in its parent's checkout shares the branch by design.
    const { d, fleet } = fresh();
    const now = Date.now();
    const rec = (k, cwd) => fs.writeFileSync(path.join(fleet, 'sessions', `${k}.json`), JSON.stringify({
        sessionId: id(k), hostId: host(k), pid: 0, startedAt: new Date(now).toISOString(),
        refreshedAt: new Date(now).toISOString(), repo: '/r/.git', repoName: 'r', branch: 'feat/y', cwd,
    }));
    rec(1, '/r/wt/a');
    rec(2, '/r/wt/a/');
    check('two sessions in one checkout are no conflict', !L.digest({ d, all: true, peek: true, now }).text.includes('conflict '));
    check('the same-cwd pair records no conflict event', !lines(d).some((l) => l.includes('"type":"conflict"')));
    rec(2, '/r/wt/a/plugins/core');
    check('a session in a subfolder of the checkout is no conflict', !L.digest({ d, all: true, peek: true, now }).text.includes('conflict '));
    rec(2, '/r/wt/ab');
    check('a sibling folder sharing a name prefix is still a conflict', L.digest({ d, all: true, peek: true, now }).text.includes('conflict '));
}
{
    // A recorded conflict settles once fewer than two owners still hold the key.
    const { d, fleet } = fresh();
    const now = Date.now();
    const rec = (k, extra) => fs.writeFileSync(path.join(fleet, 'sessions', `${k}.json`), JSON.stringify(Object.assign({
        sessionId: id(k), hostId: host(k), pid: 0, startedAt: new Date(now).toISOString(),
        refreshedAt: new Date(now).toISOString(), repo: '/r/.git', repoName: 'r', branch: 'feat/z', cwd: `/w${k}`,
    }, extra || {})));
    rec(1);
    rec(2);
    check('a branch pair in two checkouts shows', L.digest({ d, all: true, peek: true, now }).text.includes('conflict '));
    rec(2, { endedAt: new Date(now).toISOString() });
    check('an ended owner settles the conflict without an ack', !L.digest({ d, all: true, peek: true, now }).text.includes('conflict '));
}
{
    // Branch keys from two spellings of one repo path are one key.
    const now = Date.now();
    const pres = [
        { owner: host(1), live: true, repo: '/r/x/.git', branch: 'b', cwd: '/w1' },
        { owner: host(2), live: true, repo: '/r/x/.git/', branch: 'b', cwd: '/w2' },
    ];
    const c = L.findConflicts({ claims: {} }, pres, now);
    check('the repo in a branch key is normalised', c.length === 1 && c[0].implicit === true, JSON.stringify(c));
}
{
    // A nested --force claim records the id the scan gives the pair: one conflict.
    const { d } = fresh();
    const env = { AUTODEV_LEDGER_DIR: d };
    cli(['claim', '--paths', 'src/a/b.js', '--as', host(1)], env);
    cli(['claim', '--paths', 'src/a', '--as', host(2), '--force'], env);
    L.digest({ d, all: true, peek: true });
    const ids = lines(d).filter((l) => l.includes('"type":"conflict"'));
    check('a nested forced claim logs one conflict, not two', ids.length === 1, ids.join('\n'));
    // The other direction: the holder has the shorter key, the forced claim the longer one.
    const { d: d2 } = fresh();
    const env2 = { AUTODEV_LEDGER_DIR: d2 };
    cli(['claim', '--paths', 'src/a', '--as', host(1)], env2);
    cli(['claim', '--paths', 'src/a/b.js', '--as', host(2), '--force'], env2);
    L.digest({ d: d2, all: true, peek: true });
    const ev2 = lines(d2).filter((l) => l.includes('"type":"conflict"')).map((l) => JSON.parse(l));
    check('a forced longer claim records the shorter key', ev2.length === 1 && !String(ev2[0].id).includes('b.js'), JSON.stringify(ev2));
}
{
    // The recap-only wrap_up the hold demands keeps the hold at rank 2.
    const { d } = fresh();
    L.append({ type: 'status', source: 'held-ask', sessionId: id(1), state: 'blocked', blocked: true, held: true, blockedOn: 'brain', ask: 'held while away: ship it?' }, d);
    L.append({ type: 'status', source: 'wrap_up', sessionId: id(1), state: 'idle', recap: 'decided: shipped', ask: null, blocked: false, blockedOn: null, held: false }, d);
    const t = L.digest({ d, all: true, peek: true }).text;
    check('a recap-only wrap_up keeps the held ask at rank 2', /\[R2\].*ship it\?/.test(t) && t.includes('decided: shipped'), t);
    L.append({ type: 'ack', target: 1, acted: true }, d);
    L.append({ type: 'status', source: 'wrap_up', sessionId: id(1), state: 'idle', recap: 'next turn', ask: null, blocked: false, blockedOn: null, held: false }, d);
    const t2 = L.digest({ d, all: true, peek: true }).text;
    check('after a Brain ack the next wrap_up replaces the hold', !/\[R2\]/.test(t2) && t2.includes('next turn'), t2);
    check('after a Brain ack the held question is gone', !t2.includes('ship it?'), t2);
    // A wrap_up that carries its own ask or block replaces the hold.
    const held = (dir) => L.append({ type: 'status', source: 'held-ask', sessionId: id(1), state: 'blocked', blocked: true, held: true, blockedOn: 'brain', ask: 'held while away: ship it?' }, dir);
    const { d: d3 } = fresh();
    held(d3);
    L.append({ type: 'status', source: 'wrap_up', sessionId: id(1), state: 'idle', recap: 'r', ask: 'which colour?', blocked: false, blockedOn: null, held: false }, d3);
    const t3 = L.digest({ d: d3, all: true, peek: true }).text;
    check('a wrap_up with a new ask replaces the hold', t3.includes('which colour?') && !t3.includes('ship it?'), t3);
    const { d: d4 } = fresh();
    held(d4);
    L.append({ type: 'status', source: 'wrap_up', sessionId: id(1), state: 'blocked', recap: 'stuck on a login', ask: null, blocked: true, blockedOn: null, held: false }, d4);
    const t4 = L.digest({ d: d4, all: true, peek: true }).text;
    check('a blocked wrap_up replaces the hold', /\[R3\]/.test(t4) && !t4.includes('ship it?'), t4);
    const { d: d2 } = fresh();
    L.append({ type: 'status', source: 'held-ask', sessionId: id(1), state: 'blocked', blocked: true, held: true, blockedOn: 'brain', ask: 'q' }, d2);
    L.append({ type: 'status', source: 'cli', sessionId: id(1), state: 'working', ask: null, blocked: false, blockedOn: null, held: false }, d2);
    check('a CLI status replaces the hold', !/\[R2\]/.test(L.digest({ d: d2, all: true, peek: true }).text));
}
{
    // A branch-only conflict never wakes the Brain.
    const { d, fleet } = fresh();
    const box = path.join(d, 'mail');
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ fleetDirs: [fleet], wakeMailbox: box, wakeTtlMin: 45, wakeCap: 4 }));
    const now = Date.now();
    for (const k of [1, 2]) {
        fs.writeFileSync(path.join(fleet, 'sessions', `${k}.json`), JSON.stringify({
            sessionId: id(k), hostId: host(k), pid: 0, startedAt: new Date(now).toISOString(),
            refreshedAt: new Date(now).toISOString(), repo: '/r/.git', repoName: 'r', branch: 'feat/w', cwd: `/w${k}`,
        }));
    }
    check('a branch-only conflict does not wake the Brain', L.wakeCheck({ d, now }).woke === false);
}
{
    // No Stop beat means no turn boundary, so nothing is stale.
    const { d, fleet } = fresh();
    const now = Date.now();
    const tp = path.join(d, 't.jsonl');
    fs.writeFileSync(tp, '{}');
    const m = now - 3600e3;
    fs.utimesSync(tp, m / 1000, m / 1000);
    fs.writeFileSync(path.join(fleet, 'sessions', '1.json'), JSON.stringify({
        sessionId: id(1), hostId: host(1), pid: process.pid, startedAt: new Date(now).toISOString(),
        refreshedAt: new Date(now).toISOString(), transcriptPath: tp,
    }));
    check('a live session with no Stop beat is not stale', L.presence([fleet], now).every((p) => !p.stale));
    fs.writeFileSync(path.join(fleet, 'beat.json'), JSON.stringify({ cliSessionId: id(1), stoppedAt: new Date(m - 60e3).toISOString() }));
    check('a write inside the slack after Stop is not stale', L.presence([fleet], now).every((p) => !p.stale));
    fs.writeFileSync(path.join(fleet, 'beat.json'), JSON.stringify({ cliSessionId: id(1), stoppedAt: new Date(m - 600e3).toISOString() }));
    check('quiet 30m+ well past the last Stop is stale', L.presence([fleet], now).some((p) => p.stale));
}
{
    const { d } = fresh();
    const env = { AUTODEV_LEDGER_DIR: d };
    const a = cli(['claim', '--paths', 'src/a', '--as', host(1)], env);
    check('a free claim exits 0', a.status === 0, a.stderr);
    const b = cli(['claim', '--paths', 'src/a/b.js', '--as', host(2)], env);
    check('an overlapping claim exits 3 and names the holder', b.status === 3 && b.stderr.includes(host(1)), `${b.status} ${b.stderr}`);
    const c = cli(['claim', '--paths', 'src/c', '--as', host(2)], env);
    check('a disjoint claim exits 0', c.status === 0, c.stderr);
    const f = cli(['claim', '--paths', 'src/a', '--as', host(2), '--force'], env);
    check('--force records the claim and a conflict', f.status === 0 && lines(d).some((l) => l.includes('"type":"conflict"')));
    cli(['release', '--all', '--as', host(1)], env);
    const st = L.fold(d);
    check('release --all drops every claim of that owner', Object.values(st.claims).every((o) => !o[host(1)]));
    const t1 = cli(['claim', '--topic', 'Fleet Ledger', '--as', host(3)], env);
    const t2 = cli(['claim', '--topic', 'fleet ledger', '--as', host(4)], env);
    check('topic claims match case-insensitively', t1.status === 0 && t2.status === 3);
    const bad = cli(['claim', '--paths', 'x', '--as', 'nobody'], env);
    check('a claim without a real id exits 1', bad.status === 1);
}
{
    // Explicit claims in the conflict scan: a fresh claim holds with no live
    // presence, a claim past the live window holds only while its owner is live.
    const now = Date.parse('2026-12-17T12:00:00Z');
    const fresh1 = new Date(now - 60e3).toISOString();
    const stale = new Date(now - 3 * 3600e3).toISOString();
    const st = { claims: { 'path:src/a': { [host(1)]: { seq: 1, at: fresh1 } }, 'path:src/a/b.js': { [host(2)]: { seq: 2, at: stale } } } };
    check('a stale claim with no live owner is not held', L.findConflicts(st, [], now).length === 0);
    const pres = [{ owner: host(2), live: true }];
    const live = L.findConflicts(st, pres, now);
    check('a stale claim whose owner is live still conflicts', live.length === 1 && live[0].key === 'path:src/a', JSON.stringify(live));
    st.claims['path:src/a/b.js'][host(2)].at = fresh1;
    check('two fresh overlapping claims conflict with no presence at all', L.findConflicts(st, [], now).length === 1);
}

// ---- status CLI
{
    const { d } = fresh();
    const env = { AUTODEV_LEDGER_DIR: d };
    const s = cli(['status', '--as', host(1), '--state', 'done-unverified', '--recap', 'merged', '--next', 'verify live'], env);
    check('status writes one event', s.status === 0 && lines(d).length === 1);
    check('status rejects an unknown state', cli(['status', '--as', host(1), '--state', 'nope'], env).status === 1);
    cli(['status', '--as', host(1), '--blocked-on', 'brain', '--ask', 'pick'], env);
    check('--blocked-on brain ranks 2', /\[R2\]/.test(L.digest({ d, all: true, peek: true }).text));
    cli(['status', '--as', host(1), '--unblock', '--state', 'working'], env);
    check('--unblock clears the ask', !/\[R[23]\]/.test(L.digest({ d, all: true, peek: true }).text));
    check('ack needs --acted or --ignored', cli(['ack', '1'], env).status === 1 && cli(['ack', '1', '--acted'], env).status === 0);
    check('an unknown verb exits 1', cli(['frobnicate'], env).status === 1);
}

// ---- wake policy
{
    const { d } = fresh();
    const box = path.join(d, 'mail');
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ fleetDirs: [path.join(d, 'fleet')], wakeMailbox: box, wakeTtlMin: 45, wakeCap: 2 }));
    const t0 = Date.parse('2026-12-17T10:00:00Z');
    check('nothing to wake for', L.wakeCheck({ d, now: t0 }).woke === false);
    L.append({ type: 'status', sessionId: id(1), held: true, blockedOn: 'brain', ask: 'held' }, d);
    const w1 = L.wakeCheck({ d, now: t0 });
    const mails = () => { try { return fs.readdirSync(box).filter((f) => f.endsWith('.md')); } catch { return []; } };
    check('a rank 2 item wakes once, mail on disk', w1.woke && mails().length === 1);
    check('the wake event follows the mail', lines(d).some((l) => l.includes('"type":"wake"') && l.includes(mails()[0])));
    check('an unread wake holds the next one inside the TTL', L.wakeCheck({ d, now: t0 + 10 * 60000 }).woke === false && mails().length === 1);
    const w3 = L.wakeCheck({ d, now: t0 + 50 * 60000 });
    check('an unread wake re-sends after the TTL', w3.woke && mails().length === 2);
    L.append({ type: 'status', sessionId: id(2), held: true, blockedOn: 'brain', ask: 'second' }, d);
    check('the daily cap holds further wakes', L.wakeCheck({ d, now: t0 + 120 * 60000 }).line.includes('cap'));
    L.digest({ d, reader: 'brain', now: t0 + 121 * 60000 });
    check('a read clears the pending wake', L.wakeCheck({ d, now: t0 + 26 * 3600000 }).line.includes('nothing'));
    const before = lines(d).length;
    fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ fleetDirs: [path.join(d, 'fleet')], wakeMailbox: path.join(d, 'events.jsonl', 'box') }));
    L.append({ type: 'status', sessionId: id(3), held: true, blockedOn: 'brain', ask: 'third' }, d);
    let threw = false;
    try { L.wakeCheck({ d, now: t0 + 27 * 3600000 }); } catch { threw = true; }
    check('a failed mail write records no wake', threw && !lines(d).slice(before).some((l) => l.includes('"type":"wake"')));
    check('without a wakeMailbox nothing wakes', (() => {
        const x = fresh();
        L.append({ type: 'status', sessionId: id(1), held: true, blockedOn: 'brain' }, x.d);
        return L.wakeCheck({ d: x.d }).woke === false;
    })());
}

// ---- the CLI digest is the shape the brain reads
{
    const { d } = fresh();
    L.append({ type: 'status', sessionId: id(1), state: 'working', recap: 'r' }, d);
    const r = cli(['digest', '--reader', 'brain'], { AUTODEV_LEDGER_DIR: d });
    check('digest prints head, items and footer on stdout', r.status === 0 && /^fleet-ledger since=0 upto=1/.test(r.stdout) && /-- dropped=0/.test(r.stdout) && r.stderr === '', r.stderr);
    const j = cli(['digest', '--json', '--peek'], { AUTODEV_LEDGER_DIR: d });
    let ok = false;
    try { ok = typeof JSON.parse(j.stdout).tokens === 'number'; } catch { /* fail */ }
    check('--json prints parseable output', ok);
}

fs.rmSync(root, { recursive: true, force: true });
console.log('');
console.log(fails ? `${fails} failed` : 'all passed');
process.exitCode = fails ? 1 : 0;
