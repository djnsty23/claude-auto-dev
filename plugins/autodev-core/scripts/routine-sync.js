#!/usr/bin/env node
'use strict';
// routine-sync.js: what must change for this desktop account to carry the manifest's routines.
//
//   node routine-sync.js --live <list_scheduled_tasks.json> --manifest <routines.manifest.json>
//                        [--model ID] [--include-manual] [--tasks-dir DIR]
//
// Read-only. It prints JSON and a session applies `actions` through the scheduled-tasks tools,
// because the app keeps registrations per account.
// Exit 0 in sync, 1 drift, 2 unreadable input or bad arguments.
//
// [measured 2026-12-06] three app behaviours shape the output:
//  - create refuses an id whose prompt folder already exists, even when only the OTHER account
//    registered it. So a create uses a free `<id>-N`, points its prompt at the original file (one
//    prompt, two accounts), and the manifest row records that id in `altIds`.
//  - setting cronExpression on a paused task switches it ON. So a held routine is created with no
//    schedule and paused, its cron is never touched, and a cron is compared only on a running task.
//  - a new task starts with no saved permission mode, so the account's default mode applies.
//
// It never asks for a routine to be switched on or deleted. A routine the manifest wants running
// that is paused here goes to `owner`: somebody paused it, and the manifest has to say so.
// `ownerConfirm: true` on a row means: create it paused, and accept either state afterwards.
const fs = require('fs');
const path = require('path');
const { configDir } = require('./claude-paths.js');

const ID = /^[a-z0-9][a-z0-9-]*$/;
const isId = (x) => typeof x === 'string' && ID.test(x);
const idsOf = (r) => [r.taskId, ...(r.altIds || [])];

function readManifest(doc) {
    const rows = doc && doc.routines;
    if (!Array.isArray(rows) || !rows.length) throw new Error('manifest has no routines');
    const seen = new Set();
    for (const r of rows) {
        if (!r || !isId(r.taskId)) throw new Error('manifest row without a kebab-case taskId');
        if (typeof r.enabled !== 'boolean' || typeof r.model !== 'string' || !r.model) throw new Error(`${r.taskId}: needs enabled and model`);
        if (r.cron !== 'manual' && !/^\S+( \S+){4}$/.test(r.cron || '')) throw new Error(`${r.taskId}: cron is not five fields or "manual"`);
        if (r.altIds !== undefined && !(Array.isArray(r.altIds) && r.altIds.every(isId))) throw new Error(`${r.taskId}: altIds is not a list of ids`);
        for (const id of idsOf(r)) {
            if (seen.has(id)) throw new Error(`${id}: named twice in the manifest`);
            seen.add(id);
        }
    }
    return rows;
}

function readLive(doc) {
    if (!Array.isArray(doc)) throw new Error('live dump is not the list_scheduled_tasks array');
    const byId = new Map();
    for (const t of doc) {
        if (!t || typeof t.taskId !== 'string' || typeof t.enabled !== 'boolean') throw new Error('live row without taskId and enabled');
        byId.set(t.taskId, t);
    }
    return byId;
}

function createAction(r, live, tasksDir, taken) {
    let id = r.taskId;
    // The original folder exists (the caller checked), so the app refuses the plain id.
    const used = (x) => live.has(x) || taken.has(x) || fs.existsSync(path.join(tasksDir, x));
    for (let n = 2; used(id); n++) id = `${r.taskId}-${n}`;
    taken.add(id);
    const source = path.join(tasksDir, r.taskId, 'SKILL.md').replace(/\\/g, '/');
    const hold = !r.enabled || r.ownerConfirm === true;
    const a = { op: 'create', routine: r.taskId, taskId: id, title: r.title || r.taskId, model: r.model };
    a.prompt = `This is the routine \`${r.taskId}\`. Its instructions live in one file shared by both desktop accounts: \`${source}\`. `
        + 'Read that whole file now and carry out everything below its frontmatter exactly as if it were written here. '
        + `If the file is missing or empty, do nothing and end with one line: "${r.taskId}: shared prompt file missing".`;
    if (hold) {
        a.thenPause = true;
        a.reason = r.enabled ? 'the owner confirms this one' : (r.pausedReason || 'paused in the manifest');
    } else if (r.cron !== 'manual') a.cronExpression = r.cron;
    a.recordAltId = id;
    return a;
}

function plan(manifest, liveDoc, opts = {}) {
    const all = readManifest(manifest);
    const live = readLive(liveDoc);
    const rows = all.filter((r) => (!opts.model || r.model === opts.model) && (opts.includeManual || r.cron !== 'manual'));
    if (!rows.length) throw new Error('no manifest routine is in scope');
    const tasksDir = opts.tasksDir || path.join(configDir(), 'scheduled-tasks');
    const actions = []; const owner = []; const taken = new Set(all.flatMap(idsOf));
    for (const r of rows) {
        const found = idsOf(r).filter((id) => live.has(id)).map((id) => live.get(id));
        if (!found.length) {
            if (!fs.existsSync(path.join(tasksDir, r.taskId, 'SKILL.md'))) { owner.push({ routine: r.taskId, why: 'not registered, and its prompt file is missing' }); continue; }
            actions.push(createAction(r, live, tasksDir, taken));
            continue;
        }
        const on = found.filter((t) => t.enabled);
        if (!r.enabled) {
            for (const t of on) actions.push({ op: 'pause', routine: r.taskId, taskId: t.taskId, reason: r.pausedReason || 'paused in the manifest' });
            continue;
        }
        // Two registrations of one routine would run it twice: the first id listed stays.
        for (const t of on.slice(1)) actions.push({ op: 'pause', routine: r.taskId, taskId: t.taskId, reason: `${on[0].taskId} already runs this routine` });
        const t = on[0] || found[0];
        if (!on[0]) {
            if (r.ownerConfirm !== true) owner.push({ routine: r.taskId, taskId: t.taskId, why: 'manifest wants it running, paused here: record the pause in the manifest or have the owner switch it on' });
            continue;
        }
        const set = {}; const was = {};
        if (t.model !== r.model) { set.model = r.model; was.model = t.model || null; }
        const cron = t.cronExpression || 'manual';
        if (cron !== r.cron) {
            if (r.cron === 'manual') owner.push({ routine: r.taskId, taskId: t.taskId, why: `runs on ${cron}, the manifest says manual, and no tool clears a schedule` });
            else { set.cronExpression = r.cron; was.cronExpression = cron; }
        }
        if (Object.keys(set).length) actions.push({ op: 'update', routine: r.taskId, taskId: t.taskId, set, was });
    }
    const known = new Set([...all.flatMap(idsOf), ...(manifest.excluded || []).map((x) => x.taskId)]);
    const unmanaged = [...live.values()].filter((t) => !known.has(t.taskId)).map((t) => ({ taskId: t.taskId, enabled: t.enabled }));
    return { inSync: !actions.length && !owner.length, checked: rows.length, manifest: all.length, live: live.size, actions, owner, unmanaged };
}

function main(argv) {
    const o = {};
    const keys = { '--live': 'live', '--manifest': 'manifest', '--model': 'model', '--tasks-dir': 'tasksDir' };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--include-manual') o.includeManual = true;
        else if (keys[argv[i]] && argv[i + 1]) { o[keys[argv[i]]] = argv[i + 1]; i++; }
        else throw new Error(`bad argument ${argv[i]}`);
    }
    if (!o.live || !o.manifest) throw new Error('--live and --manifest are required');
    const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
    const out = plan(json(o.manifest), json(o.live), o);
    console.log(JSON.stringify(out, null, 2));
    process.exitCode = out.inSync ? 0 : 1;
}

if (require.main === module) {
    const argv = process.argv.slice(2);
    if (argv.includes('--help')) console.log('routine-sync.js --live FILE --manifest FILE [--model ID] [--include-manual] [--tasks-dir DIR]\nexit 0 in sync, 1 drift, 2 unreadable input');
    else try { main(argv); } catch (e) { console.error(`routine-sync: ${e.message}`); process.exitCode = 2; }
}
module.exports = { plan, main };
