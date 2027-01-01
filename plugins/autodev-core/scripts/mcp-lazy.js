#!/usr/bin/env node
/**
 * mcp-lazy.js - a stdio MCP server that stands in for another one and starts it
 * on the first real use. Every tool stays listed and callable.
 *
 *   node mcp-lazy.js --name <name> [--idle-min N] [--cache-dir DIR] -- <command> [args...]
 *
 * WHY. Claude Code starts every configured stdio server with every session, used
 * or not. [measured 2027-01-01] about 40 open sessions on one machine kept about
 * 470 helper processes with 22 GB of reserved memory. Few sessions called them,
 * and Windows logged 17 low-memory events that day.
 *
 * HOW. The first run has no saved answers, so it starts the real server at once
 * and passes everything through, saving the answers to `initialize` and to the
 * list requests. Later runs answer those from the file. Any other request starts
 * the real server, replays the handshake to it and forwards the request.
 *
 * STALENESS. Each time the real server starts, its tool list is read again. A
 * difference is saved, and the client is told with tools/list_changed. The saved
 * file is ignored when the command, or a file named in its arguments, has a new
 * size or date, and when the client asks for another protocol version.
 *
 * --idle-min N stops the real server after N minutes without a request. It is
 * OFF by default: a server that holds state (an open browser page) would lose it.
 *
 * The saved file holds the server's own answers and no argument or environment
 * value. A file that cannot be read or written costs the saving, never the
 * server. stdout carries protocol lines only.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const LISTS = ['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list'];
const INTERNAL = 'mcp-lazy:';
const STOP_GRACE_MS = 2000;

function parseArgs(argv) {
    const cut = argv.indexOf('--');
    const own = cut === -1 ? argv : argv.slice(0, cut);
    const rest = cut === -1 ? [] : argv.slice(cut + 1);
    const opts = { name: '', idleMin: 0, cacheDir: path.join(os.homedir(), '.claude', 'autodev', 'mcp-lazy'), command: rest[0], args: rest.slice(1) };
    for (let i = 0; i < own.length; i += 2) {
        const value = own[i + 1];
        if (value === undefined) return { error: `${own[i]} needs a value` };
        if (own[i] === '--name') opts.name = value;
        else if (own[i] === '--idle-min') opts.idleMin = Number(value);
        else if (own[i] === '--cache-dir') opts.cacheDir = value;
        else return { error: `unknown option ${own[i]}` };
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(opts.name)) return { error: '--name must be letters, digits, - or _' };
    if (!Number.isFinite(opts.idleMin) || opts.idleMin < 0) return { error: '--idle-min must be a number of minutes, 0 or more' };
    if (!opts.command) return { error: 'no command after --' };
    return opts;
}

/** Size and date of the command and of each argument that is a file. Never the argument itself. */
function fingerprint(command, args) {
    return [command, ...args].map((p, i) => {
        try {
            const s = fs.statSync(p);
            return s.isFile() ? `${i}:${s.size}:${Math.trunc(s.mtimeMs)}` : `${i}:-`;
        } catch { return `${i}:-`; }
    }).join('|');
}

/** Calls onMessage for each complete JSON line. A line that is not JSON is dropped. */
function readLines(stream, onMessage) {
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, end).trim();
            buffer = buffer.slice(end + 1);
            if (!line) continue;
            let message;
            try { message = JSON.parse(line); } catch { continue; }
            onMessage(message);
        }
    });
}

function run(opts) {
    const file = path.join(opts.cacheDir, `${opts.name}.json`);
    const print = fingerprint(opts.command, opts.args);
    let saved = null;       // the answers this session replies from
    let fresh = null;       // the answers the running server gave
    let initParams = null;  // what the client sent, replayed to a server started later
    let child = null;
    let ready = false;      // the running server finished its handshake
    let queue = [];         // messages waiting for that
    let clientInit = null;  // id of a client `initialize` that went to the real server
    let closing = false;
    let idleTimer = null;
    let serial = 0;
    const waiting = new Map(); // id -> method, requests the real server has not answered

    const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
    const isRequest = (m) => m.method !== undefined && m.id !== undefined;

    try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (j.schema === 1 && j.print === print && j.initialize && j.lists && j.lists['tools/list']) saved = j;
    } catch { /* no saved answers: this run passes everything through */ }

    function store() {
        if (!fresh || !fresh.initialize || !fresh.lists['tools/list']) return;
        const temp = `${file}.${process.pid}.tmp`;
        try {
            fs.mkdirSync(opts.cacheDir, { recursive: true });
            fs.writeFileSync(temp, JSON.stringify(fresh));
            fs.renameSync(temp, file);
        } catch {
            try { fs.unlinkSync(temp); } catch { /* it was never written */ }
        }
    }

    function keep(method, result) {
        if (method === 'initialize') fresh.initialize = result;
        else if (LISTS.includes(method) && !result.nextCursor) fresh.lists[method] = result;
        else return;
        store();
    }

    function armIdle() {
        clearTimeout(idleTimer);
        if (!opts.idleMin || !child || waiting.size || queue.length) return;
        idleTimer = setTimeout(() => stop(child), opts.idleMin * 60000);
        idleTimer.unref();
    }

    /** Closing stdin is how a stdio server is asked to leave. The tree is ended only if it stays. */
    function stop(target) {
        if (!target) return;
        if (child === target) { child = null; ready = false; }
        try { target.stdin.end(); } catch { /* already closed */ }
        const force = setTimeout(() => {
            if (target.exitCode !== null || target.signalCode !== null) return;
            if (process.platform === 'win32') spawnSync('taskkill', ['/F', '/T', '/PID', String(target.pid)], { windowsHide: true, stdio: 'ignore' });
            else target.kill('SIGKILL');
        }, STOP_GRACE_MS);
        target.once('close', () => clearTimeout(force));
    }

    function toServer(message) {
        if (isRequest(message)) waiting.set(message.id, message.method);
        // A cancelled request gets no answer, and must not hold the idle stop open.
        if (message.method === 'notifications/cancelled' && message.params) waiting.delete(message.params.requestId);
        child.stdin.write(`${JSON.stringify(message)}\n`);
        armIdle();
    }

    /** The real server is gone: each request it still owed gets an error, and a later one starts it again. */
    function lost(target, why) {
        if (child !== target) return;
        child = null;
        ready = false;
        refuse(why);
    }

    function refuse(why) {
        clearTimeout(idleTimer);
        const owed = [...waiting.keys(), ...queue.filter(isRequest).map((m) => m.id)];
        waiting.clear();
        queue = [];
        for (const id of owed) {
            if (typeof id === 'string' && id.startsWith(INTERNAL)) continue;
            send({ jsonrpc: '2.0', id, error: { code: -32000, message: `mcp-lazy: ${opts.name} ${why}` } });
        }
    }

    function becomeReady() {
        ready = true;
        const held = queue;
        queue = [];
        for (const m of held) toServer(m);
        armIdle();
    }

    function fromServer(target, message) {
        if (child !== target) return;
        const answer = message.method === undefined && message.id !== undefined;
        if (!answer) { send(message); return; }
        const method = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.result && method) keep(method, message.result);
        if (typeof message.id === 'string' && message.id.startsWith(INTERNAL)) {
            if (method === 'initialize') {
                if (message.error) { lost(target, 'refused the handshake'); stop(target); return; }
                target.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
                toServer({ jsonrpc: '2.0', id: `${INTERNAL}${++serial}`, method: 'tools/list' });
                becomeReady();
            } else if (method === 'tools/list' && message.result && saved
                && JSON.stringify(message.result.tools) !== JSON.stringify(saved.lists['tools/list'].tools)) {
                saved.lists['tools/list'] = message.result;
                send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
            }
        } else {
            send(message);
            if (message.id === clientInit) { clientInit = null; becomeReady(); }
        }
        armIdle();
    }

    function start() {
        fresh = { schema: 1, print, protocol: initParams && initParams.protocolVersion, initialize: null, lists: {} };
        let target;
        try {
            target = spawn(opts.command, opts.args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
        } catch (e) {
            // Windows throws here for a file it cannot run, such as a script without its interpreter.
            refuse(`did not start (${e.code || 'error'})`);
            return false;
        }
        child = target;
        ready = false;
        target.stdin.on('error', () => { /* `exit` reports it */ });
        target.on('error', (e) => lost(target, `did not start (${e.code || 'error'})`));
        target.on('close', () => lost(target, 'stopped'));
        readLines(target.stdout, (m) => fromServer(target, m));
        return true;
    }

    function fromClient(message) {
        if (message.method === 'initialize') {
            initParams = message.params || {};
            if (saved && saved.protocol !== initParams.protocolVersion) saved = null;
            if (saved) {
                const result = JSON.parse(JSON.stringify(saved.initialize));
                result.capabilities = result.capabilities || {};
                result.capabilities.tools = { ...result.capabilities.tools, listChanged: true };
                send({ jsonrpc: '2.0', id: message.id, result });
                return;
            }
            queue.push(message);
            if (!start()) return;
            queue = [];
            clientInit = message.id;
            toServer(message);
            return;
        }
        if (child && ready) { toServer(message); return; }
        if (message.method === 'ping') { send({ jsonrpc: '2.0', id: message.id, result: {} }); return; }
        const firstPage = !(message.params && message.params.cursor);
        if (saved && !child && LISTS.includes(message.method) && firstPage && saved.lists[message.method]) {
            send({ jsonrpc: '2.0', id: message.id, result: saved.lists[message.method] });
            return;
        }
        // Without a server there is nobody to notify, and a new one gets its own handshake.
        if (!child && !isRequest(message)) return;
        queue.push(message);
        if (child) return;
        if (!start()) return;
        toServer({ jsonrpc: '2.0', id: `${INTERNAL}${++serial}`, method: 'initialize', params: initParams || {} });
    }

    readLines(process.stdin, fromClient);
    const leave = () => {
        if (closing) return;
        closing = true;
        clearTimeout(idleTimer);
        stop(child);
    };
    process.stdin.on('end', leave);
    process.stdin.on('error', leave);
    process.stdout.on('error', leave);
}

const USAGE = 'usage: node mcp-lazy.js --name <name> [--idle-min N] [--cache-dir DIR] -- <command> [args...]';

if (require.main === module && process.argv[2] === '--help') {
    console.log(USAGE);
} else if (require.main === module) {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.error) {
        process.stderr.write(`mcp-lazy: ${opts.error}\n${USAGE}\n`);
        process.exitCode = 2;
    } else {
        run(opts);
    }
}

module.exports = { parseArgs, fingerprint };
