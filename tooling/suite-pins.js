#!/usr/bin/env node
'use strict';
// suite-pins.js: did the diff edit a suite pinned parallel and leave its pin stale?
//
// WHY. tooling/suite-isolation.json pins each parallel suite to the sha256 of the bytes
// that were reviewed. An edit without a re-pin turns test-hook-execution-evidence red when
// the suite covers a hook, and no static reach leads from one to the other, so gate:fast
// never selected it. `[measured 2026-12-06]` 279c4f77 landed that way: test-session-register.js
// was edited, its pin was not, and main went red on all three systems.
//
// Every parallel pin is hashed, so the population never depends on the diff. Only a stale
// pin whose suite the diff touches FAILS: an older one is someone else's, and is counted.
// The manifest reader and the hash are test-all-pool.js's own, the ones that demote a suite.
//
//   node tooling/suite-pins.js [--root DIR] [--base REF]
//
// Exit 0 no touched suite is stale, 1 one is, 2 the diff or the manifest cannot be read, or
// no pinned suite was hashed.

const path = require('path');
const pool = require('./test-all-pool.js');
const touchedSuites = require('./touched-suites.js');

/** `touched`: repo paths in the diff. Returns { status, pinned, hashed, stale, olderStale, error }. */
function grade(root, touched) {
    const dir = path.join(root, 'tooling');
    const r = { status: 'INDETERMINATE', pinned: 0, hashed: 0, stale: [], olderStale: 0, error: null };
    const manifest = pool.loadManifest(path.join(dir, pool.MANIFEST_FILE));
    if (manifest.error) { r.error = manifest.error; return r; }
    const inDiff = new Set(touched);
    for (const [suite, entry] of manifest.suites) {
        if (entry.isolation !== 'parallel') continue;
        r.pinned++;
        const actual = pool.hashFile(path.join(dir, suite));
        if (actual !== null) r.hashed++;
        if (actual === entry.sha256) continue;
        if (inDiff.has(`tooling/${suite}`)) r.stale.push({ suite, pin: entry.sha256, actual });
        else r.olderStale++;
    }
    if (r.stale.length) r.status = 'FAIL';
    else if (r.hashed === 0) r.error = 'no pinned suite was hashed, so nothing was checked';
    else r.status = 'PASS';
    return r;
}

function render(r) {
    const lines = [`suite pins: ${r.status}, ${r.hashed} of ${r.pinned} parallel pins hashed, ${r.stale.length} made stale by this diff, ${r.olderStale} stale before it.`];
    if (r.error) lines.push(`  ${r.error}`);
    for (const s of r.stale) lines.push(`  ✗ tooling/${s.suite}: pin ${s.pin}, file ${s.actual || 'unreadable or deleted'}. Review it and re-pin it in tooling/${pool.MANIFEST_FILE}.`);
    return lines.join('\n  ');
}

function main(argv = process.argv.slice(2)) {
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('usage: node tooling/suite-pins.js [--root DIR] [--base REF]');
        console.log('Fails when the diff edits a suite pinned parallel and leaves its pin stale.');
        return 0;
    }
    const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
    const root = path.resolve(val('--root', path.join(__dirname, '..')));
    const base = val('--base', 'origin/main');
    const t = touchedSuites.touchedFiles(root, base);
    if (!t) { console.error(`COULD NOT READ the diff against the merge base with ${base}`); return 2; }
    const r = grade(root, t.files);
    console.log(render(r));
    return { PASS: 0, FAIL: 1, INDETERMINATE: 2 }[r.status];
}

if (require.main === module) process.exitCode = main();

module.exports = { grade, render };
