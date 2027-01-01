#!/usr/bin/env node
/**
 * mcp-lazy.js - a stdio MCP server that stands in for another one and starts it
 * on the first real use. Every tool stays listed and callable.
 *
 *   node mcp-lazy.js --name <name> [--idle-min N] [--max-age-h N] [--cache-dir DIR] [--prime VERSION]
 *                    -- <command> [args...]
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
 * Claude Code asks `server/discover` before `initialize` [measured 2027-01-01].
 * That is refused here, as a server without it does, and starts nothing.
 *
 * STALENESS. Each time the real server starts, its lists are read again. A
 * difference is saved, and the client is told with list_changed. The saved file is
 * ignored when the command or an argument changed, or a file they name has a new
 * size or date. Each protocol version has its own file. A package runner such as
 * uvx can bring a new release that none of this shows, so a file older than
 * --max-age-h (24) is still served, and one session refreshes it behind the client.
 *
 * --prime VERSION writes the file for that protocol version without a client and
 * leaves. Use it for a server that needs longer than the client waits.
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
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const LISTS = ['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list'];
const INTERNAL = 'mcp-lazy:';
const STOP_GRACE_MS = 2000;
const PRIME_MS = 5 * 60000;
const REFRESH_RETRY_MS = 10 * 60000;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Which capability promises a list, and how a change to it is announced. */
const KIND = { 'tools/list': 'tools', 'prompts/list': 'prompts', 'resources/list': 'resources', 'resources/templates/list': 'resources' };

function parseArgs(argv) {
    const cut = argv.indexOf('--');
    const own = cut === -1 ? argv : argv.slice(0, cut);
    const rest = cut === -1 ? [] : argv.slice(cut + 1);
    const opts = { name: '', idleMin: 0, maxAgeH: 24, prime: '', cacheDir: path.join(os.homedir(), '.claude', 'autodev', 'mcp-lazy'), command: rest[0], args: rest.slice(1) };
    for (let i = 0; i < own.length; i += 2) {
        const value = own[i + 1];
        if (value === undefined) return { error: `${own[i]} needs a value` };
        if (own[i] === '--name') opts.name = value;
        else if (own[i] === '--idle-min') opts.idleMin = Number(value);
        else if (own[i] === '--max-age-h') opts.maxAgeH = Number(value);
        else if (own[i] === '--prime') opts.prime = value;
        else if (own[i] === '--cache-dir') opts.cacheDir = value;
        else return { error: `unknown option ${own[i]}` };
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(opts.name)) return { error: '--name must be letters, digits, - or _' };
    if (!Number.isFinite(opts.idleMin) || opts.idleMin < 0) return { error: '--idle-min must be a number of minutes, 0 or more' };
    if (!Number.isFinite(opts.maxAgeH) || opts.maxAgeH <= 0) return { error: '--max-age-h must be a number of hours above 0' };
    if (!opts.command) return { error: 'no command after --' };
    return opts;
}

/** The file a bare command name stands for, as the system would find it. */
function resolveCommand(command) {
    if (/[\\/]/.test(command)) return command;
    const endings = process.platform === 'win32' ? ['', ...(process.env.PATHEXT || '.EXE').split(';')] : [''];
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        for (const end of endings) {
            const p = path.join(dir, command + end);
            try { if (dir && fs.statSync(p).isFile()) return p; } catch { /* not here */ }
        }
    }
    return command;
}

/** One digest over the command, every argument, and size and date of those that are files. */
function fingerprint(command, args) {
    const program = resolveCommand(command);
    // Windows finds one file under many spellings, and two sessions can hold PATH in different letter cases.
    const seen = [process.platform === 'win32' ? program.toLowerCase() : program, ...args].map((p) => {
        try {
            const st = fs.statSync(p);
            return st.isFile() ? [p, st.size, Math.trunc(st.mtimeMs)] : [p];
        } catch { return [p]; }
    });
    return crypto.createHash('sha256').update(JSON.stringify(seen)).digest('hex');
}

/** Calls onMessage for each message. A line that is not JSON, or holds no object, is dropped. */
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
            for (const m of Array.isArray(message) ? message : [message]) if (m && typeof m === 'object') onMessage(m);
        }
    });
}

function run(opts) {
    const print = fingerprint(opts.command, opts.args);
    let file = null;        // named after the protocol version, known once the client sent it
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
    let listed = false;     // the running server gave its tool list
    let used = false;       // the client needed the real server, so it is not only here for a refresh
    let level = null;       // the last logging/setLevel, which a later server has to hear again
    const waiting = new Map(); // id -> method, requests the real server has not answered

    const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
    const isRequest = (m) => m.method !== undefined && m.id !== undefined;

    /** The saved answers for this protocol version, or null. */
    function load(protocol) {
        file = path.join(opts.cacheDir, `${opts.name}.${String(protocol).replace(/[^\w-]/g, '_').slice(0, 40)}.json`);
        try {
            const j = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (j.schema === 2 && j.print === print && j.protocol === protocol && j.initialize && j.lists && j.lists['tools/list']) return j;
        } catch { /* no saved answers: this run passes everything through */ }
        return null;
    }

    /** True for one session when the file is old. The new date keeps the others from doing the same. */
    function claimRefresh() {
        const maxAge = opts.maxAgeH * 3600000;
        try {
            if (Date.now() - fs.statSync(file).mtimeMs < maxAge) return false;
            const retry = new Date(Date.now() - maxAge + Math.min(REFRESH_RETRY_MS, maxAge));
            fs.utimesSync(file, retry, retry);
            return true;
        } catch { return false; }
    }

    function store() {
        // A late start carries the old lists, and its handshake alone must not make the old file look new.
        if (!fresh || !fresh.initialize || !fresh.lists['tools/list'] || !listed) return;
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
        if (method === 'tools/list' && !result.nextCursor) listed = true;
        if (method === 'initialize') fresh.initialize = result;
        else if (LISTS.includes(method) && !result.nextCursor) fresh.lists[method] = result;
        else return;
        store();
    }

    function armIdle() {
        clearTimeout(idleTimer);
        if (!opts.idleMin || !child || waiting.size || queue.length) return;
        idleTimer = setTimeout(() => stop(child), Math.min(opts.idleMin * 60000, MAX_TIMER_MS));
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

    /** A request of our own. Its answer never reaches the client. */
    function inner(method, params) {
        toServer({ jsonrpc: '2.0', id: `${INTERNAL}${++serial}`, method, ...(params ? { params } : {}) });
    }

    /** Reads every list the server promises, so that the saved file stays whole. */
    function readLists() {
        const caps = (fresh.initialize && fresh.initialize.capabilities) || {};
        for (const method of LISTS) if (method === 'tools/list' || caps[KIND[method]]) inner(method);
    }

    /** Ends a server that only came to refresh the file, and a --prime run, once the lists are in. */
    function settle() {
        // The client can be waiting too: a list that is not in the file started this server.
        if (used || !ready || waiting.size || queue.length) return;
        if (opts.prime) leave();
        else stop(child);
    }

    function becomeReady() {
        ready = true;
        if (level && !queue.some((m) => m.method === 'logging/setLevel')) inner('logging/setLevel', level);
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
                readLists();
                becomeReady();
            } else if (LISTS.includes(method) && message.result && saved) {
                const before = saved.lists[method];
                saved.lists[method] = message.result;
                if (before && JSON.stringify(before) !== JSON.stringify(message.result)) {
                    send({ jsonrpc: '2.0', method: `notifications/${KIND[method]}/list_changed` });
                }
            }
        } else {
            // The mark for the next page may mean something only to this process.
            if (message.result && message.result.nextCursor) used = true;
            send(message);
            if (message.id === clientInit) { clientInit = null; becomeReady(); }
        }
        settle();
        armIdle();
    }

    function start() {
        fresh = { schema: 2, print, protocol: initParams && initParams.protocolVersion, initialize: null, lists: saved ? { ...saved.lists } : {} };
        let target;
        try {
            target = spawn(opts.command, opts.args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
        } catch (e) {
            // Windows throws here for a file it cannot run, such as a script without its interpreter.
            refuse(`did not start (${e.code || 'error'})`);
            return false;
        }
        child = target;
        listed = false;
        ready = false;
        target.stdin.on('error', () => { /* `exit` reports it */ });
        target.on('error', (e) => lost(target, `did not start (${e.code || 'error'})`));
        target.on('close', () => lost(target, 'stopped'));
        readLines(target.stdout, (m) => fromServer(target, m));
        return true;
    }

    /** Starts the real server behind a client that was, or will be, answered from the file. */
    function startBehind() {
        if (!start()) return false;
        inner('initialize', initParams);
        return true;
    }

    function fromClient(message) {
        if (message.method === 'ping' && !(child && ready)) { send({ jsonrpc: '2.0', id: message.id, result: {} }); return; }
        if (message.method === 'server/discover' || (!initParams && message.method !== 'initialize')) {
            // Before the handshake there is nothing a server may be asked, and the client's probe must not start one.
            if (isRequest(message)) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
            return;
        }
        if (message.method === 'initialize' && !child) {
            initParams = message.params || {};
            saved = load(initParams.protocolVersion);
            if (saved) {
                const result = JSON.parse(JSON.stringify(saved.initialize));
                result.capabilities = result.capabilities || {};
                for (const k of ['tools', 'prompts', 'resources']) {
                    if (k === 'tools' || result.capabilities[k]) result.capabilities[k] = { ...result.capabilities[k], listChanged: true };
                }
                send({ jsonrpc: '2.0', id: message.id, result });
                if (claimRefresh()) startBehind();
                return;
            }
            used = true;
            queue.push(message);
            if (!start()) return;
            queue = [];
            clientInit = message.id;
            toServer(message);
            return;
        }
        if (message.method === 'logging/setLevel') {
            level = message.params;
            if (saved && !(child && ready)) { send({ jsonrpc: '2.0', id: message.id, result: {} }); return; }
        }
        const firstPage = !(message.params && message.params.cursor);
        if (saved && !(child && ready) && LISTS.includes(message.method) && firstPage && saved.lists[message.method]) {
            send({ jsonrpc: '2.0', id: message.id, result: saved.lists[message.method] });
            return;
        }
        if (message.method === 'notifications/cancelled' && !(child && ready)) {
            // The request is still here. Dropping it is the only way it does not run after all.
            const gone = message.params && message.params.requestId;
            if (queue.some((m) => m.id === gone)) { queue = queue.filter((m) => m.id !== gone); return; }
        }
        // The server of this session said its own `initialized`, and a second one could confuse it.
        if (message.method === 'notifications/initialized' && saved) return;
        if (isRequest(message) && !LISTS.includes(message.method)) used = true;
        if (child && ready) { toServer(message); return; }
        // Without a server there is nobody to notify, and a new one gets its own handshake.
        if (!child && !isRequest(message)) return;
        queue.push(message);
        if (child) return;
        startBehind();
    }

    function leave() {
        if (closing) return;
        closing = true;
        clearTimeout(idleTimer);
        stop(child);
        process.stdin.destroy();
    }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, leave);

    if (opts.prime) {
        initParams = { protocolVersion: opts.prime, capabilities: {}, clientInfo: { name: 'mcp-lazy', version: '1' } };
        load(opts.prime);
        const limit = setTimeout(leave, PRIME_MS);
        limit.unref();
        process.on('exit', () => {
            clearTimeout(limit);
            const ok = load(opts.prime) !== null && fresh && fresh.lists['tools/list'];
            process.stderr.write(ok ? `mcp-lazy: ${opts.name} saved, ${fresh.lists['tools/list'].tools.length} tools\n` : `mcp-lazy: ${opts.name} gave no tool list\n`);
            process.exitCode = ok ? 0 : 1;
        });
        if (!startBehind()) leave();
        else child.once('close', () => { clearTimeout(limit); leave(); });
        return;
    }

    readLines(process.stdin, fromClient);
    process.stdin.on('end', leave);
    process.stdin.on('error', leave);
    process.stdout.on('error', leave);
}

const USAGE = 'usage: node mcp-lazy.js --name <name> [--idle-min N] [--max-age-h N] [--cache-dir DIR] [--prime VERSION] -- <command> [args...]';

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
