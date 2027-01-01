#!/usr/bin/env node
/**
 * test-capacity-darwin.js - the macOS commit probe in
 * plugins/autodev-core/scripts/capacity.js reads memory the system can hand
 * back, and still defers on a Mac that is short or cannot be read.
 *
 * WHY. `[measured 2027-01-01]` macOS fell through to os.freemem(), which counts
 * only unused pages: a 32 GiB Mac with about 10 GiB reclaimable read 0.1 GiB,
 * so no full gate could ever be admitted there.
 *
 * REAL is vm_stat's own output from that Mac. Every expected byte count is
 * written out by hand, never computed by the subject. vm_stat is replaced by
 * the probe's `run` option, so the suite runs on every platform. Each ledger
 * is in a temp directory.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

for (const k of Object.keys(process.env)) if (/^AUTODEV_(CAPACITY|GATE)/.test(k)) delete process.env[k];

const cap = require(path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'capacity.js'));

const GIB = 1024 * 1024 * 1024;
const temps = [];
let pass = 0, fail = 0;
function check(label, ok, got) {
    ok ? pass++ : fail++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `: ${JSON.stringify(got)}`}`);
}

const REAL = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    10952.
Pages active:                                 791616.
Pages inactive:                               788642.
Pages speculative:                              2396.
Pages throttled:                                   0.
Pages wired down:                             270072.
Pages purgeable:                               20070.
"Translation faults":                     4041087208.
Pages copy-on-write:                        79550079.
Pages zero filled:                        3850628449.
Pages reactivated:                         526261925.
Pages purged:                                9836473.
File-backed pages:                            634189.
Anonymous pages:                              948465.
Pages stored in compressor:                   324785.
Pages occupied by compressor:                 175599.
Decompressions:                            186343825.
Compressions:                              227709218.
Pageins:                                    92223993.
Pageouts:                                     567460.
Swapins:                                      243714.
Swapouts:                                     488373.
`;
// (10952 + 634189 + 20070) pages x 16384 = 10.15 GiB
const REAL_BYTES = 10898817024;

/** REAL with some counters replaced. Throws when a label is absent, so no case passes on an edit that missed. */
function edit(changes, text = REAL) {
    return Object.entries(changes).reduce((s, [label, v]) => {
        const re = new RegExp(`^${label}:\\s+\\d+\\.$`, 'm');
        if (!re.test(s)) throw new Error(`no line "${label}" to edit`);
        return s.replace(re, v === null ? 'removed' : `${label}: ${v}.`);
    }, text);
}

const calls = [];
const printing = (stdout) => (cmd, args, opts) => { calls.push({ cmd, opts }); return { status: 0, stdout }; };
const probe = (run) => cap.probeCommit({ platform: 'darwin', run });

/** Ask for a gate (6 GiB, with 8 kept free) on a Mac whose vm_stat is `run`, with disk to spare. */
function admitGate(run) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-darwin-'));
    temps.push(dir);
    const env = { ...process.env, AUTODEV_GATE_LOCK_PATH: path.join(dir, 'full-gate.lock'),
        AUTODEV_GATE_BOOT_CACHE: path.join(dir, 'boot.json'), AUTODEV_GATE_LINEAGE_PATH: path.join(dir, 'lineage') };
    return cap.admit({ cls: 'gate', path: dir }, { base: env.AUTODEV_GATE_LOCK_PATH, env,
        probe: () => ({ disk: { ok: true, freeBytes: 900 * GIB, totalBytes: 1000 * GIB, dev: 'fixture' }, commit: probe(run) }) });
}

try {
    // --- the figure
    const real = probe(printing(REAL));
    check('real vm_stat output reads free + file-backed + purgeable', real.ok === true && real.freeBytes === REAL_BYTES, real);
    check('  and it came from a bounded vm_stat call', calls.length === 1 && calls[0].cmd === '/usr/bin/vm_stat' && calls[0].opts.timeout > 0, calls);

    const intel = probe(printing(REAL.replace('page size of 16384', 'page size of 4096')));
    check('the page size is the one the output states', intel.ok === true && intel.freeBytes === REAL_BYTES / 4, intel);

    const anon = probe(printing(edit({ 'Pages inactive': 1500000, 'Pages active': 80258, 'Anonymous pages': 948465 })));
    check('more inactive pages with the same file cache add nothing', anon.freeBytes === REAL_BYTES, anon);
    const spec = probe(printing(edit({ 'Pages speculative': 202396 })));
    check('speculative pages are not counted on top of file-backed ones', spec.freeBytes === REAL_BYTES, spec);

    // --- admission
    // 20000 + 900000 + 20000 pages = 14.34 GiB, over the 14 GiB line, while free pages alone are 0.3 GiB.
    const room = admitGate(printing(edit({ 'Pages free': 20000, 'File-backed pages': 900000, 'Pages purgeable': 20000 })));
    check('a Mac with few free pages and 14.3 GiB reclaimable admits a gate', room.admitted === true, room);

    const tight = admitGate(printing(REAL));
    check('the measured Mac, 10.1 GiB reclaimable, defers on commit', tight.admitted === false && !tight.unknown && /commit 10\.2 GiB free/.test(tight.why), tight);

    // Apps hold 24 GiB, half of it inactive: memory_pressure would still call this Mac about 80% free.
    const full = admitGate(printing(edit({ 'Pages free': 4000, 'Pages active': 800000, 'Pages inactive': 800000, 'Pages purgeable': 1000, 'File-backed pages': 60000, 'Anonymous pages': 1540000 })));
    check('a Mac full of anonymous memory defers', full.admitted === false && !full.unknown && /commit 1\.0 GiB free/.test(full.why), full);

    // --- an unreadable probe defers, even when what can be read shows plenty
    const plenty = edit({ 'File-backed pages': 1500000 });
    check('control: that plenty admits when whole', admitGate(printing(plenty)).admitted === true, null);
    const bad = {
        'vm_stat cannot run': () => ({ error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), status: null }),
        'vm_stat times out': () => ({ error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), status: null, stdout: plenty }),
        'vm_stat exits 1 after printing': () => ({ status: 1, stdout: plenty }),
        'vm_stat is killed by a signal': () => ({ status: null, signal: 'SIGKILL', stdout: plenty }),
        'spawning throws': () => { throw new Error('boom'); },
        'the output is empty': printing(''),
        'the output is missing': printing(undefined),
        'the page size is missing': printing(plenty.replace(/ \(page size.*\)/, '')),
        'the page size is zero': printing(plenty.replace('16384', '0')),
        'the free count is missing': printing(edit({ 'Pages free': null }, plenty)),
        'the purgeable count is missing': printing(edit({ 'Pages purgeable': null }, plenty)),
        'the file-backed count is missing': printing(edit({ 'File-backed pages': null }, plenty)),
        'a count is not a number': printing(edit({ 'Pages free': 'n/a' }, plenty)),
        'a count is negative': printing(edit({ 'Pages free': '-5' }, plenty)),
        'a count is absurdly large': printing(edit({ 'File-backed pages': '18446744073709551615' }, plenty)),
    };
    for (const [label, run] of Object.entries(bad)) {
        const r = admitGate(run);
        check(`${label}: defers as unknown, on the commit probe`, r.admitted === false && r.unknown === true && /probe unknown: commit/.test(r.why), r);
    }

    // --- the real command, where there is one
    if (process.platform === 'darwin') {
        const live = cap.probeCommit();
        check('this Mac: the default probe reads vm_stat, within physical memory',
            live.ok === true && /vm_stat/.test(live.source) && live.freeBytes > 0 && live.freeBytes < os.totalmem(), live);
    } else console.log('SKIP  the live vm_stat read: not macOS');
} finally {
    for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* tmp */ } }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail > 0 ? 1 : 0;
