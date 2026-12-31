#!/usr/bin/env node
// Tests for autodev-core's advisory hook switches: plugin userConfig booleans.
//
// Ported from ECC's hook profiles on 2026-09-07
// (docs/evidence-ecc-comparison-2026-09-07.md) as one string, `hooks_profile`.
// Replaced 2026-09-13 by one boolean per advisory hook, because a boolean is
// the only userConfig type the Config tab renders as a fixed choice: the field
// schema is strict and has no enum (read out of the 2.1.270 binary, which also
// shows the env contract: key upper-cased, value `String(v)`, so off arrives
// as CLAUDE_PLUGIN_OPTION_<KEY>="false").
//
// The property this suite exists for is the SPLIT. A guard that honoured a
// switch would be a guard the model can switch off by asking the user for a
// setting, so the two lists below are exhaustive over hooks.json: every wired
// hook is in exactly one, each advisory hook reads its own switch, and the
// guarding ones read no plugin option at all. A new hook fails here until it
// is classified.
//
// Run: node tooling/test-hooks-profile.js

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'autodev-core');
const HOOKS = path.join(PLUGIN, 'hooks');
const OPTION = 'CLAUDE_PLUGIN_OPTION_';
const envKey = (key) => OPTION + key.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();

const cases = [];
const check = (label, ok, detail) => cases.push([label, ok, detail]);

// Hooks that only advise, each with the userConfig key that switches it off.
const ADVISORY = {
    'post-tool-typecheck.js': 'typecheck',
    'stop-typecheck.js': 'typecheck',
    'telemetry.js': 'telemetry',
    'context-depth-nudge.js': 'context_nudge',
    'inbox-notify.js': 'inbox_notify',
    'user-prompt-image-scan.js': 'image_scan',
    'instructions-loaded.js': 'instructions_ledger',
    // #200's Stop note: names a lost workflow run and its resume command, as a
    // systemMessage with no decision key. It advises.
    'stop-workflow-wall-note.js': 'workflow_wall_note',
    // #215's Stop nudge: asks for a fleet-intent claim and refreshes the OBSERVED block.
    // The nudge is advice, and the refreshed block has no reader — nothing in this repo
    // reads `record.observed`; `--read` recomputes the facts live. So it advises.
    'stop-intent-record.js': 'intent_record',
    // SessionStart note on the always-on rules: over budget, a required rule gone, or
    // conflicting styles. The block lives in instruction-envelope.js apply, not here.
    'instruction-envelope.js': 'instruction_envelope',
};
// Hooks that guard, block, or keep state the sprint and the Brain depend on.
const GUARDING = [
    'pre-tool-filter.js', 'coordinator-write-guard.js', 'panel-recommendation.js', 'peer-message-budget.js',
    'stop-auto-check.js', 'stop-brain-report.js', 'stop-failure-note.js', 'session-start.js',
    'agent-browser-cleanup.js', 'pre-compact.js', 'post-compact.js',
    // The fleet ledger's wrap_up writer: the Brain's digest and wake policy read what it records.
    'fleet-ledger-hook.js',
    // Refuses shared database writes that break the user's own schema. A switch
    // the model could flip would let it write past the rule it just broke.
    'artifact-write-guard.js',
    // Keeps the ledger peer-queue-check.js reads. A ledger with gaps would report
    // a lost message as never sent, so it has no switch either.
    'peer-send-ledger.js',
    // Refuses backgrounding in a headless worker, whose process exits with the
    // turn. A switch would let the model background past the rule.
    'headless-guard.js',
    // Keeps the cross-account session registry fleet-registry.js reads. A switch
    // would make a session invisible to the account dispatching it.
    'session-register.js',
    // Keeps the session's env files under the Bash command cap. Past it every
    // Bash call fails, so a switch would let a session turn off its own shell.
    'session-env-dedupe.js',
    // Refuses a package install in a worktree whose node_modules is hardlinked to the
    // main checkout's. A switch would let an install rewrite the main checkout's files.
    'shared-install-guard.js',
];

// ---------------------------------------------------------------- manifest

{
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8'));
    const cfg = manifest.userConfig || {};
    const keys = [...new Set(Object.values(ADVISORY))];
    check('plugin.json no longer declares the free-text hooks_profile', !('hooks_profile' in cfg));
    check('  and declares exactly one switch per advisory key', JSON.stringify(Object.keys(cfg).sort()) === JSON.stringify(keys.sort()), Object.keys(cfg));
    for (const k of keys) {
        const f = cfg[k];
        check(`  ${k} is a boolean defaulting to on, with a title and description`,
            !!f && f.type === 'boolean' && f.default === true && !!f.title && !!f.description, f);
    }
}

// ---------------------------------------------------------------- the split

{
    const cfg = JSON.parse(fs.readFileSync(path.join(HOOKS, 'hooks.json'), 'utf8'));
    const wired = new Set();
    for (const groups of Object.values(cfg.hooks || {})) {
        for (const g of groups) for (const h of g.hooks || []) {
            const a = (h.args || []).find((x) => /\/hooks\/[^/]+\.js$/.test(x));
            if (a) wired.add(path.basename(a));
        }
    }
    const classified = new Set([...Object.keys(ADVISORY), ...GUARDING]);
    const unclassified = [...wired].filter((w) => !classified.has(w));
    const stale = [...classified].filter((c) => !wired.has(c));
    check('every wired hook is classified advisory or guarding', unclassified.length === 0, unclassified);
    check('  and nothing in the lists has been unwired', stale.length === 0, stale);
    check('  and no hook is in both lists', Object.keys(ADVISORY).every((a) => !GUARDING.includes(a)));

    for (const [f, key] of Object.entries(ADVISORY)) {
        const src = fs.readFileSync(path.join(HOOKS, f), 'utf8');
        const read = [...new Set(src.match(/CLAUDE_PLUGIN_OPTION_[A-Z0-9_]+/g) || [])];
        check(`${f} reads its own switch and no other`, read.length === 1 && read[0] === envKey(key), read);
    }
    for (const f of GUARDING) {
        const src = fs.readFileSync(path.join(HOOKS, f), 'utf8');
        check(`${f} reads no plugin option (a guard the model could switch off is no guard)`, !src.includes(OPTION));
    }

    // A guard that runs out of time stops the call, so its limit has to outlast
    // a machine under load. `[measured 2026-12-22]` 268 of these stops in 30
    // days at 5 seconds, by guards that need about 60 ms. The limit is bounded
    // above too: a guard that hangs holds the call for all of it. One that runs
    // in the background cannot stop anything.
    const guards = (c) => (c.hooks.PreToolUse || []).flatMap((g) => (g.hooks || []).map((h) => ({ matcher: g.matcher, ...h })));
    const open = (c) => guards(c).filter((h) => h.onFailure !== 'block' || h.async || h.asyncRewake).map((h) => h.matcher);
    const hasty = (c) => guards(c).filter((h) => !(h.timeout >= 15 && h.timeout <= 30)).map((h) => `${h.matcher} ${h.timeout}`);
    check(`all ${guards(cfg).length} PreToolUse guards block when they fail or run out of time`, guards(cfg).length >= 7 && open(cfg).length === 0, open(cfg));
    check('  and each has between 15 and 30 seconds', hasty(cfg).length === 0, hasty(cfg));
    for (const tool of ['Read', 'Write', 'Edit', 'Bash', 'Monitor']) {
        const over = guards(cfg).filter((h) => new RegExp(`^(?:${h.matcher})$`).test(tool));
        check(`  and ${tool} is behind one that blocks`, over.length > 0 && over.every((h) => h.onFailure === 'block'), over);
    }
    const plant = (change) => { const c = JSON.parse(JSON.stringify(cfg)); change(c.hooks.PreToolUse); return c; };
    check('  planted: a write guard set to pass on failure is reported', open(plant((p) => { p[0].hooks[0].onFailure = 'allow'; })).length === 1);
    check('  planted: a shell guard with onFailure left out is reported', open(plant((p) => { delete p[3].hooks[1].onFailure; })).length === 1);
    check('  planted: a guard moved to the background is reported', open(plant((p) => { p[0].hooks[0].async = true; })).length === 1);
    check('  planted: a limit back at 5 seconds is reported', hasty(plant((p) => { p[3].hooks[0].timeout = 5; })).length === 1);

    for (const group of cfg.hooks.PreToolUse || []) {
        for (const hook of group.hooks || []) {
            const arg = (hook.args || []).find((x) => /\/hooks\/[^/]+\.js$/.test(x));
            const file = arg && path.basename(arg);
            check(`${file || group.matcher}: guarding PreToolUse hook fails closed when its command cannot run`,
                !!file && GUARDING.includes(file) && hook.type === 'command' && hook.onFailure === 'block', hook);
        }
    }
}

// The guard must sit where a `'use strict'` directive still counts: a
// statement inserted above the directive turns it into a no-op expression.
{
    for (const [f, key] of Object.entries(ADVISORY)) {
        const lines = fs.readFileSync(path.join(HOOKS, f), 'utf8').split('\n');
        const strict = lines.findIndex((l) => /^\s*['"]use strict['"];?\s*$/.test(l));
        const guard = lines.findIndex((l) => l.includes(envKey(key)) && /process\.exit\(0\)/.test(l));
        check(`${f}: the switch exits before any work`, guard >= 0, { guard });
        if (strict >= 0) check(`${f}: the switch sits below 'use strict'`, guard > strict, { strict, guard });
    }
}

// ---------------------------------------------------------------- behaviour

// Two advisory hooks with an observable side effect, each with a control run
// in a fresh directory, so neither case can pass on a hook that does nothing.
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'profile-test-')));
let n = 0;
const fresh = () => { const d = path.join(TMP, 'd' + ++n); fs.mkdirSync(d, { recursive: true }); return d; };
function runHook(file, dir, payload, options) {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: dir };
    for (const k of Object.keys(env)) if (k.startsWith(OPTION)) delete env[k];
    for (const [k, v] of Object.entries(options || {})) env[envKey(k)] = v;
    const r = spawnSync(process.execPath, [path.join(HOOKS, file)], {
        input: JSON.stringify(payload), encoding: 'utf8', cwd: dir, env,
    });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
const silent = (r) => r.status === 0 && r.stdout === '' && r.stderr === '';

{
    const payload = (dir) => ({
        hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' },
        tool_response: { stdout: '', stderr: '' }, session_id: 'x', cwd: dir, duration_ms: 1,
    });
    const reports = (dir) => {
        try { return fs.readdirSync(path.join(dir, '.claude', 'reports')).filter((f) => f.startsWith('telemetry-')); } catch { return []; }
    };
    const writes = (options) => { const d = fresh(); const r = runHook('telemetry.js', d, payload(d), options); return { r, count: reports(d).length }; };

    const off = writes({ telemetry: 'false' });
    check('telemetry=false writes no report', silent(off.r) && off.count === 0);
    check('  control: telemetry=true writes one', writes({ telemetry: 'true' }).count === 1);
    check('  and an unset switch reads as on', writes({}).count === 1);
    // Per-key, not global: switching a DIFFERENT hook off must not silence this one.
    check('  and another hook\'s switch does not reach it', writes({ context_nudge: 'false', typecheck: 'false' }).count === 1);
    // Only the exact value the host sends for off counts; anything else runs.
    check('  and a value the host never sends reads as on', writes({ telemetry: 'no' }).count === 1);
}

{
    const payload = { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/app.ts' } };
    const pendingIn = (dir) => fs.existsSync(path.join(dir, '.claude', '.typecheck-pending'));
    const project = () => { const d = fresh(); fs.writeFileSync(path.join(d, 'package.json'), '{"name":"p","scripts":{}}'); return d; };
    const off = project();
    const r = runHook('post-tool-typecheck.js', off, payload, { typecheck: 'false' });
    check('post-tool-typecheck with typecheck=false records nothing', silent(r) && !pendingIn(off));
    const on = project();
    runHook('post-tool-typecheck.js', on, payload, {});
    check('  control: with no switch set it records', pendingIn(on));
}

// ---------------------------------------------------------------- report

let pass = 0, fail = 0;
for (const [label, ok, detail] of cases) {
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + label + (ok || detail === undefined ? '' : '\n      -> ' + JSON.stringify(detail)));
    ok ? pass++ : fail++;
}
console.log(`\n${pass} passed, ${fail} failed`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(fail > 0 ? 1 : 0);
