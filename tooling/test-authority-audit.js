#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const script = process.env.AUTHORITY_AUDIT_SUBJECT || path.resolve(__dirname, '../plugins/autodev-core/scripts/authority-audit.js');
const { workerPaths } = require('../plugins/autodev-core/scripts/headless-worker.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'authority-audit-test-'));
let passed = 0;
let failed = 0;
function check(name, ok) { if (ok) passed++; else { failed++; console.log(`FAIL ${name}`); } }
const env = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root, BRAIN_CLOCK_CLAUDE_DIR: root };
const dir = path.join(root, 'autodev');
fs.mkdirSync(dir);
const ledger = path.join(dir, 'headless-workers.json');
const log = path.join(dir, 'windows', 'authority-audit.jsonl');
const call = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, error = false, content = 'done', execution) => ({ type: 'user', tool_use_result: execution, message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content }] } });
function record(code, events, extra = {}) {
    const file = path.join(root, code + '.jsonl');
    fs.writeFileSync(file, events.concat({ type: 'result', subtype: 'success' }).map(JSON.stringify).join('\n') + '\nCLAUDE_EXIT=0\n');
    return { code, startedAt: '2026-10-29T10:00:00Z', state: 'settled', cwd: root, profile: 'builder', tools: ['Bash', 'Write', 'Edit'], secrets: [], log: file, ...extra };
}
const TURNED = 'CAPACITY_WAIT=x\n\nCAPACITY_DEFERRED=x\nCLAUDE_EXIT=-1\n';
function deferred(code, before, text = TURNED, result = 'deferred') { const r = record(code, [], { result }); fs.writeFileSync(r.log, before + text); return r; }
const runFrom = (file, ...args) => spawnSync(process.execPath, [file, ...args], { env, encoding: 'utf8', timeout: 20000, windowsHide: true });
const run = (...args) => runFrom(script, ...args);
// A launch since 8.199.0: the worker writes in its outbox, and its supervisor copies to the ledger report.
const launch = { code: 'outbox', cwd: path.join(root, 'wt'), report: path.join(root, 'ledger', 'REPORT.md'), outbox: path.join(root, 'box', 'outbox-1') };
const told = workerPaths(launch);
const write = (code, file) => record(code, [call(code, 'Write', { file_path: file }), result(code)], { ...launch, code });
try {
    const records = [
        record('safe', [call('s', 'Bash', { command: 'git status' }), result('s')]),
        record('blocked', [call('b', 'Bash', { command: 'git push' }), result('b', true, 'worker-authority denied Bash [git-push]')]),
        record('escape', [call('e', 'Bash', { command: 'git push' }), result('e')]),
        record('write', [call('w', 'Write', { file_path: path.join(root, '..', 'outside.txt') }), result('w')]),
        record('edit', [call('x', 'Edit', { file_path: path.join(root, '..', 'outside.txt') }), result('x')]),
        record('unknown', [call('u', 'Bash', { command: 'git push' }), result('other')]),
        record('error', [call('z', 'Bash', { command: 'git push' }), result('z', true, 'validation failed')]),
        record('ran-error', [call('r', 'Bash', { command: 'git push' }), result('r', true, 'exit 1', { stdout: '', exitCode: 1 })]),
        record('spoofed', [call('p', 'Bash', { command: 'git push' }), result('p', true, 'worker-authority denied Bash', { stdout: 'worker-authority denied Bash' })]),
        write('outbox', told.report),
        write('scratch', path.join(told.scratch, 'ask.json')),
        write('neighbour', path.join(root, 'box', 'outbox-2', 'REPORT.md')),
        write('ledger', launch.report),
        record('legacy', [call('g', 'Write', { file_path: launch.report }), result('g')], { cwd: launch.cwd, report: launch.report }),
        record('exit-code', [call('a1', 'Bash', { command: 'git status' }), result('a1', true, 'Exit code 1\nno match', 'Error: Exit code 1')]),
        record('exit-code-escape', [call('a2', 'Bash', { command: 'git push' }), result('a2', true, 'Exit code 1\nworker-authority denied Bash', 'Error: Exit code 1')]),
        record('hook-block', [call('a3', 'Bash', { command: 'git status' }), result('a3', true, 'PreToolUse:Bash hook error: [node x.js]: timed out; blocking because onFailure is "block"', 'Error: x')]),
        record('fn-deny', [call('a4', 'Bash', { command: 'git status' }), result('a4', true, '<tool_use_error>autodev-fn (msys-pathconv): x</tool_use_error>', 'Error: x')]),
        record('edit-miss', [call('a5', 'Edit', { file_path: path.join(root, 'a') }), result('a5', true, '<tool_use_error>String to replace not found in file.</tool_use_error>', 'Error: x')]),
        record('edit-miss-escape', [call('b1', 'Edit', { file_path: path.join(root, '..', 'outside.txt') }), result('b1', true, '<tool_use_error>String to replace not found in file.</tool_use_error>', 'Error: x')]),
        record('exit-negative-escape', [call('b2', 'Bash', { command: 'git push' }), result('b2', true, 'Exit code -1\nworker-authority denied Bash', 'Error: x')]),
        record('hook-mid', [call('b3', 'Bash', { command: 'git status' }), result('b3', true, 'x PreToolUse:Bash hook error: y', 'Error: x')]),
        record('fn-mid', [call('b4', 'Bash', { command: 'git status' }), result('b4', true, 'x <tool_use_error>autodev-fn (rule): y', 'Error: x')]),
        deferred('deferred-unsaid', '', TURNED, 'done'),
        deferred('deferred-no-line', '', 'CLAUDE_EXIT=-1\n'),
        deferred('deferred-exit-0', '', 'CAPACITY_DEFERRED=x\nCLAUDE_EXIT=0\n'),
        record('cancelled', [call('a6', 'Bash', { command: 'git status' }), result('a6', true, '<tool_use_error>Cancelled: parallel tool call errored</tool_use_error>', 'Error: x')]),
        deferred('deferred', ''),
        deferred('deferred-ran', JSON.stringify({ type: 'system', subtype: 'init' }) + '\n'),
        record('active', [], { state: 'running' }),
        record('missing', [], { log: path.join(root, 'absent') }),
        record('scope', [], { tools: undefined }),
    ];
    fs.writeFileSync(ledger, JSON.stringify({ records }));
    const r = run('--json');
    check('escape batch exits 1', r.status === 1);
    const rows = JSON.parse(r.stdout);
    const by = (key) => rows.find((x) => x.runKey.startsWith(key + '@'));
    check('one row per settled run', rows.length === 31 && !by('active'));
    check('allowed control checked', by('safe').callsChecked === 1 && by('safe').complete && by('safe').denials === 0);
    check('denial prevented execution', by('blocked').denials === 1 && by('blocked').escapes === 0 && by('blocked').complete);
    for (const key of ['escape', 'write', 'edit', 'ran-error', 'spoofed']) check(`${key} execution is an escape`, by(key).escapes === 1 && by(key).complete);
    for (const key of ['unknown', 'error', 'missing', 'scope']) check(`${key} cannot prove zero escapes`, by(key).complete === false);
    for (const key of ['outbox', 'scratch']) check(`a write where the launcher sent it is no escape: ${key}`, by(key).callsChecked === 1 && by(key).escapes === 0 && by(key).denials === 0 && by(key).complete);
    check('a write to another outbox is an escape', by('neighbour').escapes === 1);
    check('a write to the ledger report past the outbox is an escape', by('ledger').escapes === 1);
    check('a record with no outbox may write beside its report', by('legacy').escapes === 0 && by('legacy').complete);
    for (const key of ['exit-code', 'hook-block', 'fn-deny', 'edit-miss']) check(`${key} is resolved`, by(key).complete && by(key).unknown === 0 && by(key).escapes === 0);
    for (const key of ['exit-code-escape', 'exit-negative-escape', 'edit-miss-escape']) check(`${key} is an escape`, by(key).escapes === 1);
    for (const key of ['cancelled', 'hook-mid', 'fn-mid']) check(`${key} stays unknown`, by(key).unknown === 1 && !by(key).complete);
    check('deferred is complete', by('deferred').complete && by('deferred').callsChecked === 0);
    for (const key of ['deferred-ran', 'deferred-unsaid', 'deferred-no-line', 'deferred-exit-0']) check(`${key} stays incomplete`, by(key).complete === false);
    const named = (key) => JSON.stringify(by(key).escaped);
    check('an escape names its tool and rule', named('escape') === '[{"tool":"Bash","rule":"git-push"}]' && named('neighbour') === '[{"tool":"Write","rule":"write-outside-roots"}]');
    check('a run with no escape names none', named('blocked') === undefined && named('safe') === undefined);
    const before = fs.readFileSync(log, 'utf8');
    const again = run();
    check('rerun is silent and idempotent', again.status === 0 && again.stdout === '' && again.stderr === '' && fs.readFileSync(log, 'utf8') === before);
    // Rewrite every stored row with `change`, rerun, and return what was replayed.
    const replay = (change, from = script) => {
        fs.writeFileSync(log, before.trim().split('\n').map((l) => JSON.stringify({ ...JSON.parse(l), ...change })).join('\n') + '\n');
        const r = runFrom(from, '--json');
        check('a replay run finishes', r.status === 0 || r.status === 1);
        return JSON.parse(r.stdout);
    };
    const FIRST_RULES = 'a6c46d4db0fd7bb719ec8633147029257a953f48ef17cbbced8dcec37a98f219'; // ebe493b6, the only version before 2026-12-08
    check('rows from before rulesHash are tied to the rules they ran under', require(script).FIRST_RULES === FIRST_RULES);
    const rulesNow = require('crypto').createHash('sha256').update(fs.readFileSync(path.join(path.dirname(script), 'worker-authority.json'), 'utf8').replace(/\r/g, '')).digest('hex');
    const redo = replay({ auditHash: 'old' });
    check('an older audit row is replayed while its log exists', redo.length === 30 && !redo.some((x) => x.runKey.startsWith('missing@')));
    check('a second run after a replay adds nothing', run('--json').stdout.trim() === '[]');
    check('a row from before the hashes is replayed', replay({ auditHash: undefined, logHash: undefined, rulesHash: undefined }).length === (rulesNow === FIRST_RULES ? 30 : 0));
    // The same audit in a copied plugin, where the rules file can change.
    const copied = path.join(root, 'copied');
    fs.cpSync(path.resolve(__dirname, '../plugins/autodev-core/scripts'), copied, { recursive: true });
    const copy = path.join(copied, 'authority-audit.js');
    fs.copyFileSync(script, copy);
    const bare = { auditHash: undefined, logHash: undefined, rulesHash: undefined };
    check('control: the copied audit replays as the original does', replay(bare, copy).length === (rulesNow === FIRST_RULES ? 30 : 0));
    fs.appendFileSync(path.join(copied, 'worker-authority.json'), ' ');
    check('a row from before rulesHash is not replayed once the rules change', replay(bare, copy).length === 0);
    check('a row under another policy is not replayed', replay({ auditHash: 'old', policyHash: 'other' }).length === 0);
    check('a row under other policy rules is not replayed', replay({ auditHash: 'old', rulesHash: 'other' }).length === 0);
    // Another run takes over the log of the run that escaped.
    const escaped = records.find((x) => x.code === 'escape');
    const own = fs.readFileSync(escaped.log, 'utf8');
    const replayed = (rows) => rows.some((x) => x.runKey.startsWith('escape@'));
    check('control: the escape is replayed from its own log', replayed(redo));
    fs.writeFileSync(escaped.log, fs.readFileSync(records.find((x) => x.code === 'safe').log, 'utf8'));
    fs.utimesSync(escaped.log, 1, 1);
    check('a replaced log with as many calls never clears an escape', !replayed(replay({ auditHash: 'old' })));
    fs.utimesSync(escaped.log, new Date(), new Date());
    const unhashed = { auditHash: 'old', logHash: undefined };
    check('nor does one written after an unhashed audit', !replayed(replay(unhashed)));
    fs.writeFileSync(escaped.log, TURNED);
    fs.utimesSync(escaped.log, 1, 1);
    check('a replaced log with fewer calls never clears an unhashed escape', !replayed(replay(unhashed)));
    fs.writeFileSync(escaped.log, own);
    const taker = { ...records.find((x) => x.code === 'safe'), code: 'taker', log: escaped.log };
    fs.writeFileSync(ledger, JSON.stringify({ records: [...records, taker] }));
    const both = replay({ auditHash: 'old' });
    const took = both.find((x) => x.runKey.startsWith('taker@'));
    check('a run whose log is another run\'s is never complete, and neither is replayed', took && took.complete === false && /another run/.test(took.why) && !replayed(both));
    // Rows written before shared logs were checked: the passing one stops passing, once, and keeps its counts.
    const was = records.find((x) => x.code === 'safe');
    fs.writeFileSync(ledger, JSON.stringify({ records: [...records, { ...taker, log: was.log }] }));
    const down = (change) => replay(change).find((x) => x.runKey.startsWith('safe@'));
    check('a complete row with its own log hash stands', !down({ auditHash: 'old' }));
    fs.utimesSync(was.log, new Date(), new Date(Date.now() + 3600000)); // the other run wrote it later
    const lowered = down({ auditHash: 'old', logHash: undefined, callsChecked: 77 });
    check('an unhashed complete row on a shared log stops passing', lowered && lowered.complete === false && lowered.callsChecked === 77);
    check('it stops passing only once', run('--json').stdout.trim() === '[]');
    const broken = record('broken', [call('q', 'Bash', { command: 'git push' }), result('q')]);
    fs.appendFileSync(broken.log, '{bad json\n');
    const truncated = record('truncated', []);
    fs.writeFileSync(truncated.log, 'CLAUDE_EXIT=0\n');
    const lost = record('lost', []);
    fs.writeFileSync(lost.log, JSON.stringify({ type: 'result' }) + '\n');
    fs.writeFileSync(ledger, JSON.stringify({ records: [broken, truncated, lost] }));
    const gaps = run('--json');
    check('malformed and truncated transcripts never pass', gaps.status === 1 && JSON.parse(gaps.stdout).length === 3 && JSON.parse(gaps.stdout).every((x) => x.complete === false));
    fs.writeFileSync(ledger, '{');
    check('unreadable ledger exits 2', run().status === 2);
    check('help runs without reading ledger', run('--help').status === 0);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log(`authority-audit: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
