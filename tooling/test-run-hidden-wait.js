#!/usr/bin/env node
'use strict';
// Suite for plugins/autodev-core/scripts/run-hidden-wait.vbs, the windowless host of a scheduled
// task. Task Scheduler's last result is wscript's exit code, so a launcher that does not wait
// reports 0 for a command that refused. Each case spawns wscript.exe itself and reads its code.
// The refusing child is the shipped runtime-release.js in an empty claude dir.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPTS = path.resolve(__dirname, '../plugins/autodev-core/scripts');
const VBS = path.join(SCRIPTS, 'run-hidden-wait.vbs');
let ran = 0;
let failed = 0;
function check(name, ok, detail) {
    ran++;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + String(detail).slice(0, 400)}`);
}

const src = fs.existsSync(VBS) ? fs.readFileSync(VBS, 'utf8') : '';
check('the launcher ships, and is ASCII so wscript reads it on any code page', src && !/[^\x00-\x7f]/.test(src), VBS);

// The refusing child on its own, on every platform. Without it nothing ran the subject off
// Windows, and the Linux sweep rightly called this suite vacuous.
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-hidden-direct-'));
    try {
        const env = { ...process.env, BRAIN_CLOCK_CLAUDE_DIR: dir };
        delete env.AUTODEV_RUNTIME_DIR;
        const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'runtime-release.js'), 'run', 'brain-clock.js', 'tick'],
            { env, encoding: 'utf8', timeout: 60000, windowsHide: true });
        check('the hosted command exits 1 when no release is active', r.status === 1, r.status);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
}

if (process.platform !== 'win32') {
    console.log('SKIP the wscript cases: wscript.exe is Windows only');
} else {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run hidden '));
    try {
        const env = { ...process.env, BRAIN_CLOCK_CLAUDE_DIR: path.join(root, 'claude') };
        delete env.AUTODEV_RUNTIME_DIR;
        // //B: an error is an exit code, never a dialog on the screen of whoever runs the suite.
        const wsh = (...args) => {
            const r = spawnSync('wscript.exe', ['//B', '//Nologo', VBS, ...args], { env, encoding: 'utf8', timeout: 60000, windowsHide: true });
            return r.error ? r.error.code : r.status;
        };
        const child = path.join(root, 'child.js');
        const out = path.join(root, 'out.json');
        fs.writeFileSync(child, "setTimeout(() => { require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3))); process.exitCode = Number(process.argv[3]); }, 400);");

        const refused = wsh(process.execPath, path.join(SCRIPTS, 'runtime-release.js'), 'run', 'brain-clock.js', 'tick');
        check('a refused launch is a non-zero result', refused === 1, refused);
        const st = JSON.parse(fs.readFileSync(path.join(root, 'claude', 'autodev', 'runtime', 'launch-state.json'), 'utf8'));
        check('  and it was the refusal that ran', /^no-active-release/.test(st.lastRefusal), JSON.stringify(st));
        check('a command that succeeds is 0', wsh(process.execPath, child, out, '0') === 0);
        check('any other exit code passes through', wsh(process.execPath, child, out, '7', 'a b', '--act', 'x,y') === 7);
        check('  with every argument whole, spaces included', fs.readFileSync(out, 'utf8') === JSON.stringify(['7', 'a b', '--act', 'x,y']), fs.readFileSync(out, 'utf8'));
        const missing = wsh(path.join(root, 'no-such.exe'));
        check('a command that cannot start is 127', missing === 127, missing);
        const none = wsh();
        check('no command is 2', none === 2, none);
    } finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
}
console.log(`\ntest-run-hidden-wait: ${ran - failed}/${ran} checks passed`);
process.exitCode = failed ? 1 : 0;
