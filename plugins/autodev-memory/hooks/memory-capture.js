#!/usr/bin/env node
// PostToolUse hook (autodev-memory) — classify each tool call into an observation
// and surface a domain-knowledge brief the first time an area is touched.
//
// Split out of autodev-core's post-tool-typecheck.js: memory is an optional
// plugin, so it owns its own hook rather than being a dead branch inside core.
// Always exits 0 — capture must never disturb the tool result.

const fs = require('fs');
const path = require('path');

// Resolve bundled scripts relative to THIS plugin, not ~/.claude.
const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..');

let data;
try {
    data = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {
    process.exit(0);
}
// Valid JSON that is not an object (null, a number, a list) is no payload either.
if (!data || typeof data !== 'object' || Array.isArray(data)) process.exit(0);

// Both come from the hook payload. process.cwd() is the shell that spawned the
// hook, which is not guaranteed to be the project Claude is working in.
const cwd = data.cwd || process.cwd();
const harnessSessionId = data.session_id || null;
const carrier = require(path.join(PLUGIN_ROOT, 'scripts', 'session-carrier.js'));

try {
    const { stripPrivate, stringifyPrivate } = require(path.join(PLUGIN_ROOT, 'scripts', 'private-redaction.js'));
    // The classifier and the area throttle both derive text from these fields.
    // Filter before either path can discard tags through basename/normalization.
    const toolInput = JSON.parse(stringifyPrivate(data.tool_input || {}));
    const originalFilePath = (data.tool_input && data.tool_input.file_path) || '';
    // A redacted path is not a filesystem identity. Skip knowledge lookup and
    // its area marker when the source path is private; public paths still work.
    const filePath = typeof originalFilePath === 'string' && originalFilePath === toolInput.file_path
        ? originalFilePath : '';

    // ============================================================
    // Memory: Capture observation from tool usage
    // ============================================================
    try {
        const memDbPath = path.join(PLUGIN_ROOT, 'scripts', 'memory-db.js');
        const classifierPath = path.join(PLUGIN_ROOT, 'scripts', 'observation-classifier.js');

        if (fs.existsSync(memDbPath) && fs.existsSync(classifierPath)) {
            const memDB = require(memDbPath);
            const { classifyObservation } = require(classifierPath);

            if (memDB.isAvailable()) {
                const sessionId = carrier.read(cwd, harnessSessionId);
                const toolName = data.tool_name || '';
                // `tool_response` is the real payload key; `tool_output` is the 7.x
                // name and does not exist on the current CLI, so this read was
                // handing the classifier an empty string on every single call.
                // Kept as a fallback for older CLIs only.
                const rawResult = data.tool_response !== undefined ? data.tool_response : data.tool_output;
                const toolResult = (typeof rawResult === 'string'
                    ? stripPrivate(rawResult)
                    : (rawResult ? stringifyPrivate(rawResult) : '')).slice(0, 500);
                // The classifier used to take the observation's type and concept
                // from the user's last prompt. Measured 2026-09-08
                // (docs/evidence-memory-recall-2026-09-08.md), that produced a
                // keyword guess for the type and the prompt itself as the concept.
                // It now takes the cwd instead, to keep writes outside the project
                // out of the store.
                const obs = classifyObservation(toolName, toolInput, toolResult, { cwd });
                if (obs && sessionId) {
                    const { neutralizeDirectives } = require(path.join(PLUGIN_ROOT, 'scripts', 'untrusted-fence.js'));
                    const cleanObs = {
                        ...obs,
                        title: neutralizeDirectives(obs.title || ''),
                        concept: obs.concept ? neutralizeDirectives(obs.concept) : obs.concept,
                    };
                    memDB.saveObservation({
                        sessionId,
                        projectPath: cwd,
                        ...cleanObs
                    });
                }
            }
        }
    } catch (memErr) {
        // Memory capture is non-critical — never block tool execution
        process.stderr.write(`[Memory] capture error: ${memErr.message}\n`);
    }

    // ============================================================
    // Memory: Auto-surface a domain-knowledge brief the FIRST time an
    // area is edited in a session (roadmap §3.2 auto-injection).
    // Own try/catch, after capture, so it can never disturb typecheck
    // or capture. Throttled to once per (session, area) via a small
    // state file so it computes at most one brief per area per session.
    // ============================================================
    try {
        // Derive the AREA from the edited file's directory relative to cwd,
        // capped to the first 1-2 path segments (e.g. src/auth/login.js →
        // "src/auth", hooks/x.js → "hooks"). Root-level files / empty / "."
        // are skipped to avoid noise.
        // LIMITATION (monorepo over-broadening): the 2-segment cap collapses a
        // monorepo's `packages/foo/src/auth/login.js` to just `packages/foo`, so
        // all of a package's areas share one throttle key and one brief. This is
        // a deliberate simplicity trade-off, not a bug — documented in
        // skills/mem-search/references/knowledge-brief.md.
        //
        // Both sides are resolved through realpath first. On macOS a project
        // reached via a symlinked path (/var/folders/... → /private/var/...,
        // /tmp → /private/tmp) makes cwd and file_path disagree, and every edit
        // then looks like it lands outside the project — silently disabling
        // knowledge surfacing for that session.
        const realpath = (p) => {
            try { return fs.realpathSync(p); } catch { return p; }
        };

        let area = '';
        if (filePath) {
            const rel = path
                .relative(realpath(cwd), realpath(filePath))
                .replace(/\\/g, '/');
            if (rel && !rel.startsWith('..')) {
                const dir = path.posix.dirname(rel);
                if (dir && dir !== '.') {
                    area = dir.split('/').filter(Boolean).slice(0, 2).join('/');
                }
            }
        }

        if (area && area !== '.') {
            const memDbPath = path.join(PLUGIN_ROOT, 'scripts', 'memory-db.js');

            if (fs.existsSync(memDbPath)) {
                // Throttle on the HARNESS session id, not the memory session id.
                // It is always present in the payload, so surfacing stays
                // correctly scoped even when the carrier is missing.
                const sessionId = harnessSessionId || 'nosession';

                // THROTTLE — cheap state-file check FIRST. State file lives at
                // .claude/knowledge-surfaced, newline-separated "sessionId\tarea".
                //
                // APPENDED, NEVER REWRITTEN. Every session in this checkout shares
                // the file. It was rewritten to keep only the current session's
                // markers, which dropped every other session's lines, so those
                // sessions surfaced the same brief again, and a marker a peer
                // appended between the read and the rewrite was lost outright.
                // One small append is atomic. The file is bounded by starting
                // over once it passes SURFACED_CAP_BYTES, before it is read: the
                // whole cost is one repeat brief per session and area.
                //
                // NEVER THROUGH A LINK. The project is a cloned repository and
                // decides what .claude is. Every read, reset and append below
                // goes through workspace-state.js, which refuses a symlink or
                // junction anywhere on the path and any real path outside the
                // project. A refused state path skips the brief altogether:
                // without a throttle it would repeat on every edit, and the
                // refusal itself is not something to tell the user.
                const ws = require(path.join(PLUGIN_ROOT, 'scripts', 'workspace-state.js'));
                const STATE = ['.claude', 'knowledge-surfaced'];
                const SURFACED_CAP_BYTES = 64 * 1024;
                let state = ws.resolveFile(cwd, STATE);
                if (state && state.exists && state.size > SURFACED_CAP_BYTES) {
                    ws.removeFile(cwd, STATE);
                    state = ws.resolveFile(cwd, STATE);
                }
                // One record per line, two fields per record: a tab or line
                // break inside the area (a directory name can hold both) would
                // otherwise forge a second record.
                const field = (s) => String(s).replace(/[\t\r\n\u2028\u2029\u0085]+/g, ' ');
                const marker = `${field(sessionId)}\t${field(area)}`;
                let already = false;
                if (state && state.exists) {
                    const text = ws.readFile(cwd, STATE);
                    already = text !== null && text.split('\n').includes(marker);
                }

                if (state && !already) {
                    const memDB = require(memDbPath);
                    if (memDB.isAvailable()) {
                        const brief = memDB.knowledge(cwd, area, 500);
                        if (brief && brief.total > 0) {
                            const g = brief.groups || {};
                            // Most relevant first: decisions, then gotchas, then bugfixes, then changes.
                            const items = [
                                ...(g.decisions || []),
                                ...(g.gotchas || []),
                                ...(g.bugfixes || []),
                                ...(g.changes || [])
                            ].slice(0, 3);
                            // UNTRUSTED TEXT, FENCED. The area is a directory name
                            // from the open repository, and titles and concepts are
                            // stored observations that can quote anything a repo
                            // contained. Each value is flattened to one line, stripped
                            // of decoy fence tags and capped (area 80, title and
                            // concept 100, whole line 140 characters), then the brief
                            // goes inside the same nonce-tagged fence
                            // memory-session-start.js prints.
                            const { clip, createFence } = require(path.join(PLUGIN_ROOT, 'scripts', 'untrusted-fence.js'));
                            const LINE_CAP = 140;
                            const capLine = (s) => (s.length > LINE_CAP ? s.slice(0, LINE_CAP - 3) + '...' : s);
                            const out = [capLine(
                                `[Memory] Domain knowledge for ${clip(area, 80)} (${brief.total} note${brief.total === 1 ? '' : 's'}):`
                            )];
                            for (const r of items) {
                                let line = `[Memory]   - ${clip(r.title, 100)}`;
                                if (r.concept) line += `: ${clip(r.concept, 100)}`;
                                out.push(capLine(line));
                            }
                            // The brief is for the MODEL, so it goes where the model
                            // reads: stdout JSON additionalContext. It went to stderr
                            // until 2026-09-23, which on exit 0 reaches only the
                            // transcript view, so no brief was ever acted on.
                            process.stdout.write(JSON.stringify({
                                hookSpecificOutput: {
                                    hookEventName: 'PostToolUse',
                                    additionalContext: createFence('project memory database').fence(out),
                                },
                            }) + '\n');
                        }
                        // Record the area as surfaced ONLY when knowledge() returned a
                        // real result object. A real empty result (total === 0) is still
                        // recorded so an empty area is not recomputed every edit this
                        // session; but a transient DB failure / broken circuit
                        // (brief === null) is NOT recorded, so the next edit can retry.
                        if (brief !== null) ws.appendLine(cwd, STATE, marker);
                    }
                }
            }
        }
    } catch { /* auto-injection is best-effort — never disturb the hook */ }
} catch (err) {
    process.stderr.write(`[Memory] capture hook error: ${err.message}\n`);
}

// exitCode, not exit(): exit() can cut off the stdout write above when stdout
// is a pipe, and the brief would then never reach the model.
process.exitCode = 0;
