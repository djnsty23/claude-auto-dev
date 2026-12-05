#!/usr/bin/env node
// Tests that autodev-memory's hooks never write project state through a link.
//
// The hooks keep small state files under <project>/.claude: the knowledge
// throttle (knowledge-surfaced) and the session carrier (memory-sessions/).
// A cloned repository decides what <project>/.claude is. If it ships that
// directory, or a file inside it, as a symlink or junction, a write that
// follows the link lands outside the workspace. These cases build exactly that
// layout in a temp dir and run the REAL hooks as subprocesses, then read the
// outside files back byte for byte.
//
// Each refusal case has a positive control on a plain directory, so a hook that
// never reached its write cannot pass as one that refused it.
//
// Run: node tooling/test-memory-state-write.js  (exit 1 on any failure)

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CAPTURE = path.resolve(__dirname, '..', 'plugins', 'autodev-memory', 'hooks', 'memory-capture.js');
const SESSION_START = path.resolve(__dirname, '..', 'plugins', 'autodev-memory', 'hooks', 'memory-session-start.js');
const REPO_SCRIPTS = path.resolve(__dirname, '..', 'plugins', 'autodev-memory', 'scripts');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memstate-')));
process.env.HOME = TMP;
process.env.USERPROFILE = TMP;

// The classifier is left out so the capture block is skipped and the only
// writes under test are the throttle and the carrier.
const PLUGIN_ROOT = path.join(TMP, 'fake-plugin');
fs.mkdirSync(path.join(PLUGIN_ROOT, 'scripts'), { recursive: true });
fs.cpSync(REPO_SCRIPTS, path.join(PLUGIN_ROOT, 'scripts'), {
    recursive: true,
    filter: (src) => src !== path.join(REPO_SCRIPTS, 'observation-classifier.js'),
});
const memDB = require(path.join(PLUGIN_ROOT, 'scripts', 'memory-db.js'));

const cases = [];
const check = (label, ok) => cases.push([label, !!ok]);
const skip = (label, why) => console.log(`[skip] ${label}: ${why}`);

const SESSION = 'state-sess-1';
const ENV = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, HOME: TMP, USERPROFILE: TMP };

function runHook(hook, cwd, payload) {
    return spawnSync(process.execPath, [hook], {
        input: JSON.stringify({ session_id: SESSION, cwd, ...payload }),
        encoding: 'utf8',
        cwd,
        env: ENV,
        windowsHide: true,
    });
}
const edit = (proj, rel) => runHook(CAPTURE, proj, {
    tool_name: 'Edit', tool_input: { file_path: path.join(proj, rel) }, tool_response: 'ok',
});

function project(name) {
    const p = path.join(TMP, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
}
// An outside directory holding a file the hook must never touch.
function outside(name, fileName, bytes) {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir, { recursive: true });
    if (fileName) fs.writeFileSync(path.join(dir, fileName), bytes);
    return dir;
}
const snapshot = (dir) => fs.readdirSync(dir).sort().map((f) => {
    const p = path.join(dir, f);
    const st = fs.lstatSync(p);
    return `${f}:${st.isFile() ? fs.readFileSync(p).toString('base64') : 'dir'}`;
}).join('|');

// A directory link a test process can always create: a junction on Windows,
// a directory symlink elsewhere ('junction' is ignored off Windows).
function dirLink(target, at) {
    fs.symlinkSync(target, at, 'junction');
}

if (!memDB.isAvailable()) {
    skip('every case', 'node:sqlite is unavailable, so the hooks never reach their writes');
    console.log('\n0 run, suite skipped');
} else {
    // ------------------------------------------------------------------
    // Control: a plain .claude directory still gets the throttle marker.
    // ------------------------------------------------------------------
    {
        const proj = project('plain');
        const r = edit(proj, 'src/x/y.js');
        const file = path.join(proj, '.claude', 'knowledge-surfaced');
        check('control: plain project exits 0', r.status === 0);
        check('control: plain project writes the throttle marker',
            fs.existsSync(file) && fs.readFileSync(file, 'utf8').split('\n').includes(`${SESSION}\tsrc/x`));
        check('control: plain project prints nothing (no knowledge seeded)', r.stdout === '' && r.stderr === '');
    }

    // ------------------------------------------------------------------
    // F1a: <project>/.claude is a junction to an outside directory that
    // already holds a knowledge-surfaced file. The append must not land.
    // ------------------------------------------------------------------
    {
        const out = outside('outside-a', 'knowledge-surfaced', 'ORIGINAL LINE\n');
        const before = snapshot(out);
        const proj = project('linked-claude');
        dirLink(out, path.join(proj, '.claude'));
        const r = edit(proj, 'src/x/y.js');
        check('F1a: .claude junction: hook exits 0', r.status === 0);
        check('F1a: .claude junction: outside directory is byte-identical', snapshot(out) === before);
        check('F1a: .claude junction: refusal is silent (no stdout, no stderr)', r.stdout === '' && r.stderr === '');
    }

    // ------------------------------------------------------------------
    // F1b: same, but the outside file is over the 64 KB reset size, so the
    // old code deleted it before it ever appended.
    // ------------------------------------------------------------------
    {
        const out = outside('outside-b', 'knowledge-surfaced', 'X'.repeat(70 * 1024));
        const before = snapshot(out);
        const proj = project('linked-claude-big');
        dirLink(out, path.join(proj, '.claude'));
        edit(proj, 'src/x/y.js');
        check('F1b: .claude junction over the reset size: outside file is neither deleted nor changed',
            snapshot(out) === before);
    }

    // ------------------------------------------------------------------
    // F1c: .claude is a real directory, knowledge-surfaced is a file symlink.
    // ------------------------------------------------------------------
    {
        const out = outside('outside-c', 'target.txt', 'DO NOT TOUCH\n');
        const before = snapshot(out);
        const proj = project('linked-file');
        fs.mkdirSync(path.join(proj, '.claude'));
        let made = false;
        try {
            fs.symlinkSync(path.join(out, 'target.txt'), path.join(proj, '.claude', 'knowledge-surfaced'), 'file');
            made = true;
        } catch (e) {
            skip('F1c: file symlink at .claude/knowledge-surfaced',
                `this process cannot create a file symlink (${e.code}); F1a and F1b cover the junction form`);
        }
        if (made) {
            const r = edit(proj, 'src/x/y.js');
            check('F1c: file symlink: hook exits 0', r.status === 0);
            check('F1c: file symlink: outside file is byte-identical', snapshot(out) === before);
        }
    }

    // ------------------------------------------------------------------
    // F1d: an area carrying a newline must not add a second line to the
    // throttle file. Windows cannot create such a directory, and the hook
    // does not need it to exist: the path only has to be in the payload.
    // ------------------------------------------------------------------
    {
        const proj = project('newline-area');
        const r = edit(proj, 'src\nother-session\tforged/sub/x.js');
        const file = path.join(proj, '.claude', 'knowledge-surfaced');
        const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
        check('F1d: newline area: hook exits 0', r.status === 0);
        check('F1d: newline area: the marker was still written (control)', lines.length >= 1);
        check('F1d: newline area: every line belongs to this session with exactly one tab',
            lines.length >= 1 && lines.every((l) => l.startsWith(`${SESSION}\t`) && l.split('\t').length === 2));
    }

    // ------------------------------------------------------------------
    // F1e: the session carrier, written by SessionStart, through a
    // .claude junction and through a memory-sessions junction.
    // ------------------------------------------------------------------
    {
        const plain = project('carrier-plain');
        const rc = runHook(SESSION_START, plain, {});
        check('control: SessionStart writes the carrier in a plain project',
            rc.status === 0 && fs.existsSync(path.join(plain, '.claude', 'memory-sessions', SESSION)));

        const outA = outside('outside-e1', null);
        const projA = project('carrier-linked-claude');
        dirLink(outA, path.join(projA, '.claude'));
        const ra = runHook(SESSION_START, projA, {});
        check('F1e: .claude junction: SessionStart exits 0', ra.status === 0);
        check('F1e: .claude junction: nothing is created in the outside directory',
            fs.readdirSync(outA).length === 0);

        const outB = outside('outside-e2', null);
        const projB = project('carrier-linked-sessions');
        fs.mkdirSync(path.join(projB, '.claude'));
        dirLink(outB, path.join(projB, '.claude', 'memory-sessions'));
        const rb = runHook(SESSION_START, projB, {});
        check('F1e: memory-sessions junction: SessionStart exits 0', rb.status === 0);
        check('F1e: memory-sessions junction: nothing is created in the outside directory',
            fs.readdirSync(outB).length === 0);
    }

    // ------------------------------------------------------------------
    // F1f: knowledge-surfaced is a HARD link to an outside file. lstat sees a
    // regular file, so only the link count shows the second name.
    // ------------------------------------------------------------------
    {
        const out = outside('outside-f', 'target.txt', 'HARD LINKED\n');
        const proj = project('hardlinked-file');
        fs.mkdirSync(path.join(proj, '.claude'));
        let made = false;
        try { fs.linkSync(path.join(out, 'target.txt'), path.join(proj, '.claude', 'knowledge-surfaced')); made = true; } catch (e) {
            skip('F1f: hard-linked state file', `this file system refused a hard link (${e.code})`);
        }
        if (made) {
            const before = snapshot(out);
            const r = edit(proj, 'src/x/y.js');
            check('F1f: hard-linked state file: hook exits 0', r.status === 0);
            check('F1f: hard-linked state file: outside file is byte-identical', snapshot(out) === before);
        }
    }

    // ------------------------------------------------------------------
    // F1g and F1h swap a path in the window between workspace-state's check
    // and its use. The module is loaded in this process from the plugin copy,
    // and fs.lstatSync is wrapped so the swap happens straight after the lstat
    // of one chosen path: a race made deterministic.
    // ------------------------------------------------------------------
    const ws = require(path.join(PLUGIN_ROOT, 'scripts', 'workspace-state.js'));
    function afterLstatOf(target, swap, fn) {
        const real = fs.lstatSync;
        let done = false;
        fs.lstatSync = function (p, ...rest) {
            const st = real.call(fs, p, ...rest);
            if (!done && path.resolve(String(p)) === target) { done = true; swap(); }
            return st;
        };
        try { return fn(); } finally { fs.lstatSync = real; }
    }

    // F1g: .claude passes its lstat as a directory, then becomes a junction to
    // an outside directory. The lstat walk has already passed it, so only the
    // real-path check can refuse the write.
    {
        const out = outside('outside-g', 'state.txt', 'OUTSIDE STATE\n');
        const before = snapshot(out);
        const proj = project('swapped-claude');
        const dot = path.join(proj, '.claude');
        fs.mkdirSync(dot);
        const swap = () => { fs.renameSync(dot, dot + '-was'); dirLink(out, dot); };
        const wrote = afterLstatOf(dot, swap, () => ws.writeFile(proj, ['.claude', 'state.txt'], 'PLANTED\n'));
        check('F1g: .claude swapped for a junction after its lstat: writeFile refuses', wrote === false);
        check('F1g: .claude swapped for a junction after its lstat: outside directory is byte-identical', snapshot(out) === before);
        fs.rmSync(dot, { recursive: false, force: true });
        fs.renameSync(dot + '-was', dot);
        const read = afterLstatOf(dot, swap, () => ws.readFile(proj, ['.claude', 'state.txt']));
        check('F1g: .claude swapped for a junction after its lstat: readFile refuses', read === null);
    }

    // F1h: the state file passes its lstat as a singly linked file, then is
    // replaced by a hard link to an outside file. Opening with O_TRUNC empties
    // the outside file before any check on the opened handle can refuse it.
    {
        const out = outside('outside-h', 'target.txt', 'MUST SURVIVE\n');
        const before = snapshot(out);
        const proj = project('swapped-file');
        fs.mkdirSync(path.join(proj, '.claude'));
        const file = path.join(proj, '.claude', 'state.txt');
        fs.writeFileSync(file, 'old\n');
        const swap = () => { fs.unlinkSync(file); fs.linkSync(path.join(out, 'target.txt'), file); };
        const wrote = afterLstatOf(file, swap, () => ws.writeFile(proj, ['.claude', 'state.txt'], 'PLANTED\n'));
        check('F1h: state file swapped for a hard link after its lstat: writeFile refuses', wrote === false);
        check('F1h: state file swapped for a hard link after its lstat: outside file is not truncated or changed', snapshot(out) === before);
        const plain = project('rewrite-plain');
        check('control: writeFile replaces a plain state file',
            ws.writeFile(plain, ['.claude', 'state.txt'], 'first line that is longer\n')
            && ws.writeFile(plain, ['.claude', 'state.txt'], 'second\n')
            && fs.readFileSync(path.join(plain, '.claude', 'state.txt'), 'utf8') === 'second\n');
    }

    // ------------------------------------------------------------------
    // The open itself. fs.openSync is wrapped so a swap happens straight
    // before it, and optionally a swap back straight after it.
    // ------------------------------------------------------------------
    function aroundOpen(before, after, fn) {
        const real = fs.openSync;
        let done = false;
        fs.openSync = function (...args) {
            if (done) return real.apply(fs, args);
            done = true;
            before();
            try { return real.apply(fs, args); } finally { if (after) after(); }
        };
        try { return fn(); } finally { fs.openSync = real; }
    }
    const unlinkDir = (p) => { try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); } };

    // P6: an EXISTING state file. .claude becomes a junction to an outside
    // folder holding a file of the same name just before the open, and is put
    // back just after it, so the parent directory looks untouched afterwards.
    // Only the dev/ino comparison with the walk can refuse this write.
    {
        const out = outside('outside-p6', 'state.txt', 'OUTSIDE P6\n');
        const before = snapshot(out);
        const proj = project('p6-swap');
        const dot = path.join(proj, '.claude');
        fs.mkdirSync(dot);
        fs.writeFileSync(path.join(dot, 'state.txt'), 'inside\n');
        const wrote = aroundOpen(
            () => { fs.renameSync(dot, dot + '-was'); dirLink(out, dot); },
            () => { unlinkDir(dot); fs.renameSync(dot + '-was', dot); },
            () => ws.appendLine(proj, ['.claude', 'state.txt'], 'PLANTED'));
        check('P6: .claude swapped and restored around the open: appendLine refuses', wrote === false);
        check('P6: .claude swapped and restored around the open: outside file is byte-identical', snapshot(out) === before);
        check('P6: the inside file is unchanged too', fs.readFileSync(path.join(dot, 'state.txt'), 'utf8') === 'inside\n');
    }

    // Identity is compared as BigInt. An NTFS file id is 64 bits and a double
    // is exact only to 2^53, so two ids past that can round to one number and
    // compare equal. The walk's ids must therefore be BigInt, and the size it
    // reports a plain number for its callers.
    {
        const proj = project('bigint-id');
        fs.mkdirSync(path.join(proj, '.claude'));
        fs.writeFileSync(path.join(proj, '.claude', 'state.txt'), 'abc\n');
        const r = ws.resolveFile(proj, ['.claude', 'state.txt']);
        check('identity: the walk records dev and ino as BigInt',
            !!r && typeof r.id.ino === 'bigint' && typeof r.id.dev === 'bigint' && typeof r.dirId.ino === 'bigint');
        check('identity: the size stays a number', !!r && r.size === 4);
        check('identity: a BigInt-identified file still takes an append', ws.appendLine(proj, ['.claude', 'state.txt'], 'x') === true);
    }

    // P6, the replaced file: the vetted state file is swapped for a different
    // file at the same path before the open and left there. The parent and the
    // path both check out after the open, so only the dev/ino comparison with
    // the walk refuses it: a write goes to the file the walk vetted or nowhere.
    // The replacement is written first and renamed over the vetted file, so
    // both inodes exist at once and their numbers differ. Unlinking first and
    // then creating lets ext4 hand the freed number straight back (measured 5
    // of 5), which makes the new file indistinguishable by dev/ino. Such a file
    // is a fresh, singly linked inode in the vetted folder, so no write leaves
    // the project through it. An attacker's existing file always keeps its own
    // number.
    {
        const proj = project('p6-replaced');
        const dot = path.join(proj, '.claude');
        fs.mkdirSync(dot);
        const file = path.join(dot, 'state.txt');
        fs.writeFileSync(file, 'vetted\n');
        const wrote = aroundOpen(
            () => { fs.writeFileSync(file + '.new', 'replacement\n'); fs.renameSync(file + '.new', file); },
            null,
            () => ws.appendLine(proj, ['.claude', 'state.txt'], 'PLANTED'));
        check('P6: state file replaced before the open and left there: appendLine refuses', wrote === false);
        check('P6: the replacement file is unchanged', fs.readFileSync(file, 'utf8') === 'replacement\n');
    }

    // U4: a state file that does NOT exist yet. .claude becomes a junction just
    // before the exclusive create and stays one, so the create lands outside.
    // The parent re-check after the open refuses it and removes what it made.
    {
        const out = outside('outside-u4', null, null);
        const before = snapshot(out);
        const proj = project('u4-swap');
        const dot = path.join(proj, '.claude');
        fs.mkdirSync(dot);
        const wrote = aroundOpen(
            () => { fs.renameSync(dot, dot + '-was'); dirLink(out, dot); },
            null,
            () => ws.appendLine(proj, ['.claude', 'new-state.txt'], 'PLANTED'));
        check('U4: .claude swapped before a create: appendLine refuses', wrote === false);
        check('U4: .claude swapped before a create: the outside directory holds no new file', snapshot(out) === before);
        unlinkDir(dot);
        fs.renameSync(dot + '-was', dot);
        check('control: appendLine creates a new state file in a plain .claude',
            ws.appendLine(proj, ['.claude', 'new-state.txt'], 'line') === true
            && fs.readFileSync(path.join(dot, 'new-state.txt'), 'utf8') === 'line\n');
    }

    // P15: listDir refuses a directory link, and a directory swapped for a
    // junction after its lstat (the real-path check catches that one).
    {
        const out = outside('outside-p15', 'secret.txt', 'S\n');
        const linked = project('p15-linked');
        dirLink(out, path.join(linked, '.claude'));
        check('P15: listDir refuses a .claude junction', ws.listDir(linked, ['.claude']) === null);
        const proj = project('p15-swap');
        const dot = path.join(proj, '.claude');
        fs.mkdirSync(dot);
        fs.writeFileSync(path.join(dot, 'mine.txt'), 'm\n');
        check('control: listDir lists a plain .claude', JSON.stringify(ws.listDir(proj, ['.claude'])) === '["mine.txt"]');
        const listed = afterLstatOf(dot, () => { fs.renameSync(dot, dot + '-was'); dirLink(out, dot); },
            () => ws.listDir(proj, ['.claude']));
        check('P15: .claude swapped for a junction after its lstat: listDir refuses', listed === null);
        unlinkDir(dot);
        fs.renameSync(dot + '-was', dot);
    }

    // P13: every line break a reader honours becomes a space, NEL included.
    {
        const breaks = ['\r', '\n', '\u2028', '\u2029', '\u0085'];
        check('P13: oneLine flattens CR, LF, LS, PS and NEL', breaks.every((b) => ws.oneLine('a' + b + 'b') === 'a b'));
        const proj = project('p13-nel');
        ws.appendLine(proj, ['.claude', 'nel.txt'], 'first\u0085second');
        check('P13: appendLine writes a NEL value as one line',
            fs.readFileSync(path.join(proj, '.claude', 'nel.txt'), 'utf8') === 'first second\n');
    }

    let failed = 0;
    for (const [label, ok] of cases) {
        if (!ok) console.log(`FAIL  ${label}`);
        if (!ok) failed++;
    }
    console.log(`\n${cases.length - failed}/${cases.length} passed`);
    if (cases.length === 0) failed = 1;
    process.exitCode = failed ? 1 : 0;
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
