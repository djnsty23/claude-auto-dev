#!/usr/bin/env node
'use strict';
/**
 * test-fleet-ledger-hook.js - subprocess suite for hooks/fleet-ledger-hook.js.
 *
 * The hook runs on every wrap_up in every session, so it must say nothing,
 * exit 0 on every input, and write exactly one ledger line only for a real id.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'hooks', 'fleet-ledger-hook.js');

let fails = 0;
function check(name, cond, detail) {
    if (cond) console.log(`  ok   ${name}`);
    else { fails++; console.log(`  FAIL ${name}${detail ? `\n       ${detail}` : ''}`); }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ledger-hook-'));
const LEDGER = path.join(root, 'ledger');
const UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const HOST = 'local_11111111-2222-4333-8444-555555555555';

function run(stdin, env) {
    const e = Object.assign({}, process.env, { AUTODEV_LEDGER_DIR: LEDGER, CLAUDE_CODE_HOST_SESSION_ID: '' }, env || {});
    return spawnSync(process.execPath, [HOOK], { input: stdin, encoding: 'utf8', timeout: 10000, env: e });
}
const lines = () => { try { return fs.readFileSync(path.join(LEDGER, 'events.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const wrap = (input, extra) => JSON.stringify(Object.assign({
    session_id: UUID, tool_name: 'mcp__ccd_turn__wrap_up', tool_input: Object.assign({ recap: 'Shipped the thing.' }, input || {}),
}, extra || {}));
const silent = (r) => r.status === 0 && r.stdout === '' && r.stderr === '';

let r = run(wrap());
check('a wrap_up with a real session id is silent', silent(r), JSON.stringify([r.status, r.stdout, r.stderr]));
let ev = lines().map((l) => JSON.parse(l));
check('it writes one status line', ev.length === 1 && ev[0].type === 'status' && ev[0].source === 'wrap_up' && ev[0].sessionId === UUID);
check('a plain recap is idle with no ask', ev[0].state === 'idle' && ev[0].ask === null && ev[0].blockedOn === null && ev[0].recap === 'Shipped the thing.');

r = run(wrap({ ask: 'Merge it?', blocked: true }), { CLAUDE_CODE_HOST_SESSION_ID: HOST });
ev = lines().map((l) => JSON.parse(l));
check('a blocked ask records blocked on the operator with the host id', silent(r) && ev.length === 2
    && ev[1].state === 'blocked' && ev[1].blockedOn === 'operator' && ev[1].ask === 'Merge it?' && ev[1].hostId === HOST);

// A fixture checkout, not this repo: the coverage sandbox copies the tree
// without its .git, and a real checkout's branch is whatever is checked out.
const checkout = path.join(root, 'fixture-repo');
fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
fs.mkdirSync(path.join(checkout, 'src'), { recursive: true });
fs.writeFileSync(path.join(checkout, '.git', 'HEAD'), 'ref: refs/heads/feature-x\n');
r = run(wrap({}, { cwd: path.join(checkout, 'src') }));
ev = lines().map((l) => JSON.parse(l));
check('a cwd inside a git checkout adds repo and branch', silent(r) && ev.length === 3
    && ev[2].repoName === 'fixture-repo' && ev[2].branch === 'feature-x', JSON.stringify(ev[2]));

const n = lines().length;
for (const [name, input] of [
    ['a fixture session id', wrap({}, { session_id: 'worker-cli' })],
    ['another tool', JSON.stringify({ session_id: UUID, tool_name: 'Bash', tool_input: {} })],
    ['a same-named tool on another server', JSON.stringify({ session_id: UUID, tool_name: 'mcp__other__wrap_up', tool_input: {} })],
    ['malformed stdin', '{not json'],
    ['empty stdin', ''],
    ['a null payload', 'null'],
    ['a string tool_input', JSON.stringify({ session_id: UUID, tool_name: 'mcp__ccd_turn__wrap_up', tool_input: 'x' })],
]) {
    r = run(input);
    check(`${name}: silent, nothing written`, silent(r) && lines().length === n, JSON.stringify([r.status, r.stderr]));
}

fs.writeFileSync(path.join(root, 'blocker'), 'x');
r = run(wrap(), { AUTODEV_LEDGER_DIR: path.join(root, 'blocker', 'sub') });
check('an unwritable ledger dir is still silent and exit 0', silent(r), JSON.stringify([r.status, r.stderr]));

const big = wrap({ recap: 'r'.repeat(100000) });
r = run(big);
ev = lines().map((l) => JSON.parse(l));
check('a huge recap is clipped, not refused', silent(r) && ev.length === n + 1 && ev[n].recap.length === 240);

fs.rmSync(root, { recursive: true, force: true });
console.log('');
console.log(fails ? `${fails} failed` : 'all passed');
process.exitCode = fails ? 1 : 0;
