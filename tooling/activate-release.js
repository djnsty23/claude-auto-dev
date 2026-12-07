#!/usr/bin/env node
// activate-release.js: install a published release on this machine and make the clock run it.
//
// A publish moves `stable` and nothing else. The clock runs the release its pointer names, so a
// release that is not activated is not running, and once a plugin update drops the pinned folder
// the clock refuses to start. publish-release.js ends by running this.
//
// It updates the three plugins, pins the installed scripts folder, activates it, then reads the
// pointer back and rehashes the release. Running it again is safe.
//
// Run:  node tooling/activate-release.js --version 8.205.0
// Env:  AUTODEV_CLAUDE_BIN names the claude binary (a .js path runs with this node).
// Exit: 0 active and verified · 1 not activated, with the reason

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PLUGINS = ['autodev-core', 'autodev-memory', 'autodev-stack'];
const VERSION_RE = /^\d+\.\d+\.\d+$/;

function claudeBin(env = process.env) {
    if (env.AUTODEV_CLAUDE_BIN) return env.AUTODEV_CLAUDE_BIN;
    // npm's `claude` is a .cmd shim on Windows, which spawn cannot start without a shell.
    const exe = env.APPDATA && path.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    return process.platform === 'win32' && exe && fs.existsSync(exe) ? exe : 'claude';
}

function run(bin, args) {
    const js = /\.js$/i.test(bin);
    const r = spawnSync(js ? process.execPath : bin, js ? [bin, ...args] : args,
        { encoding: 'utf8', windowsHide: true, timeout: 300000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: !r.error && r.status === 0, out: (r.stdout || '').trim(), why: r.error ? r.error.message : (r.stderr || r.stdout || `exit ${r.status}`).trim() };
}

/** { ok, message }. Never throws for a failed step: the message names it. */
function activateRelease(version) {
    // runtime-release.js reads the same variable, so both always mean one folder.
    const claudeDir = process.env.BRAIN_CLOCK_CLAUDE_DIR || path.join(os.homedir(), '.claude');
    const bin = claudeBin();
    const steps = [['plugin', 'marketplace', 'update', 'autodev'], ...PLUGINS.map((p) => ['plugin', 'update', `${p}@autodev`])];
    for (const args of steps) {
        const r = run(bin, args);
        if (!r.ok) return { ok: false, message: `claude ${args.join(' ')} failed: ${r.why}` };
    }
    const cache = path.join(claudeDir, 'plugins', 'cache', 'autodev');
    const missing = PLUGINS.filter((p) => !fs.existsSync(path.join(cache, p, version)));
    if (missing.length) return { ok: false, message: `the update did not install ${version} of ${missing.join(', ')} under ${cache}` };

    const scripts = path.join(cache, 'autodev-core', version, 'scripts');
    const runtime = path.join(scripts, 'runtime-release.js');
    for (const args of [['release', '--from', scripts, '--version', version], ['activate', '--version', version], ['verify']]) {
        const r = run(runtime, args);
        if (!r.ok) return { ok: false, message: `runtime-release ${args[0]} failed: ${r.why}` };
        console.log(`activate-release: ${args[0]} ok`);
    }
    const pointer = path.join(process.env.AUTODEV_RUNTIME_DIR || path.join(claudeDir, 'autodev', 'runtime'), 'current.json');
    let now = null;
    try { now = JSON.parse(fs.readFileSync(pointer, 'utf8')); } catch { /* reported below */ }
    if (!now || now.version !== version || typeof now.root !== 'string' || !fs.existsSync(now.root)) {
        return { ok: false, message: `${pointer} names ${now ? `${now.version} at ${now.root}` : 'nothing readable'}, not an installed ${version}` };
    }
    return { ok: true, message: `v${version} is active, previous ${now.previous || 'none'}` };
}

function main(argv) {
    const version = argv[0] === '--version' && argv.length === 2 ? argv[1] : '';
    if (!VERSION_RE.test(version)) { console.error('activate-release: --version X.Y.Z is required'); return 1; }
    const r = activateRelease(version);
    (r.ok ? console.log : console.error)(`activate-release: ${r.ok ? '' : 'NOT ACTIVE: '}${r.message}`);
    return r.ok ? 0 : 1;
}

module.exports = { activateRelease };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
