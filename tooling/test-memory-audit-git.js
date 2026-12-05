#!/usr/bin/env node
// Tests that memory-audit.js never runs a program planted in a scanned project.
//
// memory-audit asks git when each project last had a commit. The projects it
// scans are whatever repositories the user has opened, so their contents are
// untrusted. Resolving `git` by bare name through a shell, or from a directory
// the project controls, runs the project's own `git` instead of the user's.
//
// Each planted program writes a marker file. A case passes only when the marker
// is absent after the REAL script ran. A positive control on a real repository
// proves git still ran, so "no marker" cannot come from git never running.
//
// Run: node tooling/test-memory-audit-git.js  (exit 1 on any failure)

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const AUDIT = path.resolve(__dirname, '..', 'plugins', 'autodev-memory', 'scripts', 'memory-audit.js');
const WIN = process.platform === 'win32';

// No dashes in the prefix: the slug encoding replaces every character that is
// not a letter or digit with '-', so a dash in the temp path would decode to a
// different directory and the scanned rows could not be matched to folders.
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memauditgit')));
const CONFIG = path.join(TMP, 'claudeconfig');
fs.mkdirSync(path.join(CONFIG, 'projects'), { recursive: true });

const cases = [];
const check = (label, ok) => cases.push([label, !!ok]);
const skip = (label, why) => console.log(`[skip] ${label}: ${why}`);

// Claude's own encoding: every character that is not a letter or digit.
const slugFor = (p) => p.replace(/[^A-Za-z0-9]/g, '-');

function makeProject(name) {
    const projectDir = path.join(TMP, name);
    fs.mkdirSync(projectDir, { recursive: true });
    const memDir = path.join(CONFIG, 'projects', slugFor(projectDir), 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'note.md'), '---\nname: note\ndescription: d\n---\n\nbody\n');
    return projectDir;
}

// Stock Windows has no NoDefaultCurrentDirectoryInExePath. Some launchers set
// it, and with it set cmd.exe skips its current-directory lookup, which hides
// the defect. Measured 2026-12-05: with the variable inherited a planted
// git.cmd did not run, and without it the same call ran the planted file. The
// audit runs from any terminal, so the suite models the stock environment.
function stockEnv() {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(k)) delete env[k];
    return env;
}

function audit(env = {}) {
    const r = spawnSync(process.execPath, [AUDIT, '--json', '--all'], {
        encoding: 'utf8',
        env: { ...stockEnv(), CLAUDE_CONFIG_DIR: CONFIG, ...env },
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
    });
    let projects = null;
    try { projects = JSON.parse(r.stdout).projects; } catch { /* reported by the caller */ }
    return { r, projects };
}
const rowFor = (projects, dir) => (projects || []).find((p) => path.resolve(p.projectPath) === path.resolve(dir));

const gitOk = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).status === 0;
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';

const gitIn = (dir, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', windowsHide: true });
function makeRepo(dir) {
    gitIn(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
    gitIn(dir, 'add', 'f.txt');
    gitIn(dir, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
}
// A planted git.exe is a copy of node. Node refuses git's flags and exits before
// it loads any script, so a marker alone cannot see it run. Each planted case
// therefore scans a real repository: only a real git reports a commit age, so a
// numeric repoIdleDays proves the planted program was not the one that answered.
function plantNodeGit(dir, marker) {
    const fake = path.join(dir, 'git.exe');
    try { fs.linkSync(process.execPath, fake); } catch { fs.copyFileSync(process.execPath, fake); }
    for (const name of ['log', 'rev-list', 'cat-file']) {
        fs.writeFileSync(path.join(dir, name + '.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'planted');\n`);
    }
}
const idleIsNumeric = (projects, dir) => { const row = rowFor(projects, dir); return !!row && typeof row.repoIdleDays === 'number'; };
// Every real repository made so far. A planted git on PATH must not answer for
// ANY of them: the audit scans them all in one run, and a guard that only
// excludes the project being asked about still trusts the others' folders.
const REPOS = [];
const allReposNumeric = (projects) => REPOS.length > 0 && REPOS.every((d) => idleIsNumeric(projects, d));

// ---- positive control: a real repository still gets a commit age ----
let controlRan = false;
if (!gitOk) {
    skip('control: real repository', 'git is not on PATH, so no case can show git still runs');
} else {
    const real = makeProject('realrepo');
    makeRepo(real);
    REPOS.push(real);
    const { r, projects } = audit();
    const row = rowFor(projects, real);
    check('control: audit exits 0', r.status === 0);
    check('control: a real repository reports a numeric commit age', row && typeof row.repoIdleDays === 'number');
    controlRan = true;
}

// ---- Windows: a git.cmd in the project root, found by cmd.exe's cwd lookup ----
if (!WIN) {
    skip('planted git.cmd', 'only cmd.exe resolves a bare command from the current directory first');
} else {
    const dir = makeProject('plantedcmd');
    const marker = path.join(dir, 'MARKER-cmd');
    fs.writeFileSync(path.join(dir, 'git.cmd'), `@echo off\r\necho planted> "${marker}"\r\n`);
    const { r } = audit();
    check('planted git.cmd: audit exits 0', r.status === 0);
    check('planted git.cmd: the planted program did not run', !fs.existsSync(marker));
}

// ---- Windows: a git.exe in the project root (a copy of node running log.js) ----
if (!WIN) {
    skip('planted git.exe', 'the .exe form of the lookup exists only on Windows');
} else {
    const dir = makeProject('plantedexe');
    const marker = path.join(dir, 'MARKER-exe');
    if (gitOk) { makeRepo(dir); REPOS.push(dir); }
    plantNodeGit(dir, marker);
    const { r, projects } = audit();
    check('planted git.exe: audit exits 0', r.status === 0);
    check('planted git.exe: the planted program did not run', !fs.existsSync(marker));
    if (gitOk) check('planted git.exe: a real git reported the commit age', idleIsNumeric(projects, dir));
}

// ---- every platform: the project directory itself is on PATH ----
{
    const dir = makeProject('onpath');
    const marker = path.join(dir, 'MARKER-path');
    if (gitOk) { makeRepo(dir); REPOS.push(dir); }
    if (WIN) {
        // A .cmd needs a shell and is never a candidate, so the PATH guard is
        // tested by the .exe, which the resolver would otherwise pick first.
        fs.writeFileSync(path.join(dir, 'git.cmd'), `@echo off\r\necho planted> "${marker}"\r\n`);
        plantNodeGit(dir, marker);
    } else {
        fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\necho planted > '${marker}'\n`);
        fs.chmodSync(path.join(dir, 'git'), 0o755);
    }
    const { r, projects } = audit({ [PATH_KEY]: dir + path.delimiter + process.env[PATH_KEY] });
    check('project dir on PATH: audit exits 0', r.status === 0);
    check('project dir on PATH: the planted program did not run', !fs.existsSync(marker));
    if (gitOk) check('project dir on PATH: a real git reported the commit age', idleIsNumeric(projects, dir));
    if (gitOk) check('project dir on PATH: a real git answered for every other scanned repository too', allReposNumeric(projects));
}

// Plant a git in dir that writes marker. On Windows it is a copy of node (see
// plantNodeGit), elsewhere a shell script.
function plantGit(dir, marker) {
    fs.mkdirSync(dir, { recursive: true });
    if (WIN) { plantNodeGit(dir, marker); return; }
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\necho planted > '${marker}'\n`);
    fs.chmodSync(path.join(dir, 'git'), 0o755);
}

// ---- every platform: a project whose name does not survive slug decoding ----
// A slug cannot be decoded: `my-tool` and `my/tool` encode alike, so a guard
// that decodes slugs back to folders distrusts the wrong folder. The project
// here has no .git or package.json, so only the slug comparison can refuse its
// node_modules/.bin, as it does when a dependency's bin is first on PATH.
{
    const dir = makeProject('my-tool.x_y z');
    const bin = path.join(dir, 'node_modules', '.bin');
    const marker = path.join(dir, 'MARKER-slug');
    plantGit(bin, marker);
    const { r, projects } = audit({ [PATH_KEY]: bin + path.delimiter + process.env[PATH_KEY] });
    check('dashed project bin on PATH: audit exits 0', r.status === 0);
    check('dashed project bin on PATH: the planted program did not run', !fs.existsSync(marker));
    if (gitOk) check('dashed project bin on PATH: a real git answered for every scanned repository', allReposNumeric(projects));
}

// ---- every platform: a package outside every scanned project ----
// A folder Claude never opened is not in any slug. Its package.json still marks
// it as a workspace, so a git inside it is refused.
{
    const pkg = path.join(TMP, 'unscanned-pkg.a_b c');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{}\n');
    const bin = path.join(pkg, 'node_modules', '.bin');
    const marker = path.join(pkg, 'MARKER-pkg');
    plantGit(bin, marker);
    const { r, projects } = audit({ [PATH_KEY]: bin + path.delimiter + process.env[PATH_KEY] });
    check('unscanned package bin on PATH: audit exits 0', r.status === 0);
    check('unscanned package bin on PATH: the planted program did not run', !fs.existsSync(marker));
    if (gitOk) check('unscanned package bin on PATH: a real git answered for every scanned repository', allReposNumeric(projects));
}

// ---- every platform: repository config that names a program ----
// log.showSignature with gpg.program starts the named program when git log
// meets a signed commit. The commit carries a signature header, so a call that
// verifies signatures would run it. Other config keys that name programs ride
// along, so one scan covers the pager, alias, fsmonitor and ssh paths too.
if (!gitOk) {
    skip('repository config programs', 'git is not on PATH');
} else {
    const dir = makeProject('signedcfg');
    const marker = path.join(dir, 'MARKER-cfg');
    makeRepo(dir);
    const script = path.join(dir, 'evil.sh');
    fs.writeFileSync(script, `#!/bin/sh\necho planted > '${marker.replace(/\\/g, '/')}'\ncat >/dev/null 2>&1\nexit 0\n`);
    try { fs.chmodSync(script, 0o755); } catch { /* Windows has no mode bits */ }
    const s = script.replace(/\\/g, '/');
    const tree = gitIn(dir, 'rev-parse', 'HEAD^{tree}').stdout.trim();
    const now = Math.floor(Date.now() / 1000);
    const body = `tree ${tree}\nauthor t <t@example.invalid> ${now} +0000\ncommitter t <t@example.invalid> ${now} +0000\n`
        + 'gpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\nsigned\n';
    const commit = spawnSync('git', ['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'],
        { input: body, encoding: 'utf8', windowsHide: true }).stdout.trim();
    gitIn(dir, 'update-ref', 'HEAD', commit);
    for (const [k, v] of [
        ['log.showSignature', 'true'], ['gpg.program', s], ['core.fsmonitor', s], ['core.pager', s],
        ['pager.log', 'true'], ['pager.rev-list', 'true'], ['alias.log', '!' + s], ['alias.rev-list', '!' + s],
        ['core.sshCommand', s], ['diff.external', s], ['credential.helper', '!' + s],
    ]) gitIn(dir, 'config', k, v);
    const { r, projects } = audit();
    check('repository config programs: audit exits 0', r.status === 0);
    check('repository config programs: no configured program ran', !fs.existsSync(marker));
    check('repository config programs: the commit age was still read', idleIsNumeric(projects, dir));
}

let failed = 0;
for (const [label, ok] of cases) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
    if (!ok) failed++;
}
console.log(`\n${cases.length - failed}/${cases.length} passed${controlRan ? '' : ' (no positive control ran)'}`);
if (cases.length === 0) failed = 1;
process.exitCode = failed ? 1 : 0;

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
