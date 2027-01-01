#!/usr/bin/env node
// Tests for scripts/mcp-lazy.js: the real MCP server starts on the first real
// use, and the client cannot tell the difference.
// Run: node tooling/test-mcp-lazy.js
// Exits 1 on any failure, 0 if all pass.
//
// The real server here is a fake written below. It appends one line to a file
// each time it starts, so "was it started" is read from that file and never
// from what mcp-lazy.js says about itself.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'mcp-lazy.js');
const WAIT_MS = 60000; // a loaded machine is slow, and only a failure waits this long

const FAKE = `
const fs = require('fs');
const env = process.env;
fs.appendFileSync(env.FAKE_STARTS, process.pid + '\\n');
const tools = JSON.parse(fs.readFileSync(env.FAKE_TOOLS, 'utf8'));
if (process.argv.includes('--more')) tools.push({ name: 'more' });
const full = env.FAKE_FULL === '1';
const say = (m) => fs.appendFileSync(env.FAKE_STARTS + '.heard', m + '\\n');
if (env.FAKE_NULL === '1') process.stdout.write('null\\n7\\n');
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let initialized = false;
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'notifications/initialized') { initialized = true; return; }
  say(m.method === 'tools/call' ? 'call ' + m.params.name : m.method);
  if (m.id === undefined) return;
  if (m.method === 'initialize') return setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, serverInfo: { name: 'fake', version: '1' }, capabilities: { tools: {}, ...(full ? { prompts: {}, resources: {}, logging: {} } : {}) } } }), Number(env.FAKE_SLOW || 0));
  if (full && m.method === 'prompts/list') return out({ jsonrpc: '2.0', id: m.id, result: { prompts: [{ name: 'p' + tools.length }] } });
  if (full && env.FAKE_PAGED === '1' && m.method === 'resources/list') { const c = (m.params || {}).cursor; return setTimeout(() => out({ jsonrpc: '2.0', id: m.id, ...(c && c !== 'p' + process.pid ? { error: { code: -32602, message: 'unknown cursor' } } : { result: { resources: [], ...(c ? {} : { nextCursor: 'p' + process.pid }) } }) }), 150); }
  if (full && m.method === 'resources/list') return out({ jsonrpc: '2.0', id: m.id, result: { resources: [] } });
  if (full && m.method === 'logging/setLevel') return out({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.method === 'tools/list' && env.FAKE_MUTE === '1') return;
  if (m.method === 'tools/list') return out({ jsonrpc: '2.0', id: m.id, result: { tools } });
  if (m.method === 'tools/call' && m.params.name === 'crash') process.exit(3);
  if (m.method === 'tools/call' && m.params.name === 'hang') return;
  if (m.method === 'tools/call') return out({ jsonrpc: '2.0', id: m.id, result: { initialized, echo: m.params.arguments } });
  out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown' } });
}).on('close', () => process.exit(0));
`;

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
    if (ok) pass++; else fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === undefined ? '' : `  (${JSON.stringify(detail)})`}`);
}

const made = [];
function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-lazy-'));
    made.push(dir);
    const f = { dir, server: path.join(dir, 'fake.js'), starts: path.join(dir, 'starts'), tools: path.join(dir, 'tools.json'), cache: path.join(dir, 'cache') };
    fs.writeFileSync(f.server, FAKE);
    fs.writeFileSync(f.tools, JSON.stringify([{ name: 'one' }]));
    fs.writeFileSync(f.starts, '');
    f.heard = () => { try { return fs.readFileSync(`${f.starts}.heard`, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
    f.pids = () => fs.readFileSync(f.starts, 'utf8').split('\n').filter(Boolean).map(Number);
    return f;
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn) {
    const end = Date.now() + WAIT_MS;
    while (Date.now() < end) { if (fn()) return true; await sleep(25); }
    return false;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** One client session, as Claude Code would open it. */
function session(f, { extra = [], command = [process.execPath, f.server], secret = '', env = {} } = {}) {
    const child = spawn(process.execPath, [SCRIPT, '--name', 'fake', '--cache-dir', f.cache, ...extra, '--', ...command], {
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
        env: { ...process.env, FAKE_STARTS: f.starts, FAKE_TOOLS: f.tools, FAKE_SECRET: secret, ...env },
    });
    const got = [];
    child.stdin.on('error', () => { /* a crashed stand-in fails its check, not the suite */ });
    readline.createInterface({ input: child.stdout }).on('line', (l) => got.push(JSON.parse(l)));
    const exited = new Promise((r) => { child.on('exit', r); });
    let id = 0;
    const s = {
        got,
        kill: (signal) => child.kill(signal),
        raw: (text) => child.stdin.write(`${text}\n`),
        notify: (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`),
        post(method, params) { id++; child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); return id; },
        async ask(method, params) {
            const mine = s.post(method, params);
            await until(() => got.some((m) => m.id === mine));
            return got.find((m) => m.id === mine) || { missing: method };
        },
        async open(protocolVersion = 'v1') {
            const r = await s.ask('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } });
            s.notify('notifications/initialized');
            return r;
        },
        close() { child.stdin.end(); return Promise.race([exited, until(() => false).then(() => 'still running')]); },
    };
    return s;
}

/** A first run, so that the saved answers exist. */
async function prime(f, options) {
    const s = session(f, options);
    await s.open();
    await s.ask('tools/list');
    await s.close();
}

const cases = {
    async 'first run'() {
        const f = fixture();
        const s = session(f);
        const init = await s.open();
        const list = await s.ask('tools/list');
        check('first run: the real server answers the handshake', init.result && init.result.serverInfo.name === 'fake', init);
        check('first run: the real server lists its tools', list.result && list.result.tools[0].name === 'one', list);
        check('first run: it exits 0 when the client leaves', await s.close() === 0);
        check('first run: one start', f.pids().length === 1, f.pids());
        check('first run: the real server is gone', await until(() => !alive(f.pids()[0])));
    },
    async 'unused'() {
        const f = fixture();
        await prime(f);
        const s = session(f);
        const init = await s.open();
        const list = await s.ask('tools/list');
        await s.ask('ping');
        check('unused: handshake answered', init.result && init.result.protocolVersion === 'v1', init);
        check('unused: tools listed', list.result && list.result.tools.length === 1, list);
        await s.close();
        check('unused: no second start', f.pids().length === 1, f.pids());
    },
    async 'call'() {
        const f = fixture();
        await prime(f);
        const s = session(f);
        await s.open();
        const [a, b] = await Promise.all([
            s.ask('tools/call', { name: 'one', arguments: { n: 1 } }),
            s.ask('tools/call', { name: 'one', arguments: { n: 2 } }),
        ]);
        check('call: both answers reach their own request', a.result && b.result && a.result.echo.n === 1 && b.result.echo.n === 2, [a, b]);
        check('call: the server saw `initialized` before the call', a.result && a.result.initialized === true, a);
        check('call: two calls at once make one start', f.pids().length === 2, f.pids());
        check('call: internal messages stay internal', s.got.every((m) => !String(m.id).startsWith('mcp-lazy:')), s.got);
        await s.close();
    },
    async 'changed'() {
        const f = fixture();
        await prime(f);
        fs.writeFileSync(f.tools, JSON.stringify([{ name: 'one' }, { name: 'two' }]));
        const s = session(f);
        const init = await s.open();
        check('changed: list changes are announced as possible', init.result && init.result.capabilities.tools.listChanged === true, init);
        await s.ask('tools/call', { name: 'one' });
        check('changed: the client is told', await until(() => s.got.some((m) => m.method === 'notifications/tools/list_changed')));
        const list = await s.ask('tools/list');
        check('changed: the new list is served', list.result && list.result.tools.length === 2, list);
        await s.close();
        const t = session(f);
        await t.open();
        const next = await t.ask('tools/list');
        check('changed: the next session has it without a start', next.result && next.result.tools.length === 2 && f.pids().length === 2, next);
        await t.close();
    },
    async 'stale'() {
        const f = fixture();
        await prime(f);
        const s = session(f);
        const init = await s.open('v2');
        check('stale: another protocol version goes to the real server', init.result && init.result.protocolVersion === 'v2' && f.pids().length === 2, init);
        await s.ask('tools/list');
        await s.close();
        for (const v of ['v1', 'v2']) { const w = session(f); await w.open(v); await w.ask('tools/list'); await w.close(); }
        check('stale: two client versions do not take the file from each other', f.pids().length === 2, f.pids());
        const g = fixture();
        await prime(g);
        fs.appendFileSync(g.server, '\n// upgraded\n');
        const t = session(g);
        await t.open();
        check('stale: a changed server file goes to the real server', g.pids().length === 2, g.pids());
        await t.close();
        const h = fixture();
        await prime(h);
        fs.writeFileSync(path.join(h.cache, 'fake.v1.json'), '{"schema":2,');
        const u = session(h);
        const broken = await u.open();
        check('stale: a torn saved file costs only the saving', broken.result && h.pids().length === 2, broken);
        await u.close();
    },
    async 'crash'() {
        const f = fixture();
        await prime(f);
        const s = session(f);
        await s.open();
        const dead = await s.ask('tools/call', { name: 'crash' });
        check('crash: the open request gets an error', dead.error && dead.error.code === -32000, dead);
        const again = await s.ask('tools/call', { name: 'one', arguments: {} });
        check('crash: the next call starts it again', again.result && f.pids().length === 3, again);
        await s.close();
        const g = fixture();
        const t = session(g, { command: [path.join(g.dir, 'not-there')] });
        const none = await t.open();
        check('missing command: the handshake gets an error', none.error && /did not start/.test(none.error.message), none);
        await t.close();
        const h = fixture();
        const u = session(h, { command: [h.tools] });
        const wrong = await u.open();
        check('a file that cannot run: the handshake gets an error', wrong.error && /did not start/.test(wrong.error.message), wrong);
        check('a file that cannot run: it exits 0 when the client leaves', await u.close() === 0);
    },
    async 'idle'() {
        const f = fixture();
        await prime(f);
        const s = session(f, { extra: ['--idle-min', '0.005'] });
        await s.open();
        const hung = s.post('tools/call', { name: 'hang' });
        await until(() => f.pids().length === 2);
        await sleep(1500);
        check('idle: an open request keeps the server', alive(f.pids()[1]));
        s.notify('notifications/cancelled', { requestId: hung });
        check('idle: it stops once nothing is open', await until(() => !alive(f.pids()[1])));
        const back = await s.ask('tools/call', { name: 'one', arguments: {} });
        check('idle: the next call starts it again', back.result && f.pids().length === 3, back);
        await s.close();
        const t = session(f);
        await t.open();
        await t.ask('tools/call', { name: 'one', arguments: {} });
        await sleep(1500);
        check('idle: without the option it stays', alive(f.pids()[3]), f.pids());
        await t.close();
    },
    async 'private'() {
        const f = fixture();
        const s = session(f, { command: [process.execPath, f.server, 'ARG-VALUE-7Q'], secret: 'ENV-VALUE-7Q' });
        await s.open();
        await s.ask('tools/list');
        await s.close();
        const text = fs.readFileSync(path.join(f.cache, 'fake.v1.json'), 'utf8');
        check('private: the file was written', text.includes('"one"'));
        check('private: it holds neither value', !/VALUE-7Q/.test(text));
        check('private: no temporary file is left', fs.readdirSync(f.cache).length === 1, fs.readdirSync(f.cache));
    },
    async 'probe'() {
        for (const primed of [false, true]) {
            const f = fixture();
            if (primed) await prime(f);
            const base = f.pids().length;
            const s = session(f);
            const d = await s.ask('server/discover');
            check(`probe (${primed ? 'saved' : 'first'}): refused before the handshake`, d.error && d.error.code === -32601, d);
            await sleep(300);
            check(`probe (${primed ? 'saved' : 'first'}): it starts nothing`, f.pids().length === base, f.pids());
            await s.open();
            await s.ask('tools/list');
    await s.ask('server/discover');
            await sleep(200);
            check(`probe (${primed ? 'saved' : 'first'}): starts after the handshake`, f.pids().length === 1, f.pids());
            check(`probe (${primed ? 'saved' : 'first'}): it still leaves with the client`, await s.close() === 0);
        }
    },
    async 'whole file'() {
        const f = fixture();
        const o = { env: { FAKE_FULL: '1' } };
        const lists = async (s) => { for (const m of ['tools/list', 'prompts/list', 'resources/list']) await s.ask(m); };
        const a = session(f, o); await a.open(); await lists(a); await a.close();
        const b = session(f, o); await b.open(); await b.ask('tools/call', { name: 'one' }); await b.close();
        const c = session(f, o); await c.open(); await lists(c); await c.close();
        check('whole file: a call in one session costs the next one no start', f.pids().length === 2, f.pids());
        fs.writeFileSync(f.tools, JSON.stringify([{ name: 'one' }, { name: 'two' }]));
        const d = session(f, o); await d.open(); await d.ask('tools/call', { name: 'one' });
        check('whole file: changed prompts are announced', await until(() => d.got.some((m) => m.method === 'notifications/prompts/list_changed')));
        check('whole file: unchanged resources are not', !d.got.some((m) => m.method === 'notifications/resources/list_changed'));
        await d.close();
    },
    async 'changed command'() {
        const f = fixture();
        await prime(f);
        const s = session(f, { command: [process.execPath, f.server, '--more'] });
        await s.open();
        const list = await s.ask('tools/list');
        check('changed command: another flag goes to the real server', list.result && list.result.tools.length === 2, list);
        await s.close();
    },
    async 'old file'() {
        const f = fixture();
        await prime(f);
        fs.writeFileSync(f.tools, JSON.stringify([{ name: 'one' }, { name: 'two' }]));
        const old = new Date(Date.now() - 25 * 3600000);
        fs.utimesSync(path.join(f.cache, 'fake.v1.json'), old, old);
        const s = session(f);
        const init = await s.open();
        check('old file: still answered', !!init.result, init);
        check('old file: refreshed behind the client, which is told', await until(() => s.got.some((m) => m.method === 'notifications/tools/list_changed')));
        check('old file: the server leaves again', await until(() => f.pids().length === 2 && !alive(f.pids()[1])), f.pids());
        const t = session(f); await t.open(); const l = await t.ask('tools/list'); await t.close(); await s.close();
        check('old file: the next session has the new list without a start', l.result && l.result.tools.length === 2 && f.pids().length === 2, f.pids());
    },
    async 'half refresh'() {
        const f = fixture();
        await prime(f);
        const file = path.join(f.cache, 'fake.v1.json');
        const old = new Date(Date.now() - 25 * 3600000);
        fs.utimesSync(file, old, old);
        const s = session(f, { env: { FAKE_MUTE: '1' } });
        await s.open();
        await until(() => f.heard().filter((m) => m === 'tools/list').length === 2);
        await sleep(300);
        const age = Date.now() - fs.statSync(file).mtimeMs;
        check('half refresh: a server that gives no list leaves the file old', age > 23 * 3600000, age);
        await s.close();
    },
    async 'paged list'() {
        const f = fixture();
        const o = { env: { FAKE_FULL: '1', FAKE_PAGED: '1' } };
        await prime(f, o);
        const s = session(f, o);
        await s.open();
        // A list in pages is never saved, so this request starts the server, which then has nothing else to do.
        const mine = s.post('resources/list');
        const end = Date.now() + 15000;
        while (Date.now() < end && !s.got.some((m) => m.id === mine)) await sleep(50);
        const r = s.got.find((m) => m.id === mine);
        check('paged list: a list that is not in the file is answered', r && r.result && r.result.nextCursor, r);
        await sleep(300);
        const two = await s.ask('resources/list', { cursor: r && r.result && r.result.nextCursor });
        check('paged list: the next page comes from the same server', !!two.result && f.pids().length === 2, two);
        await s.close();
        check('paged list: the server leaves with the session', await until(() => f.pids().every((p) => !alive(p))), f.pids());
    },
    async 'odd lines'() {
        const f = fixture();
        const o = { env: { FAKE_NULL: '1' } };
        const s = session(f, o);
        const init = await s.open();
        check('odd lines: a server that prints null is survived', !!init.result, init);
        s.raw(JSON.stringify([{ jsonrpc: '2.0', id: 'b1', method: 'tools/list' }, { jsonrpc: '2.0', id: 'b2', method: 'ping' }]));
        check('odd lines: each request of a batch is answered', await until(() => ['b1', 'b2'].every((id) => s.got.some((m) => m.id === id))), s.got);
        await s.close();
    },
    async 'cancelled'() {
        const f = fixture();
        await prime(f);
        const s = session(f, { env: { FAKE_SLOW: '1200' } });
        await s.open();
        const gone = s.post('tools/call', { name: 'never' });
        s.notify('notifications/cancelled', { requestId: gone }); // at once: the start takes longer than this
        const next = await s.ask('tools/call', { name: 'one', arguments: {} });
        check('cancelled: a call stopped during the start never runs', next.result && f.heard().includes('call one') && !f.heard().includes('call never'), f.heard());
        await s.close();
    },
    async 'log level'() {
        const f = fixture();
        const o = { env: { FAKE_FULL: '1' } };
        await prime(f, o);
        const s = session(f, o);
        await s.open();
        const r = await s.ask('logging/setLevel', { level: 'error' });
        check('log level: answered without a start', r.result && f.pids().length === 1, r);
        await s.ask('tools/call', { name: 'one' });
        const h = f.heard();
        check('log level: the server hears it before the call', h.includes('logging/setLevel') && h.lastIndexOf('logging/setLevel') < h.indexOf('call one'), h);
        await s.close();
    },
    async 'long idle'() {
        const f = fixture();
        await prime(f);
        const s = session(f, { extra: ['--idle-min', '40000'] });
        await s.open();
        await s.ask('tools/call', { name: 'one' });
        await sleep(500);
        check('long idle: a huge number does not stop the server at once', alive(f.pids()[1]));
        await s.close();
    },
    async 'killed'() {
        const f = fixture();
        await prime(f);
        const s = session(f);
        await s.open();
        await s.ask('tools/call', { name: 'one' });
        s.kill('SIGTERM');
        check('killed: the real server goes too', await until(() => !alive(f.pids()[1])));
    },
    async 'many at once'() {
        const f = fixture();
        await Promise.all([1, 2, 3, 4, 5].map(async () => { const s = session(f); await s.open(); await s.ask('tools/list'); await s.close(); }));
        const s = session(f); await s.open(); const l = await s.ask('tools/list'); await s.close();
        check('many at once: the file is whole', l.result && f.pids().length === 5 && fs.readdirSync(f.cache).length === 1, [f.pids().length, fs.readdirSync(f.cache)]);
    },
    async 'prime'() {
        const f = fixture();
        const go = (command) => new Promise((done) => {
            const c = spawn(process.execPath, [SCRIPT, '--name', 'fake', '--cache-dir', f.cache, '--prime', 'v1', '--', ...command], { stdio: 'ignore', windowsHide: true, env: { ...process.env, FAKE_STARTS: f.starts, FAKE_TOOLS: f.tools, FAKE_FULL: '1' } });
            c.on('exit', done);
        });
        check('prime: a server that cannot start exits 1', await go([path.join(f.dir, 'not-there')]) === 1);
        check('prime: exits 0 once the file is written', await go([process.execPath, f.server]) === 0);
        check('prime: the server is gone', await until(() => !alive(f.pids()[0])));
        const s = session(f, { env: { FAKE_FULL: '1' } });
        await s.open();
        for (const m of ['tools/list', 'prompts/list', 'resources/list']) await s.ask(m);
        check('prime: the next session starts nothing', f.pids().length === 1, f.pids());
        await s.close();
    },
    async 'usage'() {
        const call = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { encoding: 'utf8', windowsHide: true, input: '' });
        check('usage: --help exits 0', call('--help').status === 0);
        for (const a of [['--name', 'x'], ['--name', '../x', '--', 'node'], ['--name', 'x', '--idle-min', 'soon', '--', 'node'], ['--nope', '1', '--', 'node']]) {
            const r = call(...a);
            check(`usage: refuses ${a.join(' ')}`, r.status === 2 && r.stdout === '', r.status);
        }
    },
};

(async () => {
    await Promise.all(Object.entries(cases).map(([name, fn]) => fn().catch((e) => check(name, false, e.message))));
    for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exitCode = fail || !pass ? 1 : 0;
})();
