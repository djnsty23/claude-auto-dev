#!/usr/bin/env node
'use strict';
// Suite for plugins/autodev-core/scripts/agy-fleet.js and the Antigravity
// multi-runtime support in plugins/autodev-core/scripts/check-brain-role.js.
//
// Drives both CLIs as subprocesses against an ephemeral localhost HTTP stub
// for product.v1.ConversationService (port 0) and isolated temp directories,
// never touching the user's real ~/.claude or ~/.gemini state.

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const FLEET_SCRIPT = path.join(ROOT, 'plugins', 'autodev-core', 'scripts', 'agy-fleet.js');
const ROLE_SCRIPT = path.join(ROOT, 'plugins', 'autodev-core', 'scripts', 'check-brain-role.js');
const WRITE_GUARD_HOOK = path.join(ROOT, 'plugins', 'autodev-core', 'hooks', 'coordinator-write-guard.js');
const STOP_REPORT_HOOK = path.join(ROOT, 'plugins', 'autodev-core', 'hooks', 'stop-brain-report.js');

process.on('uncaughtException', (err) => {
    console.error('FAIL (uncaught): ' + ((err && (err.stack || err.message)) || err));
    process.exitCode = 1;
});
process.on('unhandledRejection', (err) => {
    console.error('FAIL (rejection): ' + ((err && (err.stack || err.message)) || err));
    process.exitCode = 1;
});

let pass = 0;
let fail = 0;
const failures = [];
function check(label, ok, detail) {
    if (ok) {
        pass++;
        console.log('PASS  ' + label);
    } else {
        fail++;
        failures.push(label);
        console.log('FAIL  ' + label + (detail ? '  (' + detail + ')' : ''));
    }
}

function runNode(scriptPath, args, env, stdinText) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [scriptPath].concat(args), {
            env,
            stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d.toString('utf8'); });
        child.stderr.on('data', (d) => { err += d.toString('utf8'); });
        if (stdinText !== undefined) child.stdin.end(stdinText, 'utf8');
        child.on('close', (code) => resolve({ code, out, err }));
    });
}

function startStubServer(csrfToken) {
    const store = new Map();
    store.set('conv-live-1', {
        id: 'conv-live-1',
        metadata: {
            createTime: '2026-12-13T10:00:00Z',
            projectId: 'proj-alpha',
            tags: ['brain', 'fleet'],
        },
        annotations: {
            title: 'Brain 56',
            archived: false,
            pinned: true,
            starred: false,
            tags: ['brain'],
        },
        state: {
            summary: 'Fleet coordinator',
            runState: 'RUN_STATE_RUNNING',
            updateTime: '2026-12-13T13:00:00Z',
        },
    });
    store.set('conv-archived-2', {
        id: 'conv-archived-2',
        metadata: {
            createTime: '2026-12-12T08:00:00Z',
            projectId: 'proj-alpha',
            tags: ['worker'],
        },
        annotations: {
            title: 'Old Worker',
            archived: true,
            pinned: false,
        },
        state: {
            summary: 'Finished worker',
            runState: 'RUN_STATE_IDLE',
            updateTime: '2026-12-12T09:00:00Z',
        },
    });

    const requests = [];
    let createdSeq = 0;

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let body = {};
            try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
            requests.push({
                method: req.method,
                url: req.url,
                headers: req.headers,
                body,
            });

            const send = (status, obj) => {
                const text = JSON.stringify(obj);
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(text);
            };

            if (req.method !== 'POST') return send(405, { code: 'unimplemented', message: 'POST only' });
            if (req.headers['connect-protocol-version'] !== '1') {
                return send(400, { code: 'invalid_argument', message: 'missing Connect-Protocol-Version: 1' });
            }
            if (req.headers['x-antigravity-csrf-token'] !== csrfToken) {
                return send(403, { code: 'permission_denied', message: 'invalid csrf token' });
            }

            if (req.url === '/product.v1.ConversationService/ListConversations') {
                let items = Array.from(store.values());
                if (!body.includeArchived) items = items.filter((c) => !(c.annotations && c.annotations.archived));
                if (body.projectId) items = items.filter((c) => c.metadata && c.metadata.projectId === body.projectId);
                if (Array.isArray(body.tags) && body.tags.length) {
                    items = items.filter((c) => body.tags.every((t) => c.metadata && Array.isArray(c.metadata.tags) && c.metadata.tags.includes(t)));
                }
                if (typeof body.pageSize === 'number') items = items.slice(0, body.pageSize);
                return send(200, { conversations: items, nextPageToken: '' });
            }

            if (req.url === '/product.v1.ConversationService/GetConversation') {
                if (body.conversationId === 'conv-leak-test') {
                    // Deliberately echo the secret back in the HTTP error body to verify scrubbing.
                    return send(500, { code: 'internal', message: 'upstream failed with token=' + csrfToken });
                }
                const found = store.get(body.conversationId);
                if (!found) return send(404, { code: 'not_found', message: 'conversation not found' });
                return send(200, found);
            }

            if (req.url === '/product.v1.ConversationService/CreateConversation') {
                createdSeq++;
                const id = 'conv-spawned-' + createdSeq;
                const conv = {
                    id,
                    metadata: {
                        createTime: '2026-12-13T14:00:00Z',
                        projectId: body.projectId || '',
                        environmentId: body.environmentId || '',
                        tags: Array.isArray(body.tags) ? body.tags : [],
                    },
                    annotations: {
                        title: body.title || '',
                        archived: false,
                        pinned: false,
                    },
                    state: {
                        summary: body.title || '',
                        runState: 'RUN_STATE_RUNNING',
                        updateTime: '2026-12-13T14:00:00Z',
                    },
                    _receivedModel: body.model,
                    _receivedPrompt: body.prompt,
                };
                store.set(id, conv);
                return send(200, { conversation: conv });
            }

            if (req.url === '/product.v1.ConversationService/UpdateConversation') {
                const found = store.get(body.conversationId);
                if (!found) return send(404, { code: 'not_found', message: 'conversation not found' });
                found.annotations = Object.assign({}, found.annotations, body.annotations || {});
                return send(200, found);
            }

            return send(404, { code: 'unimplemented', message: 'unknown method: ' + req.url });
        });
    });

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                address: '127.0.0.1:' + addr.port,
                requests,
                store,
                close: () => new Promise((done) => server.close(done)),
            });
        });
    });
}

async function main() {
    const ROOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'test-agy-fleet-'));
    const FAKE_HOME = path.join(ROOT_TMP, 'home');
    const CLAUDE_CFG = path.join(FAKE_HOME, '.claude');
    const GEMINI_HOME = path.join(FAKE_HOME, '.gemini');
    const BRAIN_DIR = path.join(GEMINI_HOME, 'antigravity', 'brain');
    const SESSIONS_DIR = path.join(CLAUDE_CFG, 'sessions');
    const STORE_DIR = path.join(ROOT_TMP, 'store');

    fs.mkdirSync(BRAIN_DIR, { recursive: true });
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.mkdirSync(path.join(STORE_DIR, 'acct', 'bucket'), { recursive: true });

    // Seed Claude fixtures (own pid live, 999999 dead) for regression tests.
    const writeJson = (p, obj) => {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
    };
    writeJson(path.join(SESSIONS_DIR, process.pid + '.json'), { pid: process.pid, sessionId: 'cli-live', name: 'peer-live' });
    writeJson(path.join(SESSIONS_DIR, '999999.json'), { pid: 999999, sessionId: 'cli-dead', name: 'peer-dead' });
    writeJson(path.join(STORE_DIR, 'acct', 'bucket', 'local_desk-live.json'), { sessionId: 'local_desk-live', cliSessionId: 'cli-live', isArchived: false });
    writeJson(path.join(STORE_DIR, 'acct', 'bucket', 'local_desk-archived.json'), { sessionId: 'local_desk-archived', cliSessionId: 'cli-dead', isArchived: true, title: 'Archived Brain' });

    // Seed Antigravity disk fixtures (two conversations, one with transcript lines including a malformed line).
    const conv1Logs = path.join(BRAIN_DIR, 'conv-live-1', '.system_generated', 'logs');
    fs.mkdirSync(conv1Logs, { recursive: true });
    fs.writeFileSync(path.join(conv1Logs, 'transcript.jsonl'), [
        JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-13T10:00:00Z', content: 'Start Brain 56 coordination' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-13T11:00:00Z', content: 'Checking fleet status' }),
        '{malformed-jsonl-line',
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-13T12:30:00Z', content: 'Dispatched worker' }),
    ].join('\n') + '\n', 'utf8');

    const convDiskOnly = path.join(BRAIN_DIR, 'conv-disk-older');
    fs.mkdirSync(path.join(convDiskOnly, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(convDiskOnly, '.system_generated', 'logs', 'transcript.jsonl'),
        JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-10T08:00:00Z', content: 'Older session' }) + '\n',
        'utf8');

    const SECRET_TOKEN = 'csrf-secret-value-never-print-987654321';
    const stub = await startStubServer(SECRET_TOKEN);

    const baseEnv = () => {
        const env = {};
        for (const [k, v] of Object.entries(process.env)) {
            if (/^(ANTIGRAVITY_|AGY_|AUTODEV_BRAIN_ROLE_FILE$|AUTODEV_SESSIONS_DIR$|CLAUDE_CONFIG_DIR$|CLAUDE_SESSION_STORE$)/i.test(k)) continue;
            env[k] = v;
        }
        env.HOME = FAKE_HOME;
        env.USERPROFILE = FAKE_HOME;
        env.CLAUDE_CONFIG_DIR = CLAUDE_CFG;
        env.AGY_GEMINI_HOME = GEMINI_HOME;
        env.AUTODEV_SESSIONS_DIR = SESSIONS_DIR;
        env.CLAUDE_SESSION_STORE = STORE_DIR;
        return env;
    };

    const agyEnv = (extra) => Object.assign(baseEnv(), {
        ANTIGRAVITY_LS_ADDRESS: stub.address,
        ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
    }, extra || {});

    const noLeak = (r) => !r.out.includes(SECRET_TOKEN) && !r.err.includes(SECRET_TOKEN);

    try {
        // 1. --help and arg validation
        const help = await runNode(FLEET_SCRIPT, ['--help'], baseEnv());
        check('agy-fleet --help exits 0 and prints subcommands',
            help.code === 0 && /claim-brain/.test(help.out) && /inspect/.test(help.out) && /spawn/.test(help.out),
            'code=' + help.code);

        const noCmd = await runNode(FLEET_SCRIPT, [], baseEnv());
        check('agy-fleet with no command exits 2', noCmd.code === 2, 'code=' + noCmd.code);

        const badCmd = await runNode(FLEET_SCRIPT, ['bogus-cmd'], baseEnv());
        check('agy-fleet unknown command exits 2', badCmd.code === 2 && /unknown command/.test(badCmd.err), badCmd.err);

        const badFlag = await runNode(FLEET_SCRIPT, ['list', '--nope'], baseEnv());
        check('agy-fleet unknown flag exits 2', badFlag.code === 2 && /unknown option/.test(badFlag.err), badFlag.err);

        // 2. list via ConversationService stub
        const listSvc = await runNode(FLEET_SCRIPT, ['list', '--json', '--project', 'proj-alpha', '--tags', 'brain', '--page-size', '10'], agyEnv());
        const listSvcJson = listSvc.code === 0 ? JSON.parse(listSvc.out) : null;
        check('list via ConversationService excludes archived by default and filters project/tags',
            listSvc.code === 0 && listSvcJson && listSvcJson.source === 'service'
            && listSvcJson.conversations.length === 1 && listSvcJson.conversations[0].id === 'conv-live-1',
            listSvc.out + listSvc.err);
        check('  and never leaks CSRF token', noLeak(listSvc));

        const listIncl = await runNode(FLEET_SCRIPT, ['list', '--include-archived'], agyEnv());
        check('list --include-archived human output includes archived conversation',
            listIncl.code === 0 && /conv-live-1/.test(listIncl.out) && /conv-archived-2/.test(listIncl.out) && /archived/.test(listIncl.out),
            listIncl.out);

        // 3. list disk fallback when AGY env is absent
        const listDisk = await runNode(FLEET_SCRIPT, ['list', '--json'], baseEnv());
        const listDiskJson = listDisk.code === 0 ? JSON.parse(listDisk.out) : null;
        check('list without AGY env falls back to disk and sorts newest-first',
            listDisk.code === 0 && listDiskJson && listDiskJson.source === 'disk'
            && listDiskJson.conversations.length === 2
            && listDiskJson.conversations[0].id === 'conv-live-1'
            && listDiskJson.conversations[1].id === 'conv-disk-older'
            && listDiskJson.conversations[0].disk.entryCount === 4,
            listDisk.out + listDisk.err);

        const listDiskHuman = await runNode(FLEET_SCRIPT, ['list', '--gemini-home', path.join(ROOT_TMP, 'missing-gemini')], baseEnv());
        check('list disk fallback handles missing brain dir cleanly without crashing',
            listDiskHuman.code === 0 && /source=disk/.test(listDiskHuman.out) && /not readable/.test(listDiskHuman.out),
            listDiskHuman.out + listDiskHuman.err);

        // 4. inspect via ConversationService + transcript tail
        const inspSvc = await runNode(FLEET_SCRIPT, ['inspect', 'conv-live-1', '--lines', '2', '--json'], agyEnv());
        const inspSvcJson = inspSvc.code === 0 ? JSON.parse(inspSvc.out) : null;
        check('inspect via service returns conversation state and last N transcript entries',
            inspSvc.code === 0 && inspSvcJson && inspSvcJson.source === 'service'
            && inspSvcJson.conversation.id === 'conv-live-1'
            && inspSvcJson.conversation.state.runState === 'RUN_STATE_RUNNING'
            && inspSvcJson.transcript.totalLines === 4
            && inspSvcJson.transcript.entries.length === 2
            && inspSvcJson.transcript.entries[0].raw === '{malformed-jsonl-line'
            && inspSvcJson.transcript.entries[1].step_index === 2,
            inspSvc.out + inspSvc.err);

        const inspHuman = await runNode(FLEET_SCRIPT, ['inspect', 'conv-live-1', '--lines', '1'], agyEnv());
        check('inspect human-readable prints title, runState and transcript line',
            inspHuman.code === 0 && /Brain 56/.test(inspHuman.out) && /RUN_STATE_RUNNING/.test(inspHuman.out) && /Dispatched worker/.test(inspHuman.out),
            inspHuman.out);

        const inspDisk = await runNode(FLEET_SCRIPT, ['inspect', 'conv-disk-older', '--lines', '5', '--json'], baseEnv());
        const inspDiskJson = inspDisk.code === 0 ? JSON.parse(inspDisk.out) : null;
        check('inspect without AGY env reads disk fallback',
            inspDisk.code === 0 && inspDiskJson && inspDiskJson.source === 'disk'
            && inspDiskJson.conversation.id === 'conv-disk-older'
            && inspDiskJson.transcript.entries.length === 1,
            inspDisk.out + inspDisk.err);

        const inspMiss = await runNode(FLEET_SCRIPT, ['inspect', 'conv-no-such', '--json'], baseEnv());
        check('inspect missing conversation on disk exits 1 with not_found',
            inspMiss.code === 1 && /not_found/.test(inspMiss.out),
            inspMiss.out + inspMiss.err);

        const inspTraversal = await runNode(FLEET_SCRIPT, ['inspect', '../escape'], baseEnv());
        check('inspect rejects path traversal conversation id (exit 2)',
            inspTraversal.code === 2 && /valid <conversationId>/.test(inspTraversal.err),
            inspTraversal.err);

        // 5. Security: CSRF token never leaks even if server echoes it in an error body
        const leakTest = await runNode(FLEET_SCRIPT, ['inspect', 'conv-leak-test', '--json'], agyEnv());
        check('CSRF token is scrubbed even when echoed by upstream error response',
            leakTest.code === 1 && noLeak(leakTest) && /\[REDACTED\]/.test(leakTest.out),
            leakTest.out + leakTest.err);

        // 6. spawn via CreateConversation
        const promptFile = path.join(ROOT_TMP, 'brief.txt');
        fs.writeFileSync(promptFile, 'Run tests and report summary.\n', 'utf8');
        const spawned = await runNode(FLEET_SCRIPT, [
            'spawn', '--title', 'Worker PR 1', '--prompt-file', promptFile,
            '--project', 'proj-alpha', '--environment', 'env-main',
            '--model', 'pro', '--tags', 'worker,ci', '--json',
        ], agyEnv());
        const spawnedJson = spawned.code === 0 ? JSON.parse(spawned.out) : null;
        check('spawn reads prompt file and calls CreateConversation with model, project, tags',
            spawned.code === 0 && spawnedJson && spawnedJson.conversation
            && spawnedJson.conversation.id === 'conv-spawned-1'
            && spawnedJson.conversation._receivedModel === 'pro'
            && spawnedJson.conversation._receivedPrompt[0].text === 'Run tests and report summary.\n'
            && spawnedJson.conversation.metadata.projectId === 'proj-alpha'
            && spawnedJson.conversation.metadata.environmentId === 'env-main'
            && spawnedJson.conversation.metadata.tags.join(',') === 'worker,ci',
            spawned.out + spawned.err);
        check('  spawn never leaks CSRF token', noLeak(spawned));

        const badModel = await runNode(FLEET_SCRIPT, ['spawn', '--title', 'X', '--prompt-file', promptFile, '--model', 'opus'], agyEnv());
        check('spawn rejects unsupported model alias (exit 2)', badModel.code === 2 && /flash, pro, flash_lite/.test(badModel.err), badModel.err);

        const noEnvSpawn = await runNode(FLEET_SCRIPT, ['spawn', '--title', 'X', '--prompt-file', promptFile], baseEnv());
        check('spawn without AGY env exits 1 naming required env vars', noEnvSpawn.code === 1 && /ANTIGRAVITY_LS_ADDRESS/.test(noEnvSpawn.err), noEnvSpawn.err);

        // 7. tag via UpdateConversation
        const tagged = await runNode(FLEET_SCRIPT, [
            'tag', 'conv-spawned-1', '--title', 'Renamed Worker', '--pin', '--star', '--tags', 'done,reviewed', '--group', 'grp-1', '--json',
        ], agyEnv());
        const taggedJson = tagged.code === 0 ? JSON.parse(tagged.out) : null;
        check('tag updates title, pin, star, tags, group via UpdateConversation',
            tagged.code === 0 && taggedJson && taggedJson.conversation.annotations.title === 'Renamed Worker'
            && taggedJson.conversation.annotations.pinned === true
            && taggedJson.conversation.annotations.starred === true
            && taggedJson.conversation.annotations.tags.join(',') === 'done,reviewed'
            && taggedJson.conversation.annotations.conversationGroupId === 'grp-1',
            tagged.out + tagged.err);

        const untagged = await runNode(FLEET_SCRIPT, ['tag', 'conv-spawned-1', '--unpin', '--unstar', '--archive'], agyEnv());
        check('tag human-readable handles --unpin --unstar --archive',
            untagged.code === 0 && /updated conv-spawned-1/.test(untagged.out),
            untagged.out + untagged.err);

        const unarchived = await runNode(FLEET_SCRIPT, ['tag', 'conv-spawned-1', '--unarchive', '--json'], agyEnv());
        check('tag --unarchive clears archived flag',
            unarchived.code === 0 && JSON.parse(unarchived.out).conversation.annotations.archived === false,
            unarchived.out + unarchived.err);

        const conflictTag = await runNode(FLEET_SCRIPT, ['tag', 'conv-spawned-1', '--pin', '--unpin'], agyEnv());
        check('tag rejects conflicting --pin and --unpin (exit 2)', conflictTag.code === 2 && /cannot combine/.test(conflictTag.err), conflictTag.err);

        const emptyTag = await runNode(FLEET_SCRIPT, ['tag', 'conv-spawned-1'], agyEnv());
        check('tag with no annotation flags exits 2', emptyTag.code === 2, emptyTag.err);

        // 8. claim-brain: atomic write + full previous chain preservation
        const roleFile = path.join(ROOT_TMP, 'brain-role.json');
        const priorChain = {
            role: 'brain',
            session_id: 'cli-55',
            peer_name: '/brain',
            desktop_session_id: 'local_desk-55',
            claimed_at: '2026-12-12T08:19:17Z',
            home_repos: ['~/claude-auto-dev', '~/extra-repo'],
            source: 'Brain 55',
            previous: {
                role: 'brain',
                session_id: 'cli-54',
                source: 'Brain 54',
                previous: {
                    role: 'brain',
                    session_id: 'cli-53',
                    source: 'Brain 53',
                },
            },
        };
        writeJson(roleFile, priorChain);

        const claimed = await runNode(FLEET_SCRIPT, [
            'claim-brain',
            '--conversation-id', 'conv-live-1',
            '--cwd', '/tmp/worktree',
            '--source', 'Brain 56 test claim',
            '--role-file', roleFile,
            '--json',
        ], baseEnv());
        const claimedJson = claimed.code === 0 ? JSON.parse(claimed.out) : null;
        const writtenRole = JSON.parse(fs.readFileSync(roleFile, 'utf8'));
        const leftoverTmp = fs.readdirSync(ROOT_TMP).filter((f) => f.endsWith('.tmp'));
        check('claim-brain atomically writes role file with runtime=antigravity and leaves no .tmp',
            claimed.code === 0 && claimedJson && claimedJson.preservedPrevious === true
            && writtenRole.role === 'brain'
            && writtenRole.runtime === 'antigravity'
            && writtenRole.conversation_id === 'conv-live-1'
            && typeof writtenRole.claimed_at === 'string' && /Z$/.test(writtenRole.claimed_at)
            && writtenRole.cwd === '/tmp/worktree'
            && writtenRole.source === 'Brain 56 test claim'
            && writtenRole.home_repos.join(',') === '~/claude-auto-dev,~/extra-repo'
            && leftoverTmp.length === 0,
            JSON.stringify({ code: claimed.code, writtenRole, leftoverTmp }));
        check('  and preserves the entire nested previous chain verbatim',
            writtenRole.previous && writtenRole.previous.session_id === 'cli-55'
            && writtenRole.previous.previous && writtenRole.previous.previous.session_id === 'cli-54'
            && writtenRole.previous.previous.previous && writtenRole.previous.previous.previous.session_id === 'cli-53',
            JSON.stringify(writtenRole.previous));

        const freshRoleFile = path.join(ROOT_TMP, 'fresh', 'brain-role.json');
        const freshClaim = await runNode(FLEET_SCRIPT, [
            'claim-brain', '--home-repos', '~/repo-a,~/repo-b', '--role-file', freshRoleFile,
        ], Object.assign(baseEnv(), { ANTIGRAVITY_CONVERSATION_ID: 'conv-live-1' }));
        const freshRole = fs.existsSync(freshRoleFile) ? JSON.parse(fs.readFileSync(freshRoleFile, 'utf8')) : null;
        check('claim-brain creates fresh file from ANTIGRAVITY_CONVERSATION_ID and --home-repos',
            freshClaim.code === 0 && freshRole && freshRole.conversation_id === 'conv-live-1'
            && freshRole.home_repos.join(',') === '~/repo-a,~/repo-b' && !('previous' in freshRole),
            freshClaim.out + freshClaim.err);

        const corruptRole = path.join(ROOT_TMP, 'corrupt-role.json');
        fs.writeFileSync(corruptRole, '{broken', 'utf8');
        const refuseCorrupt = await runNode(FLEET_SCRIPT, ['claim-brain', '--conversation-id', 'conv-live-1', '--role-file', corruptRole], baseEnv());
        check('claim-brain refuses to overwrite a corrupt role file',
            refuseCorrupt.code === 1 && fs.readFileSync(corruptRole, 'utf8') === '{broken',
            refuseCorrupt.err);

        // 9. check-brain-role.js: Claude regression (runtime absent AND runtime: "claude")
        const claudeAbsentRole = path.join(ROOT_TMP, 'claude-absent-runtime.json');
        writeJson(claudeAbsentRole, { session_id: 'cli-live', peer_name: 'peer-live', desktop_session_id: 'local_desk-live' });
        const claudeExplicitRole = path.join(ROOT_TMP, 'claude-explicit-runtime.json');
        writeJson(claudeExplicitRole, { runtime: 'claude', session_id: 'cli-live', peer_name: 'peer-live', desktop_session_id: 'local_desk-live' });
        const claudeDeadRole = path.join(ROOT_TMP, 'claude-dead-runtime.json');
        writeJson(claudeDeadRole, { runtime: 'claude', session_id: 'cli-dead', peer_name: 'peer-dead', desktop_session_id: 'local_desk-archived' });

        const chkClaude1 = await runNode(ROLE_SCRIPT, ['--json', '--role', claudeAbsentRole], baseEnv());
        const chkClaude2 = await runNode(ROLE_SCRIPT, ['--json', '--role', claudeExplicitRole], baseEnv());
        const chkClaudeDead = await runNode(ROLE_SCRIPT, ['--status', '--role', claudeDeadRole], baseEnv());
        check('check-brain-role runtime absent -> ok (Claude regression unchanged)',
            chkClaude1.code === 0 && JSON.parse(chkClaude1.out).state === 'ok',
            chkClaude1.out);
        check('check-brain-role runtime="claude" -> ok (Claude regression unchanged)',
            chkClaude2.code === 0 && JSON.parse(chkClaude2.out).state === 'ok',
            chkClaude2.out);
        check('check-brain-role runtime="claude" dead record -> fault exit 2',
            chkClaudeDead.code === 2 && /FAULT dead-session/.test(chkClaudeDead.out) && /FAULT archived-desktop/.test(chkClaudeDead.out),
            chkClaudeDead.out);

        // 10. check-brain-role.js: runtime="antigravity" via ConversationService
        const chkAgyLive = await runNode(ROLE_SCRIPT, ['--json', '--role', roleFile], agyEnv());
        const chkAgyLiveJson = chkAgyLive.code === 0 ? JSON.parse(chkAgyLive.out) : null;
        check('check-brain-role runtime="antigravity" live via service -> ok exit 0',
            chkAgyLive.code === 0 && chkAgyLiveJson && chkAgyLiveJson.state === 'ok'
            && chkAgyLiveJson.population.mode === 'service'
            && chkAgyLiveJson.reach.usable.length === 1
            && chkAgyLiveJson.reach.usable[0].value === 'conv-live-1',
            chkAgyLive.out + chkAgyLive.err);

        const chkAgyLiveStatus = await runNode(ROLE_SCRIPT, ['--status', '--role', roleFile], agyEnv());
        check('  and --status prints OK and ConversationService population without leaking token',
            chkAgyLiveStatus.code === 0 && /^brain-role: OK/m.test(chkAgyLiveStatus.out)
            && /ConversationService/.test(chkAgyLiveStatus.out) && noLeak(chkAgyLiveStatus),
            chkAgyLiveStatus.out);

        const agyArchivedRole = path.join(ROOT_TMP, 'agy-archived.json');
        writeJson(agyArchivedRole, { role: 'brain', runtime: 'antigravity', conversation_id: 'conv-archived-2' });
        const chkAgyArch = await runNode(ROLE_SCRIPT, ['--status', '--role', agyArchivedRole], agyEnv());
        check('check-brain-role runtime="antigravity" archived via service -> fault exit 2',
            chkAgyArch.code === 2 && /^brain-role: FAULT/m.test(chkAgyArch.out)
            && /FAULT archived-conversation/.test(chkAgyArch.out)
            && /agy-fleet\.js claim-brain/.test(chkAgyArch.out),
            chkAgyArch.out);

        const agyMissingRole = path.join(ROOT_TMP, 'agy-missing.json');
        writeJson(agyMissingRole, { role: 'brain', runtime: 'antigravity', conversation_id: 'conv-does-not-exist' });
        const chkAgyMiss = await runNode(ROLE_SCRIPT, ['--json', '--role', agyMissingRole], agyEnv());
        const chkAgyMissJson = JSON.parse(chkAgyMiss.out || '{}');
        check('check-brain-role runtime="antigravity" missing via service -> fault unknown-conversation exit 2',
            chkAgyMiss.code === 2 && chkAgyMissJson.state === 'fault'
            && chkAgyMissJson.faults.some((f) => f.code === 'unknown-conversation'),
            chkAgyMiss.out);

        const chkAgyUnreach = await runNode(ROLE_SCRIPT, ['--json', '--role', roleFile], agyEnv({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' }));
        const chkAgyUnreachJson = JSON.parse(chkAgyUnreach.out || '{}');
        check('check-brain-role runtime="antigravity" unreachable service -> fault service-unreachable, token scrubbed',
            chkAgyUnreach.code === 2 && chkAgyUnreachJson.state === 'fault'
            && chkAgyUnreachJson.faults.some((f) => f.code === 'service-unreachable')
            && chkAgyUnreachJson.reach.unchecked.length === 1
            && noLeak(chkAgyUnreach),
            chkAgyUnreach.out + chkAgyUnreach.err);

        const agyNoIdRole = path.join(ROOT_TMP, 'agy-noid.json');
        writeJson(agyNoIdRole, { role: 'brain', runtime: 'antigravity' });
        const chkAgyNoId = await runNode(ROLE_SCRIPT, ['--status', '--role', agyNoIdRole], agyEnv());
        check('check-brain-role runtime="antigravity" missing conversation_id -> fault exit 2',
            chkAgyNoId.code === 2 && /FAULT missing-conversation-id/.test(chkAgyNoId.out) && /population: not read/.test(chkAgyNoId.out),
            chkAgyNoId.out);

        const agyBadIdRole = path.join(ROOT_TMP, 'agy-badid.json');
        writeJson(agyBadIdRole, { role: 'brain', runtime: 'antigravity', conversation_id: '../outside' });
        const chkAgyBadId = await runNode(ROLE_SCRIPT, ['--json', '--role', agyBadIdRole], baseEnv());
        check('check-brain-role runtime="antigravity" invalid path conversation_id -> fault exit 2',
            chkAgyBadId.code === 2 && JSON.parse(chkAgyBadId.out).faults[0].code === 'invalid-conversation-id',
            chkAgyBadId.out);

        // 11. check-brain-role.js: runtime="antigravity" via disk fallback (no AGY env)
        const chkDiskOk = await runNode(ROLE_SCRIPT, ['--status', '--role', roleFile], baseEnv());
        check('check-brain-role runtime="antigravity" disk fallback live -> ok exit 0',
            chkDiskOk.code === 0 && /^brain-role: OK/m.test(chkDiskOk.out)
            && /antigravity via disk/.test(chkDiskOk.out) && /transcript: present/.test(chkDiskOk.out),
            chkDiskOk.out);

        const chkDiskMiss = await runNode(ROLE_SCRIPT, ['--json', '--role', agyMissingRole], baseEnv());
        check('check-brain-role runtime="antigravity" disk fallback missing -> fault unknown-conversation exit 2',
            chkDiskMiss.code === 2 && JSON.parse(chkDiskMiss.out).state === 'fault'
            && JSON.parse(chkDiskMiss.out).faults[0].code === 'unknown-conversation',
            chkDiskMiss.out);

        const chkDiskUnreadable = await runNode(ROLE_SCRIPT, [
            '--status', '--role', roleFile, '--gemini-home', path.join(ROOT_TMP, 'no-such-gemini'),
        ], baseEnv());
        check('check-brain-role runtime="antigravity" unreadable brain dir -> fault antigravity-store-unreadable',
            chkDiskUnreadable.code === 2 && /FAULT antigravity-store-unreadable/.test(chkDiskUnreadable.out)
            && /NO ADDRESS HERE WAS VERIFIED REACHABLE/.test(chkDiskUnreadable.out),
            chkDiskUnreadable.out);

        // 12. coordinator-write-guard.js: Antigravity Brain claim never bans Claude workers
        const homeRepo = path.join(ROOT_TMP, 'home-repo');
        const productRepo = path.join(ROOT_TMP, 'product-repo');
        fs.mkdirSync(homeRepo, { recursive: true });
        fs.mkdirSync(productRepo, { recursive: true });

        const guardAgyRole = path.join(ROOT_TMP, 'guard-agy-role.json');
        writeJson(guardAgyRole, {
            role: 'brain',
            runtime: 'antigravity',
            conversation_id: 'conv-live-1',
            home_repos: [homeRepo],
        });
        const guardMachineWideClaudeRole = path.join(ROOT_TMP, 'guard-claude-wide-role.json');
        writeJson(guardMachineWideClaudeRole, {
            role: 'brain',
            home_repos: [homeRepo],
        });
        const guardClaudeExplicitRole = path.join(ROOT_TMP, 'guard-claude-explicit-role.json');
        writeJson(guardClaudeExplicitRole, {
            role: 'brain',
            runtime: 'claude',
            session_id: 'worker-cli-1',
            home_repos: [homeRepo],
        });

        const workerCommitPayload = JSON.stringify({
            session_id: 'worker-cli-1',
            cwd: productRepo,
            tool_name: 'Bash',
            tool_input: { command: 'git commit -m "worker fix"' },
        });
        const guardEnv = (rf, extra) => Object.assign(baseEnv(), {
            AUTODEV_BRAIN_ROLE_FILE: rf,
            AI_AGENT: 'claude-code_agent',
            CLAUDE_CODE_ENTRYPOINT: 'cli',
        }, extra || {});

        const guardAgy = await runNode(WRITE_GUARD_HOOK, [], guardEnv(guardAgyRole), workerCommitPayload);
        check('coordinator-write-guard allows Claude worker commits when runtime="antigravity" holds Brain role',
            guardAgy.code === 0 && guardAgy.err === '',
            'code=' + guardAgy.code + ' err=' + guardAgy.err);

        const guardControlWide = await runNode(WRITE_GUARD_HOOK, [], guardEnv(guardMachineWideClaudeRole), workerCommitPayload);
        check('  control: absent runtime with no session_id still blocks foreign product commit (exit 2)',
            guardControlWide.code === 2 && /Blocked: this session holds the coordinator role/.test(guardControlWide.err),
            'code=' + guardControlWide.code + ' err=' + guardControlWide.err);

        const guardControlClaude = await runNode(WRITE_GUARD_HOOK, [], guardEnv(guardClaudeExplicitRole), workerCommitPayload);
        check('  control: runtime="claude" matching session_id still blocks foreign product commit (exit 2)',
            guardControlClaude.code === 2 && /Blocked: this session holds the coordinator role/.test(guardControlClaude.err),
            'code=' + guardControlClaude.code + ' err=' + guardControlClaude.err);

        const workerBypassPayload = JSON.stringify({
            session_id: 'worker-cli-1',
            cwd: productRepo,
            tool_name: 'Bash',
            tool_input: { command: 'git commit --no-verify -m "bypass"' },
        });
        const guardAgyBypass = await runNode(WRITE_GUARD_HOOK, [], guardEnv(guardAgyRole), workerBypassPayload);
        check('  and --no-verify ask still fires when runtime="antigravity"',
            guardAgyBypass.code === 0 && /"permissionDecision"\s*:\s*"ask"/.test(guardAgyBypass.out),
            'code=' + guardAgyBypass.code + ' out=' + guardAgyBypass.out);

        // 13. stop-brain-report.js: formats Antigravity conversation_id cleanly
        const gitRepo = path.join(ROOT_TMP, 'worker-git-repo');
        fs.mkdirSync(gitRepo, { recursive: true });
        const gitRun = (args) => execFileSync('git', args, {
            cwd: gitRepo,
            encoding: 'utf8',
            windowsHide: true,
            env: Object.assign({}, baseEnv(), {
                GIT_AUTHOR_NAME: 'Test',
                GIT_AUTHOR_EMAIL: 'test@invalid',
                GIT_COMMITTER_NAME: 'Test',
                GIT_COMMITTER_EMAIL: 'test@invalid',
            }),
        });
        gitRun(['init', '-q']);
        fs.writeFileSync(path.join(gitRepo, 'file.txt'), 'v1\n', 'utf8');
        gitRun(['add', 'file.txt']);
        gitRun(['commit', '-q', '-m', 'init']);

        const makeCommit = (content, msg) => {
            fs.writeFileSync(path.join(gitRepo, 'file.txt'), content, 'utf8');
            gitRun(['add', 'file.txt']);
            gitRun(['commit', '-q', '-m', msg]);
        };

        const runStopWithNewCommit = async (sessionId, rf, envExtra) => {
            const stateFile = path.join(ROOT_TMP, 'stop-state-' + sessionId + '.json');
            const env = Object.assign(baseEnv(), {
                AUTODEV_BRAIN_ROLE_FILE: rf,
                AUTODEV_BRAIN_REPORT_STATE: stateFile,
                AUTODEV_BRAIN_REPORT_COOLDOWN_MIN: '0',
            }, envExtra || {});
            const payload = JSON.stringify({ session_id: sessionId, cwd: gitRepo });
            const baseline = await runNode(STOP_REPORT_HOOK, [], env, payload);
            makeCommit('change-' + sessionId + '\n', 'commit ' + sessionId);
            const report = await runNode(STOP_REPORT_HOOK, [], env, payload);
            return { baseline, report };
        };

        const stopAgyDisk = await runStopWithNewCommit('w-agy-disk', guardAgyRole);
        const stopAgyDiskCtx = (() => {
            try { return JSON.parse(stopAgyDisk.report.out).hookSpecificOutput.additionalContext; } catch { return ''; }
        })();
        check('stop-brain-report formats live antigravity conversation_id (disk fallback, Claude worker env)',
            stopAgyDisk.baseline.code === 0 && stopAgyDisk.baseline.out === ''
            && stopAgyDisk.report.code === 0
            && /Message it before you go quiet: antigravity conversation `conv-live-1`/.test(stopAgyDiskCtx)
            && !/undefined|carries no address/.test(stopAgyDiskCtx),
            stopAgyDisk.report.out + stopAgyDisk.report.err);

        const stopAgySvc = await runStopWithNewCommit('w-agy-svc', guardAgyRole, {
            ANTIGRAVITY_LS_ADDRESS: stub.address,
            ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
        });
        const stopAgySvcCtx = (() => {
            try { return JSON.parse(stopAgySvc.report.out).hookSpecificOutput.additionalContext; } catch { return ''; }
        })();
        check('stop-brain-report formats live antigravity conversation_id (ConversationService) without leaking token',
            stopAgySvc.report.code === 0
            && /Message it before you go quiet: antigravity conversation `conv-live-1`/.test(stopAgySvcCtx)
            && noLeak(stopAgySvc.report),
            stopAgySvc.report.out + stopAgySvc.report.err);

        const stopAgyArch = await runStopWithNewCommit('w-agy-arch', agyArchivedRole, {
            ANTIGRAVITY_LS_ADDRESS: stub.address,
            ANTIGRAVITY_CSRF_TOKEN: SECRET_TOKEN,
        });
        const stopAgyArchCtx = (() => {
            try { return JSON.parse(stopAgyArch.report.out).hookSpecificOutput.additionalContext; } catch { return ''; }
        })();
        check('stop-brain-report escalates archived antigravity brain with archived-conversation fault',
            stopAgyArch.report.code === 0
            && /DOES NOT NAME A LIVE COORDINATOR/.test(stopAgyArchCtx)
            && /archived-conversation/.test(stopAgyArchCtx),
            stopAgyArch.report.out + stopAgyArch.report.err);

        const stopClaudeCtrl = await runStopWithNewCommit('w-claude-ctrl', claudeExplicitRole);
        const stopClaudeCtx = (() => {
            try { return JSON.parse(stopClaudeCtrl.report.out).hookSpecificOutput.additionalContext; } catch { return ''; }
        })();
        check('  control: stop-brain-report with runtime="claude" still formats desktop_session_id and peer_name',
            stopClaudeCtrl.report.code === 0
            && /desktop session id `local_desk-live`, peer name `peer-live`/.test(stopClaudeCtx),
            stopClaudeCtrl.report.out + stopClaudeCtrl.report.err);
    } finally {
        await stub.close();
        try { fs.rmSync(ROOT_TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp */ }
    }

    console.log('');
    console.log(pass + ' passed, ' + fail + ' failed');
    if (fail) {
        console.log('failed: ' + failures.join('; '));
        process.exitCode = 1;
    }
}

main();
