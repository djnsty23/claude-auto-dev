#!/usr/bin/env node
// Tests for tooling/publish-release.js: the judgement that decides whether
// stable may move, graded against hand-written facts. Every refusal has a case
// that trips it alone, so a check that stopped firing shows as a FAIL here
// rather than as a release that changed after the fact.
//
// The live push is not exercised: it needs the deploy key and writes to
// GitHub. The live path is proved by the release itself and its read-back.
//
// Run: node tooling/test-publish-release.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { judge, parseArgs, proofFacts, proofArgProblem, releaseReceiptProblem, activateStep } = require('./publish-release.js');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
    if (ok) { passed++; console.log(`ok ${name}`); } else { failed++; console.log(`FAIL ${name}${detail ? ' | ' + detail : ''}`); }
}

const C = 'c'.repeat(40);
const good = {
    version: '9.1.0', tagType: 'tag', tagObject: 't'.repeat(40), commit: C, commitTree: 'e'.repeat(40),
    versionAtCommit: '9.1.0', onMain: true, stable: 'b'.repeat(40), stableIsAncestor: true,
    remoteTag: undefined, head: 'h'.repeat(40), headTree: 'e'.repeat(40), receiptProblem: null,
};
const refusedFor = (patch, re) => {
    const v = judge({ ...good, ...patch });
    return v.refusals.length === 1 && re.test(v.refusals[0]) && !v.already;
};

const ok = judge(good);
check('a gated, forward, on-main release publishes', ok.refusals.length === 0 && ok.already === false, JSON.stringify(ok));

check('no tag refuses', judge({ version: '9.1.0', tagType: null }).refusals.some((r) => /not a tag/.test(r)));
check('a lightweight tag refuses', refusedFor({ tagType: 'commit' }, /not an annotated tag/));
check('a VERSION mismatch refuses', refusedFor({ versionAtCommit: '9.0.0' }, /VERSION/));
check('a commit not on main refuses', refusedFor({ onMain: false }, /not on origin\/main/));
check('a stable rewind refuses', refusedFor({ stableIsAncestor: false }, /only moves forward/));
check('a failing receipt refuses', refusedFor({ receiptProblem: 'receipt ends with FAIL' }, /receipt ends with FAIL/));
check('a receipt for another tree refuses', refusedFor({ headTree: 'f'.repeat(40) }, /tree/));
check('an unknown head tree refuses', refusedFor({ headTree: null }, /unknown/));
check('a different remote tag refuses', refusedFor({ remoteTag: 'x'.repeat(40) }, /never replaced/));

// --ci-run in place of the receipt. Which runs count is test-ci-run-proof.js's
// subject. Here: the answer reaches the verdict, and no answer is no verdict.
{
    const { head, headTree, receiptProblem, ...ci } = good;
    check('a CI run with nothing against it publishes, with no receipt', judge({ ...ci, ciProblems: [] }).refusals.length === 0);
    const two = judge({ ...ci, ciProblems: ['run 7 is a', 'run 7 is b'] });
    check('every reason against a CI run is a refusal', two.refusals.join('|') === 'run 7 is a|run 7 is b', JSON.stringify(two));
    check('no proof at all refuses', judge(ci).refusals.length === 1);
    const asked = [];
    const answer = (r) => (q) => { asked.push(q); return r; };
    const f = proofFacts({ ciRun: '7' }, C, 'o/r', answer({ refusals: ['no'] }));
    check('the run is judged on the tag commit and the release repository', f.ciProblems.join() === 'no' && JSON.stringify(asked) === JSON.stringify([{ repo: 'o/r', id: '7', commit: C }]), JSON.stringify({ f, asked }));
    check('a run that cannot be read is an error, never a verdict', /could not read CI run 7: gh down/.test(proofFacts({ ciRun: '7' }, C, 'o/r', answer({ error: 'gh down' })).error || ''));
    check('an answer with no refusal list is an error too', /no verdict/.test(proofFacts({ ciRun: '7' }, C, 'o/r', answer({})).error || ''));
    const why = (...argv) => proofArgProblem(parseArgs(argv)) || '';
    check('--ci-run alone or --gate-receipt alone is enough', why('--ci-run', '7') === '' && why('--gate-receipt', 'r.log', '--head', C) === '');
    check('neither proof refuses', /^--ci-run ID or --gate-receipt FILE is required/.test(why('--version', '9.1.0')));
    check('both proofs refuse', /^only one of/.test(why('--ci-run', '7', '--gate-receipt', 'r.log')));
    check('--ci-run with no value refuses', /--ci-run needs a value/.test(why('--ci-run')));
    check('--head with --ci-run refuses, with a value or without', [['--head', C], ['--head']].every((h) => /--head goes with --gate-receipt/.test(why('--ci-run', '7', ...h))));
    const r = spawnSync(process.execPath, [path.join(__dirname, 'publish-release.js'), '--version', '9.1.0'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    check('the command refuses a release with no proof', r.status === 1 && /--ci-run ID or --gate-receipt FILE is required/.test(r.stderr), `${r.status} ${r.stderr}`);
}

const done = judge({ ...good, remoteTag: good.tagObject, stable: C });
check('the same tag and stable already published is idempotent', done.refusals.length === 0 && done.already === true);
check('the same tag with stable behind still publishes', judge({ ...good, remoteTag: good.tagObject }).already === false);

const a = parseArgs(['--version', '9.1.0', '--gate-receipt', 'r.log', '--head', C, '--dry-run']);
check('arguments parse', a.version === '9.1.0' && a.gateReceipt === 'r.log' && a.head === C && a.dryRun === true);
{
    const asked = [];
    const as = (ok) => (v) => { asked.push(v); return { ok, message: 'stub' }; };
    check('a publish that does not activate exits 3, one that does exits 0',
        activateStep({ version: '9.1.0' }, as(false)) === 3 && activateStep({ version: '9.1.0' }, as(true)) === 0 && asked.join() === '9.1.0,9.1.0');
    check('a dry run or --no-activate activates nothing',
        activateStep({ version: '9.1.0', dryRun: true }, as(false)) === 0 && activateStep(parseArgs(['--version', '9.1.0', '--no-activate']), as(false)) === 0 && asked.length === 2);
}
check('an unknown argument is caught', parseArgs(['--force']).unknown === '--force');

// The wiring gather() uses: the release bar is the full gate, never a wrapped gate:fast run.
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pubrel-'));
    const H = 'a'.repeat(40);
    const write = (name, text) => { const p = path.join(dir, name); fs.writeFileSync(p, text); return p; };
    const fast = write('fast.log', `${H}\ngate-fast: 9 of 13 steps ran, PARTIAL\ngate-receipt: exit 0\n`);
    const full = write('full.log', `gate-lock: head ${H}\nnpm test\ngate-lock: head ${H}\ngate-lock: verdict PASS (exit 0), the chain finished: ok\n`);
    check('a wrapped gate:fast receipt cannot publish', /is not the full gate/.test(releaseReceiptProblem(fast, H) || ''));
    check('a full gate receipt publishes', releaseReceiptProblem(full, H) === null);
    check('a non-sha head is refused before the receipt is read', /not a 40-hex sha/.test(releaseReceiptProblem(full, 'HEAD') || ''));
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
