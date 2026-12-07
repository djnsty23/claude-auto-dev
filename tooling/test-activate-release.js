#!/usr/bin/env node
'use strict';
// Suite for tooling/activate-release.js: a published release ends up running, or the run says why
// not. The subject runs as a subprocess in a scratch claude dir. The claude stub "installs" by
// copying the shipped autodev-core scripts into that dir's plugin cache, so the pin, the
// activation and the read-back are the real runtime-release.js.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SUBJECT = path.join(__dirname, 'activate-release.js');
let ran = 0;
let failed = 0;
function check(name, ok, detail) {
    ran++;
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ': ' + String(detail).slice(0, 600)}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activate-'));
try {
    const stub = path.join(root, 'claude-stub.js');
    fs.writeFileSync(stub, `'use strict';
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2).join(' ');
fs.appendFileSync(process.env.STUB_LOG, a + '\\n');
if (process.env.STUB_FAIL && a.includes(process.env.STUB_FAIL)) { console.error('stub: refused'); process.exitCode = 1; return; }
const m = /^plugin update (autodev-[a-z]+)@autodev$/.exec(a);
if (!m) return;
const to = path.join(process.env.BRAIN_CLOCK_CLAUDE_DIR, 'plugins', 'cache', 'autodev', m[1], process.env.STUB_VERSION);
fs.mkdirSync(to, { recursive: true });
if (m[1] === 'autodev-core') fs.cpSync(process.env.STUB_SCRIPTS, path.join(to, 'scripts'), { recursive: true });
`);
    let n = 0;
    const go = (dir, args, env = {}) => {
        const log = path.join(root, `log-${++n}`);
        fs.writeFileSync(log, '');
        const e = { ...process.env, BRAIN_CLOCK_CLAUDE_DIR: dir, AUTODEV_CLAUDE_BIN: stub, STUB_LOG: log, STUB_VERSION: '9.1.0',
            STUB_SCRIPTS: path.join(ROOT, 'plugins', 'autodev-core', 'scripts'), ...env };
        delete e.AUTODEV_RUNTIME_DIR;
        const r = spawnSync(process.execPath, [SUBJECT, ...args], { env: e, encoding: 'utf8', timeout: 120000, windowsHide: true });
        return { code: r.status, out: r.stdout + r.stderr, calls: fs.readFileSync(log, 'utf8').trim().split('\n') };
    };
    const pointer = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'autodev', 'runtime', 'current.json'), 'utf8')); } catch { return null; } };
    const live = path.join(root, 'live');
    fs.mkdirSync(live);

    const first = go(live, ['--version', '9.1.0']);
    const p1 = pointer(live);
    check('a published release is installed and active', first.code === 0 && p1 && p1.version === '9.1.0' && fs.existsSync(p1.root), first.out);
    check('  after updating the marketplace, then all three plugins',
        first.calls.join('|') === 'plugin marketplace update autodev|plugin update autodev-core@autodev|plugin update autodev-memory@autodev|plugin update autodev-stack@autodev', first.calls.join('|'));
    check('a second run is safe', go(live, ['--version', '9.1.0']).code === 0);

    const next = go(live, ['--version', '9.2.0'], { STUB_VERSION: '9.2.0' });
    const p2 = pointer(live);
    check('the next release replaces it and keeps it to roll back to', next.code === 0 && p2.version === '9.2.0' && p2.previous === '9.1.0', next.out);

    const stale = go(live, ['--version', '9.3.0'], { STUB_VERSION: '9.2.0' });
    check('an update that installed another version is red', stale.code === 1 && /did not install 9\.3\.0/.test(stale.out), stale.out);
    const refused = go(live, ['--version', '9.3.0'], { STUB_VERSION: '9.3.0', STUB_FAIL: 'autodev-memory' });
    check('a failed plugin update is red and names the plugin', refused.code === 1 && /update autodev-memory@autodev failed: stub: refused/.test(refused.out), refused.out);
    fs.appendFileSync(path.join(p2.root, 'brain-clock.js'), '\n// changed after it was pinned\n');
    const changed = go(live, ['--version', '9.2.0'], { STUB_VERSION: '9.9.9' });
    check('a release whose bytes changed is red', changed.code === 1 && /runtime-release release failed/.test(changed.out), changed.out);
    check('no failure moved the pointer', pointer(live).version === '9.2.0' && pointer(live).activatedAt === p2.activatedAt);

    const bare = go(live, []);
    check('no version is refused before anything runs', bare.code === 1 && bare.calls.join('') === '', bare.out);
} finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log(`\ntest-activate-release: ${ran - failed}/${ran} checks passed`);
process.exitCode = failed ? 1 : 0;
