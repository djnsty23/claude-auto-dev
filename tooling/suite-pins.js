#!/usr/bin/env node
'use strict';
// suite-pins.js: did the diff edit a suite pinned parallel, or a pin itself, and leave it stale?
//
// WHY. tooling/suite-isolation.json pins each parallel suite to the sha256 of the bytes
// that were reviewed. An edit without a re-pin turns test-hook-execution-evidence red when
// the suite covers a hook, and no static reach leads from one to the other, so gate:fast
// never selected it. `[measured 2026-12-06]` 279c4f77 landed that way: test-session-register.js
// was edited, its pin was not, and main went red on all three systems.
//
// Every parallel pin is hashed, so the population never depends on the diff. Only a stale
// pin the diff touches FAILS, through the suite's bytes or through its pin in the manifest:
// any other is someone else's, and is counted.
// The manifest reader and the hash are test-all-pool.js's own, the ones that demote a suite.
//
//   node tooling/suite-pins.js [--root DIR] [--base REF]
//
// Exit 0 no touched suite is stale, 1 one is, 2 the diff or the manifest cannot be read, or
// no pinned suite was hashed.

const path = require('path');
const { spawnSync } = require('child_process');
const pool = require('./test-all-pool.js');
const touchedSuites = require('./touched-suites.js');

/** The suites object of the manifest at `base`, or {} when there is none: then every pin is the diff's. */
function pinsAt(root, base) {
    const r = spawnSync('git', ['-C', root, 'show', `${base}:tooling/${pool.MANIFEST_FILE}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    try { return JSON.parse(r.stdout).suites || {}; } catch { return {}; }
}

/** `touched`: repo paths in the diff. `base`: the commit it starts from. Returns { status, pinned, hashed, stale, olderStale, error }. */
function grade(root, touched, base) {
    const dir = path.join(root, 'tooling');
    const r = { status: 'INDETERMINATE', pinned: 0, hashed: 0, stale: [], olderStale: 0, error: null };
    const manifest = pool.loadManifest(path.join(dir, pool.MANIFEST_FILE));
    if (manifest.error) { r.error = manifest.error; return r; }
    const inDiff = new Set(touched);
    const before = inDiff.has(`tooling/${pool.MANIFEST_FILE}`) ? pinsAt(root, base) : null;
    const repinned = (suite, entry) => {
        if (!before) return false;
        const was = before[suite];
        return !was || was.isolation !== entry.isolation || was.sha256 !== entry.sha256;
    };
    for (const [suite, entry] of manifest.suites) {
        if (entry.isolation !== 'parallel') continue;
        r.pinned++;
        const actual = pool.hashFile(path.join(dir, suite));
        if (actual !== null) r.hashed++;
        if (actual === entry.sha256) continue;
        if (inDiff.has(`tooling/${suite}`) || repinned(suite, entry)) r.stale.push({ suite, pin: entry.sha256, actual });
        else r.olderStale++;
    }
    if (r.hashed === 0) r.error = 'no pinned suite was hashed, so nothing was checked';
    else if (r.stale.length) r.status = 'FAIL';
    else r.status = 'PASS';
    return r;
}

function render(r) {
    const lines = [`suite pins: ${r.status}, ${r.hashed} of ${r.pinned} parallel pins hashed, ${r.stale.length} stale in this diff, ${r.olderStale} stale outside it.`];
    if (r.error) lines.push(`  ${r.error}`);
    for (const s of r.stale) lines.push(`  ✗ tooling/${s.suite}: pin ${s.pin}, file ${s.actual || 'unreadable or deleted'}. Review it and re-pin it in tooling/${pool.MANIFEST_FILE}.`);
    return lines.join('\n  ');
}

function main(argv = process.argv.slice(2)) {
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('usage: node tooling/suite-pins.js [--root DIR] [--base REF]');
        console.log('Fails when the diff edits a suite pinned parallel, or its pin, and leaves the pin stale.');
        return 0;
    }
    const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
    const root = path.resolve(val('--root', path.join(__dirname, '..')));
    const base = val('--base', 'origin/main');
    const t = touchedSuites.touchedFiles(root, base);
    if (!t) { console.error(`COULD NOT READ the diff against the merge base with ${base}`); return 2; }
    const r = grade(root, t.files, t.base);
    console.log(render(r));
    return { PASS: 0, FAIL: 1, INDETERMINATE: 2 }[r.status];
}

if (require.main === module) process.exitCode = main();

module.exports = { grade, render };
