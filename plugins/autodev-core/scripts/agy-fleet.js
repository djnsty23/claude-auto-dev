#!/usr/bin/env node
'use strict';
/**
 * agy-fleet.js - CLI wrapper for Antigravity ConversationService and brain-role
 * claiming, with a read-only disk fallback for Claude Code and other runtimes.
 *
 * Calls http://<ANTIGRAVITY_LS_ADDRESS>/product.v1.ConversationService/<Method>
 * using Connect HTTP+JSON with x-antigravity-csrf-token from the environment.
 * When the Antigravity env vars are absent, `list` and `inspect` fall back to
 * reading <gemini-home>/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl.
 *
 * Never prints ANTIGRAVITY_CSRF_TOKEN or secrets to stdout or stderr.
 *
 * Usage:
 *   node agy-fleet.js list [--json] [--include-archived] [--page-size N] [--tags a,b] [--project <id>] [--gemini-home <dir>]
 *   node agy-fleet.js inspect <conversationId> [--lines N] [--json] [--service-only] [--gemini-home <dir>]
 *   node agy-fleet.js spawn --title <t> --prompt-file <f> [--project <id>] [--environment <id>] [--model flash|pro|flash_lite] [--tags a,b] [--json]
 *   node agy-fleet.js tag <conversationId> [--title <t>] [--pin|--unpin] [--archive|--unarchive] [--star|--unstar] [--tags a,b] [--group <id>] [--json]
 *   node agy-fleet.js claim-brain [--conversation-id <id>] [--cwd <dir>] [--home-repos a,b] [--source <text>] [--role-file <path>] [--json]
 *   node agy-fleet.js --help
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const claudePaths = require('./claude-paths.js');

const SERVICE_PREFIX = '/product.v1.ConversationService/';
const ALLOWED_MODELS = new Set(['flash', 'pro', 'flash_lite']);
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_INSPECT_LINES = 20;

const USAGE = [
    'Usage:',
    '  node agy-fleet.js list [--json] [--include-archived] [--page-size N] [--tags a,b] [--project <id>] [--gemini-home <dir>]',
    '  node agy-fleet.js inspect <conversationId> [--lines N] [--json] [--service-only] [--gemini-home <dir>]',
    '  node agy-fleet.js spawn --title <t> --prompt-file <f> [--project <id>] [--environment <id>] [--model flash|pro|flash_lite] [--tags a,b] [--json]',
    '  node agy-fleet.js tag <conversationId> [--title <t>] [--pin|--unpin] [--archive|--unarchive] [--star|--unstar] [--tags a,b] [--group <id>] [--json]',
    '  node agy-fleet.js claim-brain [--conversation-id <id>] [--cwd <dir>] [--home-repos a,b] [--source <text>] [--role-file <path>] [--json]',
    '  node agy-fleet.js --help',
].join('\n');

function geminiHomeDir(override, env) {
    const e = env || process.env;
    return path.resolve(override || e.AGY_GEMINI_HOME || path.join(claudePaths.homeDir(e), '.gemini'));
}

function brainDirPath(geminiHome) {
    return path.join(geminiHome, 'antigravity', 'brain');
}

function transcriptPath(geminiHome, convId) {
    return path.join(brainDirPath(geminiHome), convId, '.system_generated', 'logs', 'transcript.jsonl');
}

function isSafeConversationId(id) {
    if (typeof id !== 'string') return false;
    const s = id.trim();
    if (!s || s.length > 200) return false;
    if (/[\\/]/.test(s) || s === '.' || s === '..' || s.includes('..')) return false;
    return true;
}

function scrubSecret(text, secret) {
    const out = String(text == null ? '' : text);
    if (!secret || typeof secret !== 'string') return out;
    return out.split(secret).join('[REDACTED]');
}

function serviceConfig(env) {
    const e = env || process.env;
    const address = typeof e.ANTIGRAVITY_LS_ADDRESS === 'string' ? e.ANTIGRAVITY_LS_ADDRESS.trim() : '';
    const token = typeof e.ANTIGRAVITY_CSRF_TOKEN === 'string' ? e.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
    if (!address || !token) return null;
    return { address, token };
}

function callService(cfg, method, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
        const base = /^https?:\/\//i.test(cfg.address) ? cfg.address : 'http://' + cfg.address;
        let url;
        try {
            url = new URL(SERVICE_PREFIX + method, base.endsWith('/') ? base : base + '/');
        } catch (err) {
            const e = new Error('invalid ANTIGRAVITY_LS_ADDRESS: ' + scrubSecret(err.message, cfg.token));
            e.errorCode = 'invalid_address';
            reject(e);
            return;
        }
        const body = JSON.stringify(payload || {});
        const mod = url.protocol === 'https:' ? https : http;
        const req = mod.request(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Connect-Protocol-Version': '1',
                'x-antigravity-csrf-token': cfg.token,
                'Content-Length': Buffer.byteLength(body),
            },
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let parsed = null;
                try { parsed = raw ? JSON.parse(raw) : {}; } catch { parsed = null; }
                const status = res.statusCode || 0;
                if (status >= 200 && status < 300) {
                    if (parsed === null) {
                        const e = new Error('ConversationService returned non-JSON response');
                        e.statusCode = status;
                        e.errorCode = 'invalid_response';
                        reject(e);
                        return;
                    }
                    resolve(parsed);
                    return;
                }
                const errCode = (parsed && parsed.code)
                    || (status === 404 ? 'not_found' : 'http_' + status);
                const rawMsg = (parsed && parsed.message) || raw.slice(0, 200) || ('HTTP ' + status);
                const e = new Error(scrubSecret(rawMsg, cfg.token));
                e.statusCode = status;
                e.errorCode = errCode;
                reject(e);
            });
        });
        req.setTimeout(timeoutMs || DEFAULT_TIMEOUT_MS, () => {
            const e = new Error('ConversationService request timed out');
            e.errorCode = 'timeout';
            req.destroy(e);
        });
        req.on('error', (err) => {
            const e = new Error(scrubSecret(err.message || String(err), cfg.token));
            e.errorCode = err.errorCode || err.code || 'network_error';
            reject(e);
        });
        req.write(body);
        req.end();
    });
}

function parseJsonLine(line) {
    try { return JSON.parse(line); } catch { return { raw: line }; }
}

function readTranscriptTail(filePath, limit) {
    if (!fs.existsSync(filePath)) {
        return {
            path: filePath,
            exists: false,
            totalLines: 0,
            entries: [],
            firstCreatedAt: null,
            lastCreatedAt: null,
            summary: null,
        };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const totalLines = lines.length;
    const first = totalLines > 0 ? parseJsonLine(lines[0]) : null;
    const last = totalLines > 0 ? parseJsonLine(lines[totalLines - 1]) : null;
    const n = Number.isInteger(limit) && limit >= 0 ? limit : DEFAULT_INSPECT_LINES;
    const slice = n > 0 ? lines.slice(-n).map(parseJsonLine) : [];
    let summary = null;
    if (first && typeof first.content === 'string' && first.content.trim()) {
        summary = first.content.trim().replace(/\s+/g, ' ').slice(0, 120);
    }
    return {
        path: filePath,
        exists: true,
        totalLines,
        entries: slice,
        firstCreatedAt: first && typeof first.created_at === 'string' ? first.created_at : null,
        lastCreatedAt: last && typeof last.created_at === 'string' ? last.created_at : null,
        summary,
    };
}

function listFromDisk(geminiHome) {
    const brainDir = brainDirPath(geminiHome);
    let dirEntries;
    try {
        dirEntries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
        return { source: 'disk', brainDir, readable: false, scanned: 0, conversations: [] };
    }
    const dirs = dirEntries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    const conversations = [];
    for (const d of dirs) {
        const convDir = path.join(brainDir, d.name);
        const tPath = transcriptPath(geminiHome, d.name);
        let dirStat;
        try { dirStat = fs.statSync(convDir); } catch { continue; }
        let tStat = null;
        try { tStat = fs.statSync(tPath); } catch { tStat = null; }
        const tail = tStat ? readTranscriptTail(tPath, 0) : null;
        const updateTime = (tail && tail.lastCreatedAt)
            || (tStat ? tStat.mtime.toISOString() : dirStat.mtime.toISOString());
        const createTime = (tail && tail.firstCreatedAt) || dirStat.birthtime.toISOString();
        conversations.push({
            id: d.name,
            metadata: { createTime },
            annotations: {},
            state: {
                summary: (tail && tail.summary) || '',
                runState: 'RUN_STATE_UNKNOWN',
                updateTime,
            },
            disk: {
                hasTranscript: Boolean(tStat),
                entryCount: tail ? tail.totalLines : 0,
                transcriptPath: tStat ? tPath : null,
            },
        });
    }
    conversations.sort((a, b) => String(b.state.updateTime).localeCompare(String(a.state.updateTime)));
    return {
        source: 'disk',
        brainDir,
        readable: true,
        scanned: dirs.length,
        conversations,
    };
}

function claimBrain(opts, env) {
    const e = env || process.env;
    const roleFile = path.resolve(
        opts.roleFile || e.AUTODEV_BRAIN_ROLE_FILE || path.join(claudePaths.configDir(e), 'brain-role.json')
    );
    const conversationId = String(opts.conversationId || e.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    if (!isSafeConversationId(conversationId)) {
        const err = new Error('claim-brain requires a valid --conversation-id or ANTIGRAVITY_CONVERSATION_ID');
        err.exitCode = 2;
        throw err;
    }

    let previous = null;
    if (fs.existsSync(roleFile)) {
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(roleFile, 'utf8'));
        } catch (readErr) {
            const err = new Error('existing role file at ' + roleFile + ' is not valid JSON: ' + readErr.message);
            err.exitCode = 1;
            throw err;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const err = new Error('existing role file at ' + roleFile + ' is not a JSON object');
            err.exitCode = 1;
            throw err;
        }
        previous = parsed;
    }

    const homeRepos = Array.isArray(opts.homeRepos) && opts.homeRepos.length
        ? opts.homeRepos
        : (previous && Array.isArray(previous.home_repos) && previous.home_repos.length
            ? previous.home_repos.slice()
            : ['~/claude-auto-dev']);

    const record = {
        role: 'brain',
        runtime: 'antigravity',
        conversation_id: conversationId,
        claimed_at: opts.claimedAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        cwd: opts.cwd || process.cwd(),
        home_repos: homeRepos,
        source: opts.source || 'Antigravity Brain claimed via agy-fleet.js',
    };
    if (previous) record.previous = previous;

    fs.mkdirSync(path.dirname(roleFile), { recursive: true });
    const tmpFile = roleFile + '.' + process.pid + '.tmp';
    try {
        fs.writeFileSync(tmpFile, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8' });
        fs.renameSync(tmpFile, roleFile);
    } catch (writeErr) {
        try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* cleanup */ }
        throw writeErr;
    }
    return { roleFile, record, preservedPrevious: Boolean(previous) };
}

function splitCsv(raw) {
    return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function parseArgs(argv) {
    const out = {
        cmd: null,
        positional: [],
        help: false,
        json: false,
        includeArchived: false,
        serviceOnly: false,
        geminiHome: null,
        lines: DEFAULT_INSPECT_LINES,
        pageSize: 20,
        title: null,
        promptFile: null,
        project: null,
        environment: null,
        model: 'flash',
        tags: null,
        pin: null,
        archive: null,
        star: null,
        group: null,
        conversationId: null,
        cwd: null,
        homeRepos: null,
        source: null,
        roleFile: null,
    };
    const VALID_CMDS = new Set(['list', 'inspect', 'spawn', 'tag', 'claim-brain']);
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => {
            const v = argv[++i];
            if (v === undefined) {
                const err = new Error(a + ' requires a value');
                err.exitCode = 2;
                throw err;
            }
            return v;
        };
        if (a === '--help' || a === '-h') { out.help = true; continue; }
        if (a === '--json') { out.json = true; continue; }
        if (a === '--include-archived') { out.includeArchived = true; continue; }
        if (a === '--service-only') { out.serviceOnly = true; continue; }
        if (a === '--gemini-home') { out.geminiHome = next(); continue; }
        if (a === '--lines') {
            const n = Number(next());
            if (!Number.isInteger(n) || n < 0) {
                const err = new Error('--lines must be a non-negative integer');
                err.exitCode = 2;
                throw err;
            }
            out.lines = n;
            continue;
        }
        if (a === '--page-size') {
            const n = Number(next());
            if (!Number.isInteger(n) || n < 1 || n > 100) {
                const err = new Error('--page-size must be an integer between 1 and 100');
                err.exitCode = 2;
                throw err;
            }
            out.pageSize = n;
            continue;
        }
        if (a === '--title') { out.title = next(); continue; }
        if (a === '--prompt-file') { out.promptFile = next(); continue; }
        if (a === '--project') { out.project = next(); continue; }
        if (a === '--environment') { out.environment = next(); continue; }
        if (a === '--model') { out.model = next(); continue; }
        if (a === '--tags') { out.tags = splitCsv(next()); continue; }
        if (a === '--group') { out.group = next(); continue; }
        if (a === '--pin') {
            if (out.pin === false) { const e = new Error('cannot combine --pin and --unpin'); e.exitCode = 2; throw e; }
            out.pin = true;
            continue;
        }
        if (a === '--unpin') {
            if (out.pin === true) { const e = new Error('cannot combine --pin and --unpin'); e.exitCode = 2; throw e; }
            out.pin = false;
            continue;
        }
        if (a === '--archive') {
            if (out.archive === false) { const e = new Error('cannot combine --archive and --unarchive'); e.exitCode = 2; throw e; }
            out.archive = true;
            continue;
        }
        if (a === '--unarchive') {
            if (out.archive === true) { const e = new Error('cannot combine --archive and --unarchive'); e.exitCode = 2; throw e; }
            out.archive = false;
            continue;
        }
        if (a === '--star') {
            if (out.star === false) { const e = new Error('cannot combine --star and --unstar'); e.exitCode = 2; throw e; }
            out.star = true;
            continue;
        }
        if (a === '--unstar') {
            if (out.star === true) { const e = new Error('cannot combine --star and --unstar'); e.exitCode = 2; throw e; }
            out.star = false;
            continue;
        }
        if (a === '--conversation-id') { out.conversationId = next(); continue; }
        if (a === '--cwd') { out.cwd = next(); continue; }
        if (a === '--home-repos') { out.homeRepos = splitCsv(next()); continue; }
        if (a === '--source') { out.source = next(); continue; }
        if (a === '--role-file') { out.roleFile = next(); continue; }
        if (a.startsWith('-')) {
            const err = new Error('unknown option: ' + a);
            err.exitCode = 2;
            throw err;
        }
        if (!out.cmd) {
            if (!VALID_CMDS.has(a)) {
                const err = new Error('unknown command: ' + a);
                err.exitCode = 2;
                throw err;
            }
            out.cmd = a;
        } else {
            out.positional.push(a);
        }
    }
    return out;
}

function formatList(res) {
    const lines = [];
    const count = res.conversations.length;
    if (res.source === 'disk') {
        lines.push('agy-fleet list (source=disk, brainDir=' + res.brainDir + ', scanned=' + res.scanned + ', count=' + count + ')');
        if (!res.readable) lines.push('  brain directory not readable');
    } else {
        lines.push('agy-fleet list (source=service, count=' + count + ')');
    }
    for (const c of res.conversations) {
        const title = (c.annotations && c.annotations.title) || (c.state && c.state.summary) || '(untitled)';
        const runState = (c.state && c.state.runState) || 'UNKNOWN';
        const updated = (c.state && c.state.updateTime) || '';
        const flags = [];
        if (c.annotations && c.annotations.pinned) flags.push('pinned');
        if (c.annotations && c.annotations.archived) flags.push('archived');
        if (c.metadata && Array.isArray(c.metadata.tags) && c.metadata.tags.length) flags.push('tags=' + c.metadata.tags.join(','));
        lines.push('  ' + c.id + '  ' + runState + '  ' + updated + '  ' + title + (flags.length ? '  [' + flags.join(' ') + ']' : ''));
    }
    return lines.join('\n') + '\n';
}

function formatInspect(res) {
    const lines = [];
    lines.push('agy-fleet inspect ' + res.conversationId + ' (source=' + res.source + ')');
    if (res.conversation) {
        const c = res.conversation;
        const title = (c.annotations && c.annotations.title) || (c.state && c.state.summary) || '(untitled)';
        lines.push('  title: ' + title);
        if (c.state && c.state.runState) lines.push('  runState: ' + c.state.runState);
        if (c.state && c.state.updateTime) lines.push('  updateTime: ' + c.state.updateTime);
        if (c.annotations && typeof c.annotations.archived === 'boolean') lines.push('  archived: ' + c.annotations.archived);
        if (c.annotations && typeof c.annotations.pinned === 'boolean') lines.push('  pinned: ' + c.annotations.pinned);
    }
    if (res.transcript) {
        lines.push('  transcript: ' + (res.transcript.exists ? res.transcript.totalLines + ' line(s), showing last ' + res.transcript.entries.length : 'absent'));
        for (const e of res.transcript.entries) {
            const label = [e.step_index != null ? '#' + e.step_index : null, e.source, e.type].filter(Boolean).join(' ');
            const text = typeof e.content === 'string' ? e.content.replace(/\s+/g, ' ').slice(0, 120) : JSON.stringify(e).slice(0, 120);
            lines.push('    ' + (label ? '[' + label + '] ' : '') + text);
        }
    }
    return lines.join('\n') + '\n';
}

async function cmdList(args, env) {
    const cfg = serviceConfig(env);
    let result;
    if (cfg) {
        const body = { pageSize: args.pageSize, includeArchived: Boolean(args.includeArchived) };
        if (args.project) body.projectId = args.project;
        if (args.tags && args.tags.length) body.tags = args.tags;
        const resp = await callService(cfg, 'ListConversations', body);
        result = {
            source: 'service',
            conversations: Array.isArray(resp.conversations) ? resp.conversations : [],
            nextPageToken: resp.nextPageToken || '',
        };
    } else {
        result = listFromDisk(geminiHomeDir(args.geminiHome, env));
    }
    return {
        code: 0,
        stdout: args.json ? JSON.stringify(result, null, 2) + '\n' : formatList(result),
        stderr: '',
    };
}

async function cmdInspect(args, env) {
    const convId = args.positional[0] || args.conversationId || '';
    if (!isSafeConversationId(convId)) {
        const err = new Error('inspect requires a valid <conversationId>');
        err.exitCode = 2;
        throw err;
    }
    const cfg = serviceConfig(env);
    const gHome = geminiHomeDir(args.geminiHome, env);
    let conversation = null;
    let source = 'disk';
    if (cfg) {
        source = 'service';
        const resp = await callService(cfg, 'GetConversation', { conversationId: convId });
        conversation = resp.conversation || resp;
    }
    const convDir = path.join(brainDirPath(gHome), convId);
    const dirExists = fs.existsSync(convDir) && fs.statSync(convDir).isDirectory();
    const transcript = args.serviceOnly
        ? null
        : readTranscriptTail(transcriptPath(gHome, convId), args.lines);

    if (!conversation && !dirExists) {
        const payload = {
            ok: false,
            errorCode: 'not_found',
            conversationId: convId,
            message: 'conversation ' + convId + ' not found on disk under ' + brainDirPath(gHome),
        };
        return {
            code: 1,
            stdout: args.json ? JSON.stringify(payload, null, 2) + '\n' : '',
            stderr: args.json ? '' : payload.message + '\n',
        };
    }
    if (!conversation && dirExists) {
        const st = fs.statSync(convDir);
        conversation = {
            id: convId,
            metadata: { createTime: (transcript && transcript.firstCreatedAt) || st.birthtime.toISOString() },
            annotations: {},
            state: {
                summary: (transcript && transcript.summary) || '',
                runState: 'RUN_STATE_UNKNOWN',
                updateTime: (transcript && transcript.lastCreatedAt) || st.mtime.toISOString(),
            },
        };
    }
    const result = { source, conversationId: convId, conversation, transcript };
    return {
        code: 0,
        stdout: args.json ? JSON.stringify(result, null, 2) + '\n' : formatInspect(result),
        stderr: '',
    };
}

async function cmdSpawn(args, env) {
    const cfg = serviceConfig(env);
    if (!cfg) {
        const err = new Error('spawn requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN');
        err.exitCode = 1;
        throw err;
    }
    if (!args.title || !args.title.trim()) {
        const err = new Error('spawn requires --title <text>');
        err.exitCode = 2;
        throw err;
    }
    if (!args.promptFile) {
        const err = new Error('spawn requires --prompt-file <path>');
        err.exitCode = 2;
        throw err;
    }
    if (!ALLOWED_MODELS.has(args.model)) {
        const err = new Error('--model must be one of: flash, pro, flash_lite');
        err.exitCode = 2;
        throw err;
    }
    let promptText;
    try {
        promptText = fs.readFileSync(args.promptFile, 'utf8');
    } catch (readErr) {
        const err = new Error('could not read --prompt-file ' + args.promptFile + ': ' + readErr.message);
        err.exitCode = 1;
        throw err;
    }
    if (!promptText.trim()) {
        const err = new Error('--prompt-file is empty: ' + args.promptFile);
        err.exitCode = 2;
        throw err;
    }
    const body = {
        title: args.title.trim(),
        model: args.model,
        prompt: [{ text: promptText }],
    };
    const projectId = args.project || (env && env.ANTIGRAVITY_PROJECT_ID) || '';
    if (projectId) body.projectId = projectId;
    if (args.environment) {
        if (!body.projectId) {
            const err = new Error('--environment requires --project (or ANTIGRAVITY_PROJECT_ID)');
            err.exitCode = 2;
            throw err;
        }
        body.environmentId = args.environment;
    }
    if (args.tags && args.tags.length) body.tags = args.tags;

    const resp = await callService(cfg, 'CreateConversation', body);
    const conversation = resp.conversation || resp;
    const out = args.json
        ? JSON.stringify({ conversation }, null, 2) + '\n'
        : 'spawned ' + (conversation.id || '(unknown)') + '  model=' + args.model + '  title=' + args.title.trim() + '\n';
    return { code: 0, stdout: out, stderr: '' };
}

async function cmdTag(args, env) {
    const cfg = serviceConfig(env);
    if (!cfg) {
        const err = new Error('tag requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN');
        err.exitCode = 1;
        throw err;
    }
    const convId = args.positional[0] || args.conversationId || '';
    if (!isSafeConversationId(convId)) {
        const err = new Error('tag requires a valid <conversationId>');
        err.exitCode = 2;
        throw err;
    }
    const annotations = {};
    if (args.title !== null) annotations.title = args.title;
    if (args.pin !== null) annotations.pinned = args.pin;
    if (args.archive !== null) annotations.archived = args.archive;
    if (args.star !== null) annotations.starred = args.star;
    if (args.tags !== null) annotations.tags = args.tags;
    if (args.group !== null) annotations.conversationGroupId = args.group;
    if (Object.keys(annotations).length === 0) {
        const err = new Error('tag requires at least one of --title, --pin/--unpin, --archive/--unarchive, --star/--unstar, --tags, --group');
        err.exitCode = 2;
        throw err;
    }
    const resp = await callService(cfg, 'UpdateConversation', { conversationId: convId, annotations });
    const conversation = resp.conversation || resp;
    const out = args.json
        ? JSON.stringify({ conversation }, null, 2) + '\n'
        : 'updated ' + (conversation.id || convId) + '  annotations=' + Object.keys(annotations).join(',') + '\n';
    return { code: 0, stdout: out, stderr: '' };
}

function cmdClaimBrain(args, env) {
    const res = claimBrain({
        conversationId: args.conversationId,
        cwd: args.cwd,
        homeRepos: args.homeRepos,
        source: args.source,
        roleFile: args.roleFile,
    }, env);
    const out = args.json
        ? JSON.stringify(res, null, 2) + '\n'
        : 'claimed brain-role at ' + res.roleFile
            + ' (runtime=antigravity, conversation_id=' + res.record.conversation_id
            + ', preservedPrevious=' + res.preservedPrevious + ')\n';
    return { code: 0, stdout: out, stderr: '' };
}

async function run(argv, env) {
    const e = env || process.env;
    const secret = typeof e.ANTIGRAVITY_CSRF_TOKEN === 'string' ? e.ANTIGRAVITY_CSRF_TOKEN : '';
    let args;
    try {
        args = parseArgs(argv);
    } catch (err) {
        return {
            code: err.exitCode || 2,
            stdout: '',
            stderr: scrubSecret(err.message, secret) + '\n' + USAGE + '\n',
        };
    }
    if (args.help || !args.cmd) {
        return {
            code: args.help ? 0 : 2,
            stdout: args.help ? USAGE + '\n' : '',
            stderr: args.help ? '' : USAGE + '\n',
        };
    }
    try {
        let res;
        if (args.cmd === 'list') res = await cmdList(args, e);
        else if (args.cmd === 'inspect') res = await cmdInspect(args, e);
        else if (args.cmd === 'spawn') res = await cmdSpawn(args, e);
        else if (args.cmd === 'tag') res = await cmdTag(args, e);
        else res = cmdClaimBrain(args, e);
        return {
            code: res.code,
            stdout: scrubSecret(res.stdout, secret),
            stderr: scrubSecret(res.stderr, secret),
        };
    } catch (err) {
        const code = err.exitCode || 1;
        const msg = scrubSecret(err.message || String(err), secret);
        if (args.json) {
            const payload = {
                ok: false,
                errorCode: err.errorCode || 'error',
                statusCode: err.statusCode || null,
                message: msg,
            };
            return { code, stdout: JSON.stringify(payload, null, 2) + '\n', stderr: '' };
        }
        return { code, stdout: '', stderr: 'agy-fleet: ' + msg + '\n' };
    }
}

module.exports = {
    USAGE,
    geminiHomeDir,
    brainDirPath,
    transcriptPath,
    isSafeConversationId,
    scrubSecret,
    serviceConfig,
    callService,
    readTranscriptTail,
    listFromDisk,
    claimBrain,
    parseArgs,
    run,
};

if (require.main === module) {
    run(process.argv.slice(2), process.env).then((res) => {
        if (res.stdout) process.stdout.write(res.stdout);
        if (res.stderr) process.stderr.write(res.stderr);
        process.exitCode = res.code;
    });
}
