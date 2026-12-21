#!/usr/bin/env node
'use strict';
// Tests for plugins/autodev-core/scripts/worktree-home.js, which turns a repo's
// .claude/worktrees into a junction onto a roomier volume.
// Run: node tooling/test-worktree-home.js
//
// Every case runs over REAL git repos in a temp fixture and drives the script as
// a subprocess, because its whole job is what git and the filesystem do with a
// junction. The cases come in pairs: each repo it may link must be linked AND
// each repo it must leave alone must be untouched, so a script that links
// everything (moving live worktrees) fails as surely as one that links nothing.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const SUBJECT = path.join(SCRIPTS, 'worktree-home.js');
const PLACEMENT = path.join(SCRIPTS, 'worktree-placement.js');
const lib = require(SUBJECT);
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wt home-')));
const HOME = path.join(ROOT, 'home');

let passed = 0;
const failures = [];
function check(name, ok, detail) {
    if (ok) { passed++; return; }
    failures.push(name + (detail ? '\n      ' + String(detail).slice(0, 600) : ''));
}
const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return d; };
function git(cwd, ...args) {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${r.stderr}`);
    return r.stdout.trim();
}
function repo(dir) {
    mk(dir);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'suite@example.invalid');
    git(dir, 'config', 'user.name', 'suite');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    git(dir, 'add', 'a.txt');
    git(dir, 'commit', '-q', '-m', 'init');
    return dir;
}
function run(args, env = {}) {
    const r = spawnSync(process.execPath, [SUBJECT, ...args], {
        encoding: 'utf8', cwd: ROOT, env: { ...process.env, AUTODEV_CODE_DIR: '', AUTODEV_WORKTREE_HOME: '', ...env },
    });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* text mode */ }
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json };
}
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const wtDir = (r) => path.join(r, '.claude', 'worktrees');
const row = (res, r) => res.json && res.json.rows.find((x) => path.relative(x.repo, r) === '');

try {
    // ---------------------------------------------------------------- fixture
    const code = mk(ROOT, 'code');
    const absent = repo(path.join(code, 'absent'));               // no .claude/worktrees yet
    const empty = repo(path.join(code, 'empty'));                 // an empty .claude/worktrees
    mk(wtDir(empty));
    const busy = repo(path.join(code, 'busy'));                   // holds a live worktree
    git(busy, 'worktree', 'add', '-q', path.join(wtDir(busy), 'live'), '-b', 'live');
    const filed = repo(path.join(code, 'filed'));                 // a FILE where the dir should be
    mk(filed, '.claude');
    fs.writeFileSync(wtDir(filed), 'not a dir\n');
    mk(code, 'notes');                                            // not a repo: never scanned
    const busyLive = path.join(wtDir(busy), 'live');

    // ---------------------------------------------------------------- usage
    const noHome = run(['link', '--code-root', code]);
    check('link without a home exits 2', noHome.status === 2, noHome.stderr);
    check('link without a home creates nothing', !fs.existsSync(wtDir(absent)) && !isLink(wtDir(empty)));
    check('an unknown flag exits 2', run(['status', '--bogus']).status === 2);
    check('an empty code root exits 2 (nothing scanned is never a pass)', run(['status', '--code-root', mk(ROOT, 'void')]).status === 2);

    const noRoot = run(['status', '--code-root', path.join(ROOT, 'missing')]);
    check('a code root that cannot be read exits 2 and is named', noRoot.status === 2 && /cannot read the code root .*missing/.test(noRoot.stderr), noRoot.stderr);
    // A flag with no value must stop the run: "--home --dry-run" once meant a live link into "./--dry-run".
    const eaten = run(['link', '--home', '--dry-run', '--repo', absent]);
    check('--home followed by a flag exits 2', eaten.status === 2 && /--home needs a value/.test(eaten.stderr), eaten.stdout + eaten.stderr);
    check('--home followed by a flag links nothing', !isLink(wtDir(absent)) && !fs.existsSync(path.join(ROOT, '--dry-run')));
    for (const flag of ['--repo', '--code-root', '--home']) {
        const t = run(['status', '--repo', absent, flag]);
        check(`a trailing ${flag} exits 2`, t.status === 2 && t.stderr.includes(`${flag} needs a value`), t.stdout + t.stderr);
    }
    const stray = run(['link', '--home', HOME, '--repo', absent, '--repo', path.join(code, 'notes'), '--dry-run']);
    check('a --repo that is no git repo exits 2 and is named', stray.status === 2 && stray.stderr.includes('notes'), stray.stdout + stray.stderr);

    // ---------------------------------------------------------------- dry run
    const dry = run(['link', '--home', HOME, '--code-root', code, '--dry-run', '--json']);
    check('dry run scans the 4 repos and skips the plain folder', dry.json && dry.json.scanned === 4, dry.stdout);
    check('dry run says it would link the absent repo', row(dry, absent) && row(dry, absent).action === 'would-link', dry.stdout);
    check('dry run changes nothing', !fs.existsSync(wtDir(absent)) && !isLink(wtDir(empty)) && !fs.existsSync(HOME));

    // ---------------------------------------------------------------- link
    const linked = run(['link', '--home', HOME, '--code-root', code, '--json']);
    check('link exits 1 while a repo stays unlinked', linked.status === 1, linked.stdout + linked.stderr);
    for (const r of [absent, empty]) {
        const x = row(linked, r);
        check(`${path.basename(r)}: linked`, x && x.action === 'linked', linked.stdout);
        check(`${path.basename(r)}: .claude/worktrees is a link`, isLink(wtDir(r)));
        check(`${path.basename(r)}: the link resolves into the home`, path.relative(HOME, fs.realpathSync.native(wtDir(r))).split(path.sep)[0] !== '..');
    }
    check('two repos get two different homes', fs.realpathSync.native(wtDir(absent)) !== fs.realpathSync.native(wtDir(empty)));
    const b = row(linked, busy);
    check('busy: left, with its entry count', b && b.action === 'left' && /holds 1 entry/.test(b.why), linked.stdout);
    check('busy: still a real directory', !isLink(wtDir(busy)) && fs.statSync(wtDir(busy)).isDirectory());
    check('busy: its live worktree is untouched', fs.existsSync(path.join(busyLive, 'a.txt')) && git(busy, 'worktree', 'list').includes('live'));
    const f = row(linked, filed);
    check('filed: left, and the file is untouched', f && f.action === 'left' && fs.readFileSync(wtDir(filed), 'utf8') === 'not a dir\n', linked.stdout);

    // ---------------------------------------------------------------- the point: a worktree added the usual way lands in the home
    git(absent, 'worktree', 'add', '-q', '.claude/worktrees/feat-x', '-b', 'feat-x');
    const viaLink = path.join(wtDir(absent), 'feat-x', 'a.txt');
    const inHome = path.join(lib.homeFor(absent, HOME), 'feat-x', 'a.txt');
    check('git worktree add through the link works', fs.existsSync(viaLink));
    check('the worktree files live in the home', fs.existsSync(inHome));
    check('git status works in the linked worktree', spawnSync('git', ['-C', path.join(wtDir(absent), 'feat-x'), 'status', '--porcelain'], { encoding: 'utf8' }).status === 0);
    // An empty code root keeps the operator's real checkouts out of the survey; the
    // transient root is pinned off the temp dir, or every fixture worktree would be exempt.
    const placement = spawnSync(process.execPath, [PLACEMENT, '--repo', absent, '--code-root', mk(ROOT, 'empty-root'), '--json'], {
        encoding: 'utf8', env: { ...process.env, AUTODEV_TRANSIENT_ROOTS: path.join(ROOT, 'transient') },
    });
    let pj = null;
    try { pj = JSON.parse(placement.stdout); } catch { /* reported below */ }
    const counts = (pj && pj.counts) || {};
    check('worktree-placement: exit 0 for a worktree behind the link', placement.status === 0, placement.stdout + placement.stderr);
    check('worktree-placement: counts it as placed, none misplaced', counts.total === 2 && counts.main === 1 && counts.placed === 1 && counts.misplaced === 0, JSON.stringify(counts));

    // ---------------------------------------------------------------- idempotent
    const again = run(['link', '--home', HOME, '--repo', absent, '--repo', empty, '--json']);
    check('a second link exits 0', again.status === 0, again.stdout + again.stderr);
    check('a second link reports already', again.json && again.json.rows.every((x) => x.action === 'already'), again.stdout);
    check('a second link gives no reason, having left nothing', again.json && again.json.rows.every((x) => !x.why), again.stdout);
    check('a second link prints no "linked elsewhere"', !/elsewhere/.test(run(['link', '--home', HOME, '--repo', absent]).stdout));
    check('a second link keeps the worktree', fs.existsSync(viaLink));
    check('a worktree path given as --repo resolves to its main repo once', run(['status', '--repo', path.join(wtDir(absent), 'feat-x'), '--repo', absent, '--json']).json.scanned === 1);

    // ---------------------------------------------------------------- linked elsewhere is never re-pointed
    const other = mk(ROOT, 'elsewhere');
    const moved = run(['link', '--home', other, '--repo', absent, '--json']);
    check('a repo linked to another home is left', moved.status === 1 && row(moved, absent).why === 'linked elsewhere', moved.stdout);
    check('...and still points at the first home', path.relative(HOME, fs.realpathSync.native(wtDir(absent))).split(path.sep)[0] !== '..');

    // ---------------------------------------------------------------- a relative home means relative to the cwd, not to the link
    const rel = repo(path.join(ROOT, 'rel'));
    const relRun = run(['link', '--home', 'rel-home', '--repo', rel, '--json']);
    check('a relative --home links', relRun.status === 0 && row(relRun, rel).action === 'linked', relRun.stdout + relRun.stderr);
    check('a relative --home resolves against the cwd', isLink(wtDir(rel)) && lib.inspect(rel).state === 'linked' && path.relative(path.join(ROOT, 'rel-home'), fs.realpathSync.native(wtDir(rel))).split(path.sep)[0] !== '..');

    // ---------------------------------------------------------------- status and the env default
    const st = run(['status', '--code-root', code, '--json'], { AUTODEV_WORKTREE_HOME: HOME });
    check('status reports each state', st.json && row(st, absent).state === 'linked' && row(st, busy).state === 'occupied' && row(st, filed).state === 'other', st.stdout);
    check('status uses AUTODEV_WORKTREE_HOME for the home', st.json && st.json.home === HOME);
    check('text mode prints the population', /scanned 4 repo\(s\)/.test(run(['status', '--code-root', code]).stdout));

    // ---------------------------------------------------------------- a broken link is reported, never replaced
    const gone = repo(path.join(ROOT, 'gone'));
    const ghost = mk(ROOT, 'ghost-home');
    mk(gone, '.claude');
    fs.symlinkSync(ghost, wtDir(gone), 'junction');
    fs.rmdirSync(ghost);
    check('inspect: a link to a missing target is broken', lib.inspect(gone).state === 'broken');
    const fix = run(['link', '--home', HOME, '--repo', gone, '--json']);
    check('link leaves a broken link for a human', fix.status === 1 && row(fix, gone).action === 'left' && isLink(wtDir(gone)), fix.stdout);

    // ---------------------------------------------------------------- direct API
    check('homeFor is stable', lib.homeFor(absent, HOME) === lib.homeFor(absent, HOME));
    check('homeFor keeps the repo name readable', path.basename(lib.homeFor(absent, HOME)).startsWith('absent-'));
    check('mainRoot is null outside a repo', lib.mainRoot(mk(ROOT, 'plain')) === null);
    check('reposUnder finds only repos', lib.reposUnder(code).length === 4);
    check('parseArgs defaults to status', lib.parseArgs([]).mode === 'status');
    check('main returns 2 on an unknown mode', lib.main(['shuffle']) === 2);
    check('linkRepo under dryRun changes nothing', lib.linkRepo(repo(path.join(ROOT, 'fresh')), HOME, { dryRun: true }).action === 'would-link' && !fs.existsSync(wtDir(path.join(ROOT, 'fresh'))));
} catch (e) {
    failures.push(`fixture threw: ${e.stack || e.message}`);
} finally {
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* temp */ }
}

console.log(`test-worktree-home: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
