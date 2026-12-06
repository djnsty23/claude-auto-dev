#!/usr/bin/env node
/**
 * test-capacity-commit.js - a gate is admitted only while free commit memory
 * covers its request plus the reserve (plugins/autodev-core/scripts/capacity.js).
 *
 * WHY. `[measured 2026-12-06]` With the commit comparison deleted from capacity.js,
 * or with other holders' commit left out of it, every other capacity suite still
 * passed: their fixtures squeeze disk and commit together, so the disk check
 * answered for both. Here the disk always has room, so only commit can refuse.
 *
 * The sizes are written out, not read from the subject: a gate asks for 6 GiB
 * and 8 GiB stay free, so 14 GiB is the line. Lowering either turns this red.
 *
 * Every ledger and lock is in a temp directory; the real ones are never touched.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

for (const k of Object.keys(process.env)) if (/^AUTODEV_(CAPACITY|GATE)/.test(k)) delete process.env[k];

const SCRIPTS = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const cap = require(path.join(SCRIPTS, 'capacity.js'));
const QUEUE = path.join(SCRIPTS, 'full-gate-queue.js');

const GIB = 1024 * 1024 * 1024;
const LINE = 14 * GIB; // 6 GiB asked + 8 GiB reserve
const temps = [];
let pass = 0, fail = 0;
function check(label, ok, got) {
    ok ? pass++ : fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `: ${JSON.stringify(got)}`}`);
}

/** A fresh ledger per case: a deferral changes what the next admit on it may do. */
function fixture(commitFreeBytes) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-commit-'));
    temps.push(dir);
    const base = path.join(dir, 'full-gate.lock');
    const probeFile = path.join(dir, 'probe.json');
    fs.writeFileSync(probeFile, JSON.stringify({ diskFreeBytes: 900 * GIB, diskTotalBytes: 1000 * GIB, commitFreeBytes }));
    const env = { ...process.env, AUTODEV_GATE_LOCK_PATH: base, AUTODEV_CAPACITY_PROBE_FILE: probeFile,
        AUTODEV_GATE_BOOT_CACHE: path.join(dir, 'boot.json'), AUTODEV_GATE_LINEAGE_PATH: path.join(dir, 'lineage') };
    return { dir, base, env };
}
const admitGate = (fx) => cap.admit({ cls: 'gate', path: fx.dir }, { base: fx.base, env: fx.env });

function wait(fx, extra = {}) {
    const r = spawnSync(process.execPath, [QUEUE, 'wait', '--pid', String(process.pid), '--what', 'fixture', '--repo', fx.dir,
        '--timeout-ms', '20000', '--lanes', '1'], { cwd: fx.dir, encoding: 'utf8', timeout: 60000, windowsHide: true,
        env: { ...fx.env, AUTODEV_CAPACITY_WAIT_MS: '0', AUTODEV_GATE_LOCK_POLL_MS: '50', ...extra } });
    return { status: r.status, err: r.stderr, locked: fs.existsSync(fx.base) };
}

try {
    // --- admission, with disk to spare throughout
    const room = admitGate(fixture(LINE));
    check('a gate is admitted at exactly 14 GiB of free commit', room.admitted === true, room);

    const short = admitGate(fixture(LINE - 1));
    check('one byte under 14 GiB defers', short.admitted === false && !short.unknown, short);
    check('  and the reason is commit alone, not disk', /commit/.test(short.why) && !/disk/.test(short.why), short.why);

    for (const [label, value] of [['threw', 'throw'], ['timed out', 'timeout'], ['gave NaN', 'nan'], ['gave null', null]]) {
        const r = admitGate(fixture(value));
        check(`a commit probe that ${label} defers as unknown`, r.admitted === false && r.unknown === true, r);
    }

    // --- what another holder reserved is not free
    const shared = fixture(LINE + 2 * GIB);
    const held = cap.admit({ cls: 'worker', path: shared.dir, diskBytes: GIB, commitBytes: 3 * GIB }, { base: shared.base, env: shared.env });
    check('setup: a worker holds 3 GiB of commit', held.admitted === true, held);
    const behind = admitGate(shared);
    check('a gate that fits the free figure but not the reservations defers', behind.admitted === false && /commit/.test(behind.why), behind);
    const alone = admitGate(fixture(LINE + 2 * GIB));
    check('  control: the same free figure with no holder admits', alone.admitted === true, alone);

    // --- through the queue a gate really waits in
    const ok = fixture(LINE);
    const took = wait(ok);
    check('wait: normal headroom takes the lock, exit 0', took.status === 0 && took.locked, took);

    const low = wait(fixture(LINE - 1));
    check('wait: low commit gives up as INDETERMINATE, exit 2', low.status === 2 && /INDETERMINATE/.test(low.err) && /capacity short for gate: commit/.test(low.err), low);
    check('  and the lock was not taken', low.locked === false, low);

    const blind = wait(fixture('throw'));
    check('wait: an unreadable commit figure gives up as INDETERMINATE, exit 2', blind.status === 2 && /INDETERMINATE/.test(blind.err) && /probe unknown: commit/.test(blind.err), blind);
    check('  and the lock was not taken', blind.locked === false, blind);
} finally {
    for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail > 0 ? 1 : 0;
