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
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let initialized = false;
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'notifications/initialized') { initialized = true; return; }
  if (m.id === undefined) return;
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, serverInfo: { name: 'fake', version: '1' }, capabilities: { tools: {} } } });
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
function session(f, { extra = [], command = [process.execPath, f.server], secret = '' } = {}) {
    const child = spawn(process.execPath, [SCRIPT, '--name', 'fake', '--cache-dir', f.cache, ...extra, '--', ...command], {
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
        env: { ...process.env, FAKE_STARTS: f.starts, FAKE_TOOLS: f.tools, FAKE_SECRET: secret },
    });
    const got = [];
    readline.createInterface({ input: child.stdout }).on('line', (l) => got.push(JSON.parse(l)));
    const exited = new Promise((r) => { child.on('exit', r); });
    let id = 0;
    const s = {
        got,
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
async function prime(f) {
    const s = session(f);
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
        await s.close();
        const g = fixture();
        await prime(g);
        fs.appendFileSync(g.server, '\n// upgraded\n');
        const t = session(g);
        await t.open();
        check('stale: a changed server file goes to the real server', g.pids().length === 2, g.pids());
        await t.close();
        const h = fixture();
        await prime(h);
        fs.writeFileSync(path.join(h.cache, 'fake.json'), '{"schema":1,');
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
        const text = fs.readFileSync(path.join(f.cache, 'fake.json'), 'utf8');
        check('private: the file was written', text.includes('"one"'));
        check('private: it holds neither value', !/VALUE-7Q/.test(text));
        check('private: no temporary file is left', fs.readdirSync(f.cache).length === 1, fs.readdirSync(f.cache));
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
