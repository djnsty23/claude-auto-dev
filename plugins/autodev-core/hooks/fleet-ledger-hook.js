#!/usr/bin/env node
'use strict';
/**
 * fleet-ledger-hook.js - PostToolUse on mcp__ccd_turn__wrap_up.
 *
 * Every desktop turn that did work ends with wrap_up, whose recap, ask and
 * blocked fields are what the turn left behind. This hook appends them to the
 * fleet ledger as one status event (scripts/fleet-ledger.js), so the
 * coordinator learns each session's state without opening it.
 *
 * Silent and fail-open: zero stdout and stderr, exit 0 on every path. One
 * O_APPEND write, no lock, no spawn. Writes nothing when neither the desktop
 * host id (CLAUDE_CODE_HOST_SESSION_ID) nor the payload's session_id is a real
 * id, so a fixture or a malformed payload leaves the ledger alone.
 */

const path = require('path');

function main(raw) {
    let payload;
    try { payload = JSON.parse(raw); } catch { return; }
    if (!payload || typeof payload !== 'object') return;
    const name = payload.tool_name || payload.toolName;
    if (name !== 'mcp__ccd_turn__wrap_up') return;
    const input = payload.tool_input || payload.toolInput || {};
    if (typeof input !== 'object') return;

    const ledger = require('../scripts/fleet-ledger.js');
    const host = process.env.CLAUDE_CODE_HOST_SESSION_ID;
    const hostId = ledger.HOST.test(host || '') ? host : null;
    const sessionId = ledger.UUID.test(payload.session_id || '') ? payload.session_id : null;
    if (!hostId && !sessionId) return;

    const ask = typeof input.ask === 'string' && input.ask.trim() ? input.ask : null;
    const blocked = input.blocked === true;
    let where = {};
    if (typeof payload.cwd === 'string') {
        try {
            const g = require('../scripts/git-head.js').gitHead(payload.cwd);
            where = { repo: g.repo, repoName: g.repoName, branch: g.branch };
        } catch { /* optional */ }
    }
    const cfg = process.env.CLAUDE_CONFIG_DIR;
    ledger.append({
        type: 'status', source: 'wrap_up', sessionId, hostId,
        account: cfg ? path.basename(cfg) : 'default',
        workerCode: process.env.AUTODEV_WORKER_CODE || null,
        state: blocked ? 'blocked' : 'idle',
        recap: typeof input.recap === 'string' ? input.recap : null,
        ask, blocked, blockedOn: blocked || ask ? 'operator' : null, held: false,
        ...where,
    });
}

let buf = '';
try {
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => {
        try { main(buf); } catch { /* fail open */ }
        process.exitCode = 0;
    });
    process.stdin.on('error', () => { process.exitCode = 0; });
} catch {
    process.exitCode = 0;
}
