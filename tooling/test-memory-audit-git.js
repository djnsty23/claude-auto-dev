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

// No dashes in the prefix: the project slug encoding replaces separators with
// '-', so a dash in the temp path would decode to a different directory.
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memauditgit')));
const CONFIG = path.join(TMP, 'claudeconfig');
fs.mkdirSync(path.join(CONFIG, 'projects'), { recursive: true });

const cases = [];
const check = (label, ok) => cases.push([label, !!ok]);
const skip = (label, why) => console.log(`[skip] ${label}: ${why}`);

const slugFor = (p) => p.replace(/^([A-Za-z]):/, '$1-').replace(/[\\/]/g, '-');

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

// ---- positive control: a real repository still gets a commit age ----
let controlRan = false;
if (!gitOk) {
    skip('control: real repository', 'git is not on PATH, so no case can show git still runs');
} else {
    const real = makeProject('realrepo');
    const g = (...a) => spawnSync('git', ['-C', real, ...a], { encoding: 'utf8', windowsHide: true });
    g('init', '-q');
    fs.writeFileSync(path.join(real, 'f.txt'), 'x');
    g('add', 'f.txt');
    g('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init');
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
    const fake = path.join(dir, 'git.exe');
    try { fs.linkSync(process.execPath, fake); } catch { fs.copyFileSync(process.execPath, fake); }
    // `git log -1 --format=%ct` run as node loads ./log.js from the cwd.
    fs.writeFileSync(path.join(dir, 'log.js'),
        `require('fs').writeFileSync(${JSON.stringify(marker)}, 'planted');\n`);
    const { r } = audit();
    check('planted git.exe: audit exits 0', r.status === 0);
    check('planted git.exe: the planted program did not run', !fs.existsSync(marker));
}

// ---- every platform: the project directory itself is on PATH ----
{
    const dir = makeProject('onpath');
    const marker = path.join(dir, 'MARKER-path');
    if (WIN) {
        fs.writeFileSync(path.join(dir, 'git.cmd'), `@echo off\r\necho planted> "${marker}"\r\n`);
    } else {
        fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\necho planted > '${marker}'\n`);
        fs.chmodSync(path.join(dir, 'git'), 0o755);
    }
    const { r } = audit({ [PATH_KEY]: dir + path.delimiter + process.env[PATH_KEY] });
    check('project dir on PATH: audit exits 0', r.status === 0);
    check('project dir on PATH: the planted program did not run', !fs.existsSync(marker));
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
