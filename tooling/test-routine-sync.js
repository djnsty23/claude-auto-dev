#!/usr/bin/env node
'use strict';
// Suite for routine-sync.js. Every case spawns the CLI, because the exit code is the verdict.
// Expected values are literals, never derived from the script's own output.
// Run: node tooling/test-routine-sync.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const SCRIPT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'routine-sync.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routine-sync-'));
let total = 0; let failed = 0;
function check(name, ok, detail) { total++; if (!ok) { failed++; console.error(`FAIL ${name}${detail === undefined ? '' : ` -> ${JSON.stringify(detail)}`}`); } }

const H = 'claude-haiku-5-5';
const row = (taskId, cron, extra) => ({ taskId, title: taskId, cron, model: H, enabled: true, ...extra });
const task = (taskId, cronExpression, extra) => ({ taskId, cronExpression, model: H, enabled: true, ...extra });
const tasks = path.join(root, 'tasks');
for (const id of ['alpha', 'beta', 'gamma', 'delta', 'shared', 'held']) {
    fs.mkdirSync(path.join(tasks, id), { recursive: true });
    fs.writeFileSync(path.join(tasks, id, 'SKILL.md'), 'body\n');
}
const base = { excluded: [{ taskId: 'old' }], routines: [
    row('alpha', '0 7 * * *'),
    row('beta', '*/30 * * * *'),
    row('gamma', '7 */2 * * *', { enabled: false, pausedReason: 'board unreadable' }),
    row('shared', '37 */3 * * *', { altIds: ['shared-2'] }),
    row('held', '30 7 * * *', { ownerConfirm: true }),
    row('oneshot', 'manual')] };
const synced = [task('alpha', '0 7 * * *'), task('beta', '*/30 * * * *'), task('gamma', '9 9 * * *', { enabled: false }),
    task('shared-2', '37 */3 * * *'), task('held', undefined, { enabled: false }), task('old', '0 1 * * *'), task('stray', '0 2 * * *')];
function run(manifest, live, args = []) {
    const m = path.join(root, 'm.json'); const l = path.join(root, 'l.json');
    fs.writeFileSync(m, typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
    fs.writeFileSync(l, typeof live === 'string' ? live : JSON.stringify(live));
    const r = spawnSync(process.execPath, [SCRIPT, '--manifest', m, '--live', l, '--tasks-dir', tasks, ...args], { encoding: 'utf8', windowsHide: true });
    let out = null; try { out = JSON.parse(r.stdout); } catch { /* an exit 2 prints no JSON */ }
    return { status: r.status, out, err: r.stderr };
}
const live = (change) => change(JSON.parse(JSON.stringify(synced)));
const edit = (id, o) => live((ts) => ts.map((t) => (t.taskId === id ? { ...t, ...o } : t)));
const without = (id) => live((ts) => ts.filter((t) => t.taskId !== id));

try {
    let r = run(base, synced);
    check('in sync exits 0', r.status === 0 && r.out.inSync === true && r.out.actions.length === 0, r);
    check('counts the population', r.out.checked === 5 && r.out.live === 7, r.out);
    check('unmanaged names the stray and not the excluded row', JSON.stringify(r.out.unmanaged) === '[{"taskId":"stray","enabled":true}]', r.out.unmanaged);

    // All three planted defects at once.
    r = run(base, live((ts) => ts.filter((t) => t.taskId !== 'alpha').map((t) => (
        t.taskId === 'beta' ? { ...t, cronExpression: '*/10 * * * *' } : t.taskId === 'gamma' ? { ...t, enabled: true } : t))));
    check('planted drift exits 1', r.status === 1, r);
    check('exactly the three planted items', r.out.actions.map((a) => `${a.op}:${a.routine}`).join() === 'create:alpha,update:beta,pause:gamma', r.out.actions);
    const create = r.out.actions[0];
    check('create takes a free id and records it', create.taskId === 'alpha-2' && create.recordAltId === 'alpha-2', create);
    check('create carries cron, model and the shared file', create.cronExpression === '0 7 * * *' && create.model === H && create.prompt.includes('/alpha/SKILL.md') && !create.thenPause, create);
    check('update carries only the changed field', JSON.stringify(r.out.actions[1].set) === '{"cronExpression":"*/30 * * * *"}' && r.out.actions[1].was.cronExpression === '*/10 * * * *', r.out.actions[1]);
    check('pause quotes the manifest reason', r.out.actions[2].reason === 'board unreadable', r.out.actions[2]);

    r = run(base, edit('alpha', { model: 'claude-opus-5-5' }));
    check('wrong model is an update', r.status === 1 && r.out.actions[0].set.model === H, r.out);
    r = run(base, edit('alpha', { enabled: false }));
    check('a paused routine goes to the owner and is never switched on', r.status === 1 && r.out.actions.length === 0 && r.out.owner[0].routine === 'alpha', r.out);
    r = run(base, without('held'));
    check('ownerConfirm is created paused with no cron', r.status === 1 && r.out.actions[0].thenPause === true && r.out.actions[0].cronExpression === undefined, r.out);
    r = run(base, without('gamma'));
    check('a manifest pause is created paused with no cron', r.out.actions[0].thenPause === true && r.out.actions[0].cronExpression === undefined, r.out);
    r = run(base, edit('shared-2', { cronExpression: '1 1 * * *' }));
    check('an alternate id is graded and updated by its own name', r.out.actions[0].op === 'update' && r.out.actions[0].taskId === 'shared-2', r.out);
    r = run(base, [...synced, task('shared', '37 */3 * * *')]);
    check('two running registrations pause the second', r.out.actions.length === 1 && r.out.actions[0].op === 'pause' && r.out.actions[0].taskId === 'shared-2', r.out);
    r = run(base, [...synced, task('shared', '37 */3 * * *', { enabled: false })]);
    check('a paused twin is in sync', r.status === 0, r.out);
    r = run({ routines: [row('shared', '37 */3 * * *', { altIds: ['shared-2'] })] }, []);
    check('an altId already recorded is never reused', r.out.actions[0].taskId === 'shared-3', r.out);
    // Each taken id below is known to one source only, so each half of the check is held alone.
    fs.mkdirSync(path.join(tasks, 'alpha-2'));
    r = run(base, without('alpha'));
    check('a folder on disk that nobody registered is skipped', r.out.actions[0].taskId === 'alpha-3', r.out);
    r = run(base, [...without('alpha'), task('alpha-3', '0 2 * * *')]);
    check('an unmanaged live task with no folder is skipped', r.out.actions[0].taskId === 'alpha-4', r.out);
    fs.rmdirSync(path.join(tasks, 'alpha-2'));
    r = run({ routines: [row('gamma', '7 */2 * * *', { enabled: false, pausedReason: 'board unreadable', altIds: ['gamma-2'] })] }, [task('gamma', '7 */2 * * *'), task('gamma-2', '7 */2 * * *')]);
    check('a manifest pause stops every registration for the manifest reason', r.out.actions.map((a) => `${a.op}:${a.taskId}:${a.reason}`).join() === 'pause:gamma:board unreadable,pause:gamma-2:board unreadable', r.out.actions);
    r = run(base, synced, ['--include-manual']);
    check('manual rows count only on request, and a missing prompt file is the owner\'s', r.status === 1 && r.out.owner[0].routine === 'oneshot' && r.out.actions.length === 0, r.out);
    r = run({ routines: [row('alpha', 'manual')] }, synced, ['--include-manual']);
    check('a schedule no tool can clear goes to the owner', r.status === 1 && r.out.owner[0].routine === 'alpha', r.out);
    r = run({ routines: [...base.routines, row('delta', '0 3 * * *', { model: 'claude-opus-5-5' })] }, synced, ['--model', H]);
    check('--model limits the scope', r.status === 0 && r.out.checked === 5, r.out);

    for (const [name, m, l, args] of [
        ['live is not JSON', base, '{bad'], ['live is not an array', base, { tasks: [] }], ['live row without enabled', base, [{ taskId: 'alpha' }]],
        ['manifest is not JSON', '', synced], ['manifest is empty', { routines: [] }, synced],
        ['manifest names an id twice', { routines: [row('alpha', '0 7 * * *'), row('beta', '0 7 * * *', { altIds: ['alpha'] })] }, synced],
        ...[null, true, 7].flatMap((v) => [[`taskId is ${v}`, { routines: [row(v, '0 7 * * *')] }, synced], [`altIds holds ${v}`, { routines: [row('alpha', '0 7 * * *', { altIds: [v] })] }, synced]]),
        ['manifest id escapes the folder', { routines: [row('../x', '0 7 * * *')] }, synced], ['manifest cron is malformed', { routines: [row('alpha', 'daily')] }, synced],
        ['nothing in scope', base, synced, ['--model', 'none']], ['unknown flag', base, synced, ['--apply']]]) {
        r = run(m, l, args);
        check(`exit 2: ${name}`, r.status === 2 && r.out === null && r.err.startsWith('routine-sync:'), r);
    }
    r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', windowsHide: true });
    check('exit 2: no input', r.status === 2, r.status);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
console.log(`routine-sync: ${total} checks, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
