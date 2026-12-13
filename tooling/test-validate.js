#!/usr/bin/env node
// Tests for validate.js checks that are not covered by simply running it green.
//
// Run: node tooling/test-validate.js

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VALIDATE = path.join(ROOT, 'tooling', 'validate.js');

const cases = [];
const check = (label, ok) => cases.push([label, ok]);

/* The cause goes in the LABEL, not in a detail argument: the reporter at the
   bottom of this file prints `label` and discards everything else, so a
   diagnostic passed as a third argument is written and never read — which is the
   same defect this branch exists to fix, one level down. Pure so the branch is
   covered by assertions rather than only by whatever a run happens to hit: a
   report that only appears when something else is already broken is a report
   nobody has ever seen. */
const indeterminateLabel = (failedSuites) => {
    const failed = failedSuites || [];
    return 'INDETERMINATE, and NOT a finding about hook wiring: the checker exited 2 because '
        + 'evidence producer(s) failed and their coverage was DISCARDED'
        + (failed.length ? ' — ' + failed.join('; ') : ' (it named none)')
        + '. Fix those suites and re-run.';
};

// Cover that label without needing a failing producer to exist. `[measured
// 2026-09-11]` the wording matters more than it looks: the previous label,
// "exits non-zero while any hook is untested", fired on exit 2 and sent a brief
// to the conclusion that two PRs each wired an undriven hook, when the tool's own
// --json reported 0 hooks without evidence on both.
{
    const named = indeterminateLabel(['test-foo.js exited 1']);
    check('the INDETERMINATE label refuses the untested-hook reading', /NOT a finding about hook wiring/.test(named));
    check('  and names the evidence producer that failed', /test-foo\.js exited 1/.test(named));
    check('  and never claims a hook is untested', !/hook is untested/.test(named));
    check('  and says what to do next', /Fix those suites and re-run/.test(named));
    check('an exit 2 that names nothing says so rather than looking empty',
        /\(it named none\)/.test(indeterminateLabel([])));
}

const runValidate = (extraEnv) => {
    // The home-path half of check-no-private-names SKIPS on a CI host, because
    // there it is keyed on the build account and cannot see any developer's home
    // path. A case that plants one and expects a finding therefore has to run
    // with those markers cleared, or it asserts nothing on the only machine that
    // matters. Passing an env at all is what that case needs; everything else
    // keeps the inherited one.
    const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;
    if (extraEnv && extraEnv.__noCi) { delete env.GITHUB_ACTIONS; delete env.CI; delete env.__noCi; }
    return spawnSync(process.execPath, [VALIDATE], { encoding: 'utf8', cwd: ROOT, env });
};

// Reclaim this suite's OWN orphaned fixtures before the baseline reads the tree.
//
// Every fixture below is planted, asserted against, and removed in a `finally`.
// A `finally` does not run when the process is killed, so a timeout or a Ctrl-C
// leaves the file on disk — and `validate` then FAILS on it for every LATER run,
// because it scans untracked-but-not-ignored files. check-suites-can-fail reports
// that as `RED  already failing`, which reads as a defect in this suite when
// nothing is wrong with it at all. Measured 2026-09-02: a killed gate run left
// zz-location-fixture.md behind and the next gate reported this suite RED while
// `npm test`, `node tooling/test-validate.js` and `npm run validate` were all
// green on the same tree.
//
// The pid in the name is what makes the cleanup safe rather than merely tidy. It
// lets this sweep tell a DEAD run's litter from a LIVE peer's fixture, and
// deleting the latter is precisely the failure check-suites-can-fail documents
// at its own cleanNewUntracked: zone-scoped cleanup that removes a concurrent
// session's files. It also makes collision impossible by construction rather
// than unlikely, which is the standing rule for any planted value.
const FIXTURE_OWNED = /^zz-(?:location|spawn)-fixture\.(\d+)\.(?:md|js)$/;
const pidAlive = (pid) => {
    // signal 0 tests for existence without delivering anything. EPERM means the
    // process exists and is not ours, which still counts as alive.
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
const sweepOrphanFixtures = (dir) => {
    let names;
    try { names = fs.readdirSync(dir); } catch { return 0; }
    let removed = 0;
    for (const name of names) {
        const m = FIXTURE_OWNED.exec(name);
        if (!m) continue;
        const pid = Number(m[1]);
        if (pid === process.pid || pidAlive(pid)) continue;
        try { fs.rmSync(path.join(dir, name), { force: true }); removed++; } catch { /* the baseline below still reports it */ }
    }
    return removed;
};
const HOOKS_DIR = path.join(ROOT, 'plugins', 'autodev-core', 'hooks');
const reclaimed = sweepOrphanFixtures(ROOT) + sweepOrphanFixtures(HOOKS_DIR);
if (reclaimed) console.error(`  [reclaimed] ${reclaimed} orphaned fixture(s) from a run that died before its cleanup`);

// Fixture paths carry the owning pid, so two concurrent runs of this suite in one
// tree cannot overwrite or delete each other's files.
const LOCATION_FIXTURE = `zz-location-fixture.${process.pid}.md`;
const SPAWN_FIXTURE = `zz-spawn-fixture.${process.pid}.js`;

// Baseline: the repo must be green, or nothing below distinguishes anything.
const base = runValidate();
check('validate is green on a clean tree', base.status === 0);

// --help prints usage and runs no check. The baseline above is the control:
// a run that falls through prints [PASS] lines, and a usage run prints none.
check('control: a full run prints [PASS] lines', /^\[PASS\] /m.test(base.stdout || ''));
for (const flag of ['--help', '-h']) {
    const h = spawnSync(process.execPath, [VALIDATE, flag], { encoding: 'utf8', cwd: ROOT });
    check(`${flag} prints usage and runs no check: exit 0, Usage on stdout, no [PASS] line`,
        h.status === 0 && /^Usage: node tooling\/validate\.js/.test(h.stdout) && !/^\[(PASS|FAIL|WARN)\] /m.test(h.stdout));
}

// The stale-mutation-backup check. This is the only guard against the one defect
// class no test can catch — a mutant that survives its suite is by definition
// invisible to it. Three reached the public remote on 2026-08-16 while every
// gate stayed green.
//
// The marker file is created inside the repo, so it is removed in a finally:
// leaving one behind would fail every later run of this very check.
const marker = path.join(ROOT, 'plugins', 'autodev-core', 'scripts', '.test-subject.js.vacuity-backup');
let withMarker;
try {
    fs.writeFileSync(marker, 'placeholder');
    withMarker = runValidate();
} finally {
    fs.rmSync(marker, { force: true });
}

check('a stale .vacuity-backup makes validate FAIL', withMarker.status === 1);
// Asserted as a line of its OWN, not merely present in the output. The weaker
// `.includes(name)` version was vacuous: the restore-hint line also contains the
// filename, so deleting the listing line entirely left the assertion green. One
// output line masking another — the same shape check-suites-can-fail cannot see.
check('  and the failure lists the file on its own line',
    (withMarker.stdout || '').split('\n').some((l) => {
        const t = l.trim();
        return t.endsWith('.test-subject.js.vacuity-backup') && !t.includes('restore with');
    }));
check('  and gives a restore command', /restore with: git checkout --/.test(withMarker.stdout || ''));

// Removing it must clear the failure, or the check is a one-way trap.
const after = runValidate();
check('removing the backup clears the failure', after.status === 0);

// Sibling worktrees live under .claude/worktrees/ and are excluded from the
// walk so validate does not traverse dozens of worktrees or fail on another
// session's in-progress run.
{
    const wtDir = path.join(ROOT, '.claude', 'worktrees', `zz-validate-ignore-${process.pid}`);
    const wtMarker = path.join(wtDir, '.ignored.js.vacuity-backup');
    let withWtMarker;
    try {
        fs.mkdirSync(wtDir, { recursive: true });
        fs.writeFileSync(wtMarker, 'placeholder');
        withWtMarker = runValidate();
    } finally {
        fs.rmSync(wtDir, { recursive: true, force: true });
    }
    check('a .vacuity-backup inside .claude/worktrees/ is ignored by validate', withWtMarker.status === 0);
}

// find-untested-hooks.js — a hook wired into hooks.json that no suite drives.
//
// Driven against a FIXTURE root, not the real repo. The checker resolves its
// root from __dirname, so the fixture gets byte copies of the real checker and
// its helpers: the same code path, pointed at a hook set small enough to read.
// `[measured 2026-12-10]` against the real repo the full --json run executed
// 50 hook suites and took 282 s of a 491 s suite, so test-validate sat at 620 s
// against test-all's 600 s deadline and went INDETERMINATE under gate load.
// Execution evidence for the REAL hooks is tooling/test-hook-execution-evidence.js,
// which npm test runs as its own suite, and validate checks the real wiring
// statically (--referenced-only) on every run above.
//
// The fixture wires two hooks. covered-hook.js is run by a suite through
// path.join. comment-only-hook.js is named ONLY in a suite's comment. The
// property that matters is the second: a hook mentioned only in a comment does
// not read as covered. post-tool-typecheck.js once looked tested for exactly
// that reason. Each hook is pinned by name, written here by hand, so a checker
// that shrinks its population cannot shrink this test with it.
{
    const os = require('os');
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'test-validate-hooks-'));
    const copied = ['find-untested-hooks.js', 'spawn-budget.js', 'test-all-pool.js', 'coverage-receipt.js'];
    const writeFile = (rel, text) => {
        const f = path.join(fixture, rel);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, text);
    };
    const wire = (names) => writeFile('plugins/demo/hooks/hooks.json', JSON.stringify({
        hooks: { Stop: [{ hooks: names.map((n) => ({ type: 'command', command: `node \${CLAUDE_PLUGIN_ROOT}/hooks/${n}` })) }] },
    }, null, 2));
    const runHooks = () => {
        const r = spawnSync(process.execPath, [path.join(fixture, 'tooling', 'find-untested-hooks.js'), '--json'],
            { encoding: 'utf8', cwd: fixture, timeout: 120000 });
        let out = null;
        try { out = JSON.parse(r.stdout); } catch { /* stays null */ }
        return { r, out, names: (out?.untested || []).map((u) => u.name) };
    };
    let both, coveredOnly;
    try {
        fs.mkdirSync(path.join(fixture, 'tooling'), { recursive: true });
        for (const f of copied) fs.copyFileSync(path.join(ROOT, 'tooling', f), path.join(fixture, 'tooling', f));
        writeFile('plugins/demo/hooks/covered-hook.js', "process.stdout.write('');\n");
        writeFile('plugins/demo/hooks/comment-only-hook.js', "process.stdout.write('');\n");
        writeFile('tooling/test-covered-hook.js', [
            "const { spawnSync } = require('child_process');",
            "const path = require('path');",
            "const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'plugins', 'demo', 'hooks', 'covered-hook.js')], { stdio: 'ignore' });",
            "console.log(r.status === 0 ? 'PASS  covered-hook runs' : 'FAIL  covered-hook runs');",
            'process.exitCode = r.status === 0 ? 0 : 1;',
            '',
        ].join('\n'));
        writeFile('tooling/test-comment-only.js', [
            "// Drives path.join(__dirname, '..', 'plugins', 'demo', 'hooks', 'comment-only-hook.js')",
            "/* spawnSync(process.execPath, ['comment-only-hook.js']) */",
            "console.log('PASS  nothing here runs a hook');",
            '',
        ].join('\n'));
        wire(['covered-hook.js', 'comment-only-hook.js']);
        both = runHooks();
        wire(['covered-hook.js']);
        coveredOnly = runHooks();
    } finally {
        fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    const { r, out, names } = both;

    check('find-untested-hooks emits parseable JSON', out !== null);
    check('  it finds both wired fixture hooks, and in execution mode',
        out?.wired === 2 && out?.mode === 'execution');

    // The planted gap: wired, named only in a comment, so it must be reported.
    check('a hook named only in a comment is reported as untested', names.includes('comment-only-hook.js'));
    check('  and no suite was credited with running it',
        (out?.wiredRows || []).some((w) => w.name === 'comment-only-hook.js' && (w.covering || []).length === 0 && (w.referencedBy || []).length === 0));

    check('every reported hook really has no resolving suite',
        (out?.untested || []).every((u) => (u.covering || []).length === 0));
    check('every wired hook is reported with its covering suites',
        (out?.wiredRows || []).length === (out?.wired || -1) && (out?.wired || 0) > 0);

    // A hook a suite really runs is covered by THAT suite, which proves
    // resolution works rather than a filename happening to appear somewhere.
    const cov = (out?.wiredRows || []).find((w) => w.name === 'covered-hook.js');
    check('a hook a suite actually drives is not listed', !names.includes('covered-hook.js'));
    check('  and it is covered by the suite that runs it',
        !!cov && (cov.covering || []).includes('test-covered-hook.js'));

    /* Exit code carries the answer, and it carries THREE answers: 0 is "no
       untested hook", 1 is "a wired hook has no execution evidence", and 2 is
       the tool declaring itself INDETERMINATE because an evidence-producing
       suite failed. `[measured 2026-09-11]` folding 2 into "untested" sent a
       diagnosis the wrong way twice, so a 2 gets its own label. */
    if (r.status === 2) {
        check(indeterminateLabel(out?.failedSuites), false);
    } else {
        check('exits 1 while a wired hook is untested', r.status === 1);
    }
    // Control: the same fixture with the gap unwired is clean, so the red above
    // came from the comment-only hook and not from the fixture.
    check('control: with only the covered hook wired it exits 0 and reports nothing',
        coveredOnly.r.status === 0 && coveredOnly.out?.wired === 1 && coveredOnly.names.length === 0);
}

// checkHookSpawnsHidden — a hook spawn that can pop a console window on Windows.
//
// Asserted on the check's OWN output line, not on the exit status. The fixture is
// a real file dropped into hooks/, so other checks can react to it too, and an
// exit-1 assertion would then pass for the wrong reason — a mutation caught by a
// different gate proves nothing about the gate under test.
{
    const hooksDir = HOOKS_DIR;
    const fixture = path.join(hooksDir, SPAWN_FIXTURE);
    const spawnLine = (out) => (out || '').split('\n').find((l) => /Hook spawns|hook spawn site/.test(l)) || '';

    // Baseline: the real hooks are all hidden, and the PASS line prints the
    // population it scanned rather than a bare verdict.
    const cleanLine = spawnLine(base.stdout);
    check('the spawn check passes on the real hooks', /^\[PASS\].*Hook spawns:/.test(cleanLine.trim()));
    check('  and reports the population it scanned', /\d+ site\(s\) across \d+ hook file\(s\)/.test(cleanLine));

    let exposed, hidden;
    try {
        // An execSync with NO windowsHide — the exact defect.
        fs.writeFileSync(fixture,
            "const { execSync } = require('child_process');\n" +
            "execSync('git status', { stdio: 'ignore' });\n");
        exposed = runValidate();

        // Same file, same call, windowsHide added: the finding must clear. This is
        // the half that proves the check reads the option rather than the call name.
        fs.writeFileSync(fixture,
            "const { execSync } = require('child_process');\n" +
            "execSync('git status', { stdio: 'ignore', windowsHide: true });\n");
        hidden = runValidate();
    } finally {
        fs.rmSync(fixture, { force: true });
    }

    const exposedLine = spawnLine(exposed.stdout);
    check('an unhidden hook spawn is reported as a FAIL', /^\[FAIL\]/.test(exposedLine.trim()));
    check('  and names the offending file and line',
        (exposed.stdout || '').split('\n').some((l) => l.includes(`${SPAWN_FIXTURE}:2`) && /execSync/.test(l)));
    check('adding windowsHide clears that finding',
        /^\[PASS\].*Hook spawns:/.test(spawnLine(hidden.stdout).trim()));
}

// A failing name/path check must name the FILE and LINE, and must never echo the
// offending line. Before 2026-08-30 it printed neither: the message was "run the
// checker yourself", which is fine locally and useless in CI, where nobody can
// re-run it. A CI-only finding was undiagnosable from the log for exactly this.
//
// The fixture carries a home path DERIVED from os.homedir() rather than any
// literal secret, so it cannot collide with a real name, cannot go stale as the
// denylist changes, and leaves nothing in the repo for someone else's scanner to
// alert on later. It is untracked on purpose: check-no-private-names scans
// untracked-but-not-ignored files, which is the window a new file passes through.
{
    const os = require('os');
    // A sentinel on the SAME line as the finding. Without it the leak assertion
    // is vacuous, because that checker redacts the username from its own output
    // and "the home path is absent" would then be true whether or not the line
    // was echoed. The sentinel is not a secret and is not on any denylist.
    const SENTINEL = 'ZZ_LINE_CONTENT_SENTINEL';
    const fixture = path.join(ROOT, LOCATION_FIXTURE);
    let planted;
    try {
        fs.writeFileSync(fixture,
            '# scratch fixture for test-validate\n'
            + `see ${path.join(os.homedir(), 'code')} ${SENTINEL}\n`);
        planted = runValidate({ __noCi: true });
    } finally {
        fs.rmSync(fixture, { force: true });
    }
    // Baseline under the SAME env as the planted run. The suite-wide `base` at
    // the top runs with the inherited environment, so on CI it takes the skip
    // path and is not a comparable control for this case.
    const cleanNoCi = runValidate({ __noCi: true });

    // Find the line by the FIXTURE, not by the wording. An earlier version of
    // this test looked for the string "private project name" and broke the
    // moment that label was corrected: this checker reports home paths too, and
    // calling a home-path finding a private name sent readers after the wrong
    // thing. Anchoring on the fixture keeps the test about the behaviour.
    const line = (planted.stdout || '').split('\n')
        .find((l) => l.includes(LOCATION_FIXTURE)) || '';

    check('an untracked file carrying a home path makes validate FAIL', planted.status === 1);
    check('  and the finding is reported as a FAIL', /^\[FAIL\]/.test(line.trim()));
    check('  and it names the file and the line number',
        line.includes(`${LOCATION_FIXTURE}:2`));
    check('  and it reports the kind the checker assigned, not the check\'s own name',
        /home path/.test(line) && !/private project name/.test(line));
    // The load-bearing one. Locations are safe in a public log; the line is not.
    check('  and the offending line itself is never echoed',
        !(planted.stdout || '').includes(SENTINEL));
    // Control: the assertion above can only mean something if the sentinel was
    // really in the file the checker read. Prove the run saw it at all.
    check('  control: the fixture is what flipped it, not a pre-existing failure',
        cleanNoCi.status === 0 && planted.status === 1,
        'without the fixture the tree already fails under the same env, so this '
        + 'case proves nothing about the fixture');
}

// The orphan sweep at the top of this file. It exists because a killed run's
// leftover fixture failed `validate` for every later run, and check-suites-can-fail
// reported THIS suite as "already failing" when nothing was wrong with it.
//
// The dead pid is DERIVED, never guessed: a child is spawned and waited on, so it
// is dead by construction at the moment it is used. A hardcoded "unlikely" pid is
// the planted-negative failure this repo already documents — it is only probably
// absent, and it silently stops testing anything the day the number is reused.
{
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = dead.pid;
    const livePid = process.ppid; // our own parent: alive as long as we are

    const orphan = path.join(ROOT, `zz-location-fixture.${deadPid}.md`);
    const peers = path.join(ROOT, `zz-location-fixture.${livePid}.md`);
    try {
        fs.writeFileSync(orphan, '# litter from a run that was killed\n');
        fs.writeFileSync(peers, '# a LIVE peer run is using this\n');

        const removed = sweepOrphanFixtures(ROOT);

        check('the sweep reclaims a dead run\'s orphaned fixture', !fs.existsSync(orphan));
        // The safety half, and the more important one. Deleting a concurrent
        // session's files is the exact failure check-suites-can-fail documents
        // at its own cleanNewUntracked, so this must never widen into a
        // "remove every zz- file" sweep.
        check('  and LEAVES a live peer\'s fixture alone', fs.existsSync(peers));
        check('  and reports how many it reclaimed', removed === 1);
        // Control: without it, both assertions above would also pass on a sweep
        // that did nothing at all, because the orphan would simply never exist.
        check('  control: the orphan really was there to be reclaimed',
            deadPid > 0 && livePid > 0 && deadPid !== livePid);
    } finally {
        fs.rmSync(orphan, { force: true });
        fs.rmSync(peers, { force: true });
    }
}

let pass = 0, fail = 0;
for (const [label, ok] of cases) {
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + label);
    ok ? pass++ : fail++;
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
