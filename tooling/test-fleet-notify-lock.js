#!/usr/bin/env node
// Tests for the single-instance lock and the deadline in
// plugins/autodev-core/scripts/fleet-notify.js.
// Run: node tooling/test-fleet-notify-lock.js
// Exits 1 on any failure, 0 if all pass.
//
// WHY. The scheduled task launches the notifier through wscript, which exits at
// once, so Task Scheduler cannot see a running pass and starts another every 10
// minutes. `[measured 2026-12-11]` six passes were alive at once, each holding
// 1.1 to 1.55 GB. The lock and the deadline are what stop that now, so each
// case runs the shipped script as a SUBPROCESS, exactly as the task does, never
// its pass() in-process: the lock lives in main(), which pass() bypasses.
//
// HERMETIC. Each case gets its own HOME, so the default lock path resolves into
// the fixture. The quota tripwire is off unless a case writes a stub, and the
// fixture has no transcripts that could toast, so a real (non --dry) pass here
// puts nothing on the screen.

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'fleet-notify.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-notify-lock-'));

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  (${detail})`}`);
    if (ok) pass++; else fail++;
}

function makeHome(name) {
    const home = path.join(ROOT, name);
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'proj'), { recursive: true });
    return home;
}
const lockFile = (home) => path.join(home, '.claude', 'autodev', 'locks', 'fleet-notify.lock');
const marker = (home) => path.join(home, 'state', '.notify-last-run.json');
const stateFile = (home) => path.join(home, 'state', '.notified.json');

function plant(home, holder) {
    fs.mkdirSync(path.dirname(lockFile(home)), { recursive: true });
    fs.writeFileSync(lockFile(home), typeof holder === 'string' ? holder : JSON.stringify(holder) + '\n');
}

function run(home, flags = [], extra = {}) {
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
        if (/^(AUTODEV_FLEET_DIR|AUTODEV_RUNTIME_DIR|BRAIN_CLOCK_CLAUDE_DIR|AUTODEV_FLEET_NOTIFY_LOCK|AUTODEV_FLEET_NOTIFY_DEADLINE_MS)$/i.test(k)) delete env[k];
    }
    Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'appdata'),
        AUTODEV_FLEET_STATE: stateFile(home),
        AUTODEV_QUOTA_TRIPWIRE: fs.existsSync(path.join(home, 'stub-tripwire.js')) ? path.join(home, 'stub-tripwire.js') : 'off',
        AUTODEV_QUOTA_STATE: path.join(home, 'state', 'quota-tripwire-state.json'),
        AUTODEV_FLEET_CONFIG_DIRS: '',
    }, extra);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [SUBJECT, ...flags], { encoding: 'utf8', env, timeout: 90000, windowsHide: true });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', ms: Date.now() - t0, error: r.error };
}

const ran = (r, home) => r.status === 0 && /\d+ transcripts, /.test(r.stdout) && fs.existsSync(marker(home));
const why = (r, home) => `exit ${r.status}, marker ${fs.existsSync(marker(home))}, stdout ${JSON.stringify(r.stdout.slice(0, 120))}, stderr ${JSON.stringify(r.stderr.slice(0, 120))}`;

// A pid that is not alive. A just-exited child's pid can be handed out again at
// once on Windows, so count down from a pid no supported OS assigns and confirm
// each one dead before use (as tooling/test-requeue-salvage.js does).
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
let nextDeadPid = 0x7FFFFFFC;
function deadPid() {
    for (;;) {
        const pid = nextDeadPid;
        nextDeadPid -= 4;
        if (!pidAlive(pid)) return pid;
    }
}

try {
    // ---- no lock: the pass runs and leaves no lock behind ----
    {
        const home = makeHome('free');
        const r = run(home);
        check('with no lock the pass runs', ran(r, home), why(r, home));
        check('...and removes its own lock on exit', !fs.existsSync(lockFile(home)), 'lock file left behind');
    }

    // ---- a live, young holder: exit 0, no output, no work ----
    {
        const home = makeHome('live');
        const holder = { pid: process.pid, startedAt: new Date().toISOString() };
        plant(home, holder);
        const r = run(home);
        check('a live young holder makes the pass exit 0', r.status === 0, why(r, home));
        check('...with no stdout and no stderr', r.stdout === '' && r.stderr === '', why(r, home));
        check('...and no work: no run marker written', !fs.existsSync(marker(home)), why(r, home));
        let after = null;
        try { after = JSON.parse(fs.readFileSync(lockFile(home), 'utf8')); } catch { /* asserted below */ }
        check('...and the holder keeps its lock', after && after.pid === holder.pid && after.startedAt === holder.startedAt,
            `lock now ${JSON.stringify(after)}`);
        const d = run(home, ['--dry']);
        check('under --dry the skip is said out loud', d.status === 0 && /another pass holds .* Nothing scanned/.test(d.stdout), why(d, home));
    }

    // ---- a dead holder is taken over ----
    {
        const home = makeHome('dead');
        const pid = deadPid();
        plant(home, { pid, startedAt: new Date().toISOString() });
        const r = run(home);
        check(`a dead holder (pid ${pid}) is taken over and the pass runs`, ran(r, home), why(r, home));
        check('...and the taken-over lock is released on exit', !fs.existsSync(lockFile(home)), 'lock file left behind');
    }

    // ---- a live holder older than the stale limit is taken over ----
    {
        const home = makeHome('stale');
        plant(home, { pid: process.pid, startedAt: new Date(Date.now() - 16 * 60000).toISOString() });
        const r = run(home);
        check('a live holder older than 15 minutes is taken over and the pass runs', ran(r, home), why(r, home));
    }

    // ---- pid 0 is no holder: process.kill(0, 0) signals the caller's own group ----
    {
        const home = makeHome('pid0');
        plant(home, { pid: 0, startedAt: new Date().toISOString() });
        const r = run(home);
        check('a lock naming pid 0 is taken over and the pass runs', ran(r, home), why(r, home));
    }

    // ---- an unreadable lock is taken over, not obeyed forever ----
    {
        const home = makeHome('garbage');
        plant(home, '{not json');
        const r = run(home);
        check('an unparseable lock is taken over and the pass runs', ran(r, home), why(r, home));
    }

    // ---- the deadline: a pass past it sends nothing and prunes nothing ----
    {
        const home = makeHome('deadline');
        const id = '11111111-1111-4111-8111-111111111111';
        // Not blocked, on purpose: a planted defect that ignores the deadline
        // must not put a real toast on the screen. The prune below is what
        // tells a full pass from a cut-short one.
        fs.writeFileSync(path.join(home, '.claude', 'projects', 'proj', id + '.jsonl'), JSON.stringify({
            sessionId: id, cwd: '/fixture', timestamp: new Date(Date.now() - 60 * 60000).toISOString(),
            message: { role: 'assistant', content: 'done' },
        }) + '\n');
        // A key for a session this pass never reaches. A full pass would prune
        // it, and that session would toast again when the next pass found it.
        fs.mkdirSync(path.dirname(stateFile(home)), { recursive: true });
        const before = JSON.stringify({ 'unscanned-session': '2026-12-11T00:00:00.000Z' }) + '\n';
        fs.writeFileSync(stateFile(home), before);
        const r = run(home, [], { AUTODEV_FLEET_NOTIFY_DEADLINE_MS: '0' });
        check('a pass past its deadline exits 0 and says it was cut short', r.status === 0 && /cut short .* Nothing sent, nothing pruned/.test(r.stdout), why(r, home));
        check('...leaves the dedup state byte for byte', fs.readFileSync(stateFile(home), 'utf8') === before, fs.readFileSync(stateFile(home), 'utf8'));
        let m = null;
        try { m = JSON.parse(fs.readFileSync(marker(home), 'utf8')); } catch { /* asserted below */ }
        // A 0 ms deadline is already reached before the first transcript.
        check('...and its run marker records that the scan stopped', m && m.cutShort === 'fleet scan', JSON.stringify(m));
        check('...with the milliseconds the scan took', m && m.ms && Number.isFinite(m.ms.scan), JSON.stringify(m));
    }

    // ---- the tripwire is not started when its timeout no longer fits ----
    {
        const home = makeHome('tripwire');
        // A tripwire that hangs synchronously for 30 s. Started, it would hold
        // the pass that long; skipped, the pass ends in a few seconds.
        fs.writeFileSync(path.join(home, 'stub-tripwire.js'),
            "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);\n");
        const r = run(home, [], { AUTODEV_FLEET_NOTIFY_DEADLINE_MS: '100000' });
        let m = null;
        try { m = JSON.parse(fs.readFileSync(marker(home), 'utf8')); } catch { /* asserted below */ }
        check('a tripwire whose 200 s timeout does not fit the deadline is skipped', m && m.quota === 'skipped: deadline', JSON.stringify(m));
        check('...so the hanging stub never holds the pass', r.ms < 20000, `pass took ${r.ms} ms`);
    }
} finally {
    fs.rmSync(ROOT, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
