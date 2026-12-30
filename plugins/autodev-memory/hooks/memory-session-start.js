#!/usr/bin/env node
// SessionStart hook (autodev-memory) — open a memory session and inject context
// carried over from previous sessions in this project.
//
// The memory session id is handed to the other hooks through a file keyed by the
// harness session id; see scripts/session-carrier.js for why it cannot be an
// environment variable. Always exits 0.

const fs = require('fs');
const path = require('path');

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..');

function readPayload() {
    try {
        if (process.stdin.isTTY) return {};
        const v = JSON.parse(fs.readFileSync(0, 'utf8'));
        // Valid JSON that is not an object (null, a number, a list) is no payload.
        return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
        return {};
    }
}

const payload = readPayload();
const cwd = payload.cwd || process.cwd();
const harnessSessionId = payload.session_id || null;

const context = [];

// ---------------------------------------------------------------------------
// Untrusted stored content — same shape as autodev-core's session-start hook.
//
// `next_steps` and `learned` are free text carried over from earlier sessions in
// this project, and an earlier session's notes can quote whatever a repo it was
// working in happened to contain. This hook runs before the first user turn, so
// anything here arrives pre-endorsed. Flatten it to one line, strip control
// characters, and fence the block as DATA. The existing 300-char slices stay as
// they are — the cap was never the missing part.
//
// The strip and the nonce-tagged fence live in scripts/untrusted-fence.js, which
// memory-capture.js uses too, so both hooks print one convention.
// It is loaded inside the try below: without it nothing untrusted is printed.
// ---------------------------------------------------------------------------
try {
    const { neutralizeDirectives: safe, createFence } = require(path.join(PLUGIN_ROOT, 'scripts', 'untrusted-fence.js'));
    const { fence } = createFence('project memory database');
    const memDbPath = path.join(PLUGIN_ROOT, 'scripts', 'memory-db.js');
    if (fs.existsSync(memDbPath)) {
        const memDB = require(memDbPath);

        if (memDB.isAvailable()) {
            const carrier = require(path.join(PLUGIN_ROOT, 'scripts', 'session-carrier.js'));

            const sessionId = memDB.startSession(cwd);
            if (sessionId) {
                try {
                    carrier.write(cwd, harnessSessionId, sessionId);
                } catch { /* non-critical — capture will no-op for this session */ }
            }

            // Carry forward what the last few sessions ended with.
            const recent = memDB.getRecentContext(cwd, 3);
            if (recent.length > 0) {
                const last = recent[0];
                const carried = [];
                if (last.next_steps) carried.push(`Last session's next steps: ${safe(last.next_steps).slice(0, 300)}`);
                if (last.learned) carried.push(`Last session learned: ${safe(last.learned).slice(0, 300)}`);
                if (carried.length > 0) {
                    context.push('Project memory: /mem-search for more.', fence(carried));
                }
            }
        }
    }
} catch { /* Memory is advisory and unreadable context adds nothing. */ }

if (context.length > 0) {
    process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
            hookEventName: 'SessionStart',
            additionalContext: context.join('\n'),
        },
    }));
}

process.exitCode = 0;
