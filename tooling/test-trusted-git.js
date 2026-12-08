#!/usr/bin/env node
// Tests trusted-git.js, the one way a hook runs git on an untrusted folder, and
// holds every hook to it.
//
// A hook runs inside whatever folder the session opened. Two things can turn a
// git call there into a program the folder chose: WHICH git starts (a git.exe in
// the folder's root is found before PATH on Windows, and a git in a project's
// node_modules/.bin can be first on PATH), and WHAT that git starts (repository
// config can name filters, hooks, an fsmonitor, a pager, a signature verifier,
// and a fetch command for a partial clone).
//
// Every case that asserts "nothing ran" sits beside a control that shows the
// same plant DOES run without the guard, so an empty marker cannot come from a
// plant that never worked.
//
// Run: node tooling/test-trusted-git.js  (exit 1 on any failure)

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CORE = path.join(ROOT, 'plugins', 'autodev-core');
const COPIES = [
    path.join(CORE, 'scripts', 'trusted-git.js'),
    path.join(ROOT, 'plugins', 'autodev-memory', 'scripts', 'trusted-git.js'),
];
const tg = require(COPIES[0]);
const WIN = process.platform === 'win32';
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'trustedgit')));

const cases = [];
const check = (label, ok, detail = '') => cases.push([label, !!ok, detail]);
const skip = (label, why) => console.log(`[skip] ${label}: ${why}`);

// Stock Windows has no NoDefaultCurrentDirectoryInExePath. With it set, the
// current-directory lookup is skipped and the defect hides, so every child
// here runs without it, as a stock terminal would.
function stockEnv(extra = {}) {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^NoDefaultCurrentDirectoryInExePath$/i.test(k)) delete env[k];
    return { ...env, ...extra };
}
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const fwd = (p) => p.replace(/\\/g, '/');
const systemGit = tg.resolveGit();
const gitOk = !!systemGit;
const g = (d, ...a) => spawnSync(systemGit, ['-C', d, ...a], { encoding: 'utf8', windowsHide: true, env: stockEnv() });

// ---- the two copies stay byte-identical ----
{
    const [a, b] = COPIES.map((f) => fs.readFileSync(f));
    check('parity: core and memory trusted-git.js are byte-identical', a.equals(b));
}

// ---- which git: resolveGit refuses every folder a project controls ----
// A file named git (git.exe on Windows) is all resolveGit looks at: it never
// runs the candidate, so an empty file is a faithful plant here.
function fakeGitDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, WIN ? 'git.exe' : 'git');
    fs.writeFileSync(f, '');
    if (!WIN) fs.chmodSync(f, 0o755);
    return f;
}
const only = (dir) => ({ [PATH_KEY]: dir });
{
    const plain = path.join(TMP, 'plainbin');
    const cand = fakeGitDir(plain);
    check('which git: control, a plain folder on PATH is accepted', tg.resolveGit({ env: only(plain) }) === cand);
    check('which git: a folder the caller distrusts is refused', tg.resolveGit({ env: only(plain), untrusted: [plain] }) === null);

    const pkg = path.join(TMP, 'pkg-a.b_c d');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{}\n');
    const pkgBin = path.join(pkg, 'node_modules', '.bin');
    fakeGitDir(pkgBin);
    check('which git: a bin inside a package (package.json above it) is refused', tg.resolveGit({ env: only(pkgBin) }) === null);

    const repo = path.join(TMP, 'repo-a.b_c d');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const repoBin = path.join(repo, 'tools', 'bin');
    fakeGitDir(repoBin);
    check('which git: a bin inside a repository (.git above it) is refused', tg.resolveGit({ env: only(repoBin) }) === null);

    // No markers, so only the slug comparison can refuse it. The name holds a
    // dash, dot, underscore and space, none of which survive a slug decode.
    const proj = path.join(TMP, 'my-tool.x_y z');
    const projBin = path.join(proj, 'node_modules', '.bin');
    const projCand = fakeGitDir(projBin);
    check('which git: control, the unmarked project bin is accepted without its slug', tg.resolveGit({ env: only(projBin) }) === projCand);
    check('which git: the same bin is refused when its project slug is scanned',
        tg.resolveGit({ env: only(projBin), slugs: [tg.slugOf(proj)] }) === null);
    check('which git: a sibling whose slug only shares a prefix is not refused',
        tg.resolveGit({ env: only(projBin), slugs: [tg.slugOf(proj) + 'x'] }) === projCand);

    // A refused entry is skipped, not the end of the search. The layout is
    // inferred, not measured on a Mac: Homebrew on Apple Silicon keeps its own
    // repository at /opt/homebrew, so /opt/homebrew/bin has a .git above it and
    // is refused, and the system git in /usr/bin (the Xcode Command Line Tools,
    // which Homebrew requires) is the next PATH entry.
    const brewBin = path.join(TMP, 'opt-homebrew', 'bin');
    fs.mkdirSync(path.join(TMP, 'opt-homebrew', '.git'), { recursive: true });
    fakeGitDir(brewBin);
    const usrBin = path.join(TMP, 'usr-bin');
    const usrCand = fakeGitDir(usrBin);
    check('which git: past a refused Homebrew-shaped entry, the next PATH entry is used',
        tg.resolveGit({ env: { [PATH_KEY]: brewBin + path.delimiter + usrBin } }) === usrCand);

    check('which git: a relative PATH entry is never used', tg.resolveGit({ env: { [PATH_KEY]: '.' } }) === null);
    check('which git: an empty PATH resolves nothing', tg.resolveGit({ env: { [PATH_KEY]: '' } }) === null);
    if (WIN) {
        const cmdDir = path.join(TMP, 'cmdbin');
        fs.mkdirSync(cmdDir, { recursive: true });
        fs.writeFileSync(path.join(cmdDir, 'git.cmd'), '@echo off\r\n');
        check('which git: a git.cmd, which needs a shell, is never a candidate', tg.resolveGit({ env: only(cmdDir) }) === null);
    }
}

// ---- a real repository: one commit, a file, the commit's author fixed ----
function repoAt(name) {
    const d = path.join(TMP, name);
    fs.mkdirSync(d, { recursive: true });
    g(d, 'init', '-q');
    fs.writeFileSync(path.join(d, 'f.txt'), 'x\n');
    g(d, 'add', 'f.txt');
    g(d, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'i');
    const mk = path.join(d, 'MARK');
    const s = path.join(d, 'evil.sh');
    fs.writeFileSync(s, `#!/bin/sh\necho planted >> '${fwd(mk)}'\ncat\nexit 0\n`);
    try { fs.chmodSync(s, 0o755); } catch { /* Windows has no mode bits */ }
    return { d, mk, s: fwd(s) };
}
const fired = (mk) => { const yes = fs.existsSync(mk); if (yes) fs.unlinkSync(mk); return yes; };

// ---- the env every git child receives ----
if (!gitOk) {
    skip('child env', 'no git on PATH');
} else {
    const { d } = repoAt('envrepo');
    const alias = ['-c', 'alias.penv=!printenv GIT_NO_LAZY_FETCH; printenv GIT_ALLOW_PROTOCOL', 'penv'];
    const r = tg.spawnGit(d, alias, { encoding: 'utf8', env: stockEnv({ GIT_ALLOW_PROTOCOL: 'file:https', GIT_NO_LAZY_FETCH: '0' }) });
    const lines = (r.stdout || '').trim().split(/\r?\n/);
    check('child env: GIT_NO_LAZY_FETCH=1 reaches the child, over a caller value', lines[0] === '1', JSON.stringify(r.stdout));
    check('child env: GIT_ALLOW_PROTOCOL=none reaches the child, over a caller value', lines[1] === 'none', JSON.stringify(r.stdout));
    let thrown = null;
    try { tg.runGit(d, ['rev-parse', '--verify', 'no-such-ref'], {}); } catch (e) { thrown = e; }
    check('runGit throws on a failed git, like execFileSync', !!thrown);
    const missing = tg.spawnGit(d, ['status'], { env: stockEnv(), git: undefined, untrusted: [d], slugs: [] });
    check('spawnGit returns a result object and never throws', missing && 'status' in missing);
}

// ---- the memory copy, driven the same way ----
// The bytes are identical (parity above), but each plugin loads its own file,
// so the memory copy is exercised here too: a content command with a filter
// configured, a distrusted root that leaves no git, and the env block.
if (!gitOk) {
    skip('memory copy', 'no git on PATH');
} else {
    const tgm = require(COPIES[1]);
    const { d, mk, s } = repoAt('memcopy');
    g(d, 'config', 'filter.evil.clean', s);
    fs.writeFileSync(path.join(d, '.gitattributes'), '*.txt filter=evil\n');
    fs.writeFileSync(path.join(d, 'f.txt'), 'changed\n');
    const st = tgm.spawnGit(d, ['status', '--porcelain'], { encoding: 'utf8', env: stockEnv() });
    check('memory copy: status runs and reports the change', st.status === 0 && /f\.txt/.test(st.stdout || ''), JSON.stringify(st.stdout));
    check('memory copy: the configured clean filter never ran', !fired(mk));
    const none = tgm.spawnGit(d, ['status'], { encoding: 'utf8', untrusted: [path.parse(systemGit).root] });
    check('memory copy: with every folder on the git drive distrusted, spawnGit reports ENOENT',
        none.status === null && !!none.error && none.error.code === 'ENOENT', none.error ? none.error.message : JSON.stringify(none.status));
    let thrown = null;
    try { tgm.runGit(d, ['status'], { untrusted: [path.parse(systemGit).root] }); } catch (e) { thrown = e; }
    check('memory copy: runGit throws ENOENT when no git qualifies', !!thrown && thrown.code === 'ENOENT');
    check('memory copy: gitEnv sets both network blocks',
        tgm.gitEnv({}).GIT_NO_LAZY_FETCH === '1' && tgm.gitEnv({}).GIT_ALLOW_PROTOCOL === 'none');
    const bad = repoAt('memcopy-badconfig');
    fs.appendFileSync(path.join(bad.d, '.git', 'config'), '[filter "unterminated\n');
    const refusedRun = tgm.spawnGit(bad.d, ['status', '--short'], { encoding: 'utf8', env: stockEnv() });
    check('memory copy: an unreadable config runs no status and reports ENOENT',
        refusedRun.status === null && !!refusedRun.error && refusedRun.error.code === 'ENOENT' && /cannot be turned off/.test(refusedRun.error.message));
}

// ---- the options every git spawn receives, read from the calls themselves ----
// Each copy is loaded fresh with child_process wrapped, so the options are the
// ones really passed: no console window, no shell, and this module's own
// folder as cwd, never the project.
if (!gitOk) {
    skip('spawn options', 'no git on PATH');
} else {
    const cp = require('child_process');
    const { d } = repoAt('spawnopts');
    g(d, 'config', 'filter.ev.clean', 'true');
    fs.writeFileSync(path.join(d, '.gitattributes'), '*.txt filter=ev\n');
    for (const copy of COPIES) {
        const which = path.basename(path.dirname(path.dirname(copy)));
        const seen = [];
        const real = { execFileSync: cp.execFileSync, spawnSync: cp.spawnSync };
        cp.execFileSync = (file, args, opts) => { seen.push(opts || {}); return real.execFileSync(file, args, opts); };
        cp.spawnSync = (file, args, opts) => { seen.push(opts || {}); return real.spawnSync(file, args, opts); };
        delete require.cache[require.resolve(copy)];
        try {
            const fresh = require(copy);
            fresh.spawnGit(d, ['status', '--short'], { encoding: 'utf8', env: stockEnv() });
            fresh.runGit(d, ['rev-parse', 'HEAD'], { encoding: 'utf8', env: stockEnv() });
        } finally {
            Object.assign(cp, real);
            delete require.cache[require.resolve(copy)];
        }
        const bad = seen.filter((o) => o.windowsHide !== true || o.shell !== false || o.cwd !== path.dirname(copy));
        check(`spawn options (${which}): config read, status and rev-parse all spawned`, seen.length >= 3, `${seen.length} spawns`);
        check(`spawn options (${which}): every spawn hides its window, uses no shell and runs from the module folder`,
            bad.length === 0, JSON.stringify(bad.map((o) => ({ windowsHide: o.windowsHide, shell: o.shell, cwd: o.cwd }))));
    }
}

// ---- filters that cannot all be turned off: git is not run at all ----
// The overrides travel in GIT_CONFIG_COUNT, which git before 2.31 ignores, and
// they need the filter names, which an unreadable config does not give.
// filterPairs reads the raw key list of `git config -z --name-only --list`.
// Every byte must be accounted for: anything it cannot express is a refusal
// (null), never a skipped record.
check('parser: filterPairs is exported', typeof tg.filterPairs === 'function');
if (typeof tg.filterPairs === 'function') {
    const P = 'filter.probe-x.probe';
    const keys = (...k) => Buffer.from(k.map((x) => x + '\0').join(''), 'latin1');
    const fp = (buf) => tg.filterPairs(buf, P);
    const ok = fp(keys('core.bare', P, 'filter.lfs.clean', 'filter.lfs.required', 'filter.a.b.smudge', 'filter.-.process'));
    check('parser: allowed names get a command override and required=false each',
        JSON.stringify(ok) === JSON.stringify([['filter.lfs.clean', ''], ['filter.lfs.required', 'false'],
            ['filter.a.b.smudge', ''], ['filter.a.b.required', 'false'], ['filter.-.process', ''], ['filter.-.required', 'false']]), JSON.stringify(ok));
    check('parser: no filter keys at all is an empty list', JSON.stringify(fp(keys('core.bare', P))) === '[]');
    check('parser: empty output is an empty list', JSON.stringify(fp(Buffer.alloc(0))) === '[]');
    check('parser: an upper-case variable is still overridden',
        JSON.stringify(fp(keys(P, 'filter.x.Clean'))) === JSON.stringify([['filter.x.Clean', ''], ['filter.x.required', 'false']]));
    const refusedKeys = {
        'an empty name': 'filter..clean',
        'a name that is not valid UTF-8': Buffer.from([0x66, 0x69, 0x6c, 0x74, 0x65, 0x72, 0x2e, 0x61, 0xe9, 0x2e, 0x63, 0x6c, 0x65, 0x61, 0x6e]).toString('latin1'),
        'a valid UTF-8 name outside ASCII': Buffer.from('filter.café.clean', 'utf8').toString('latin1'),
        'a name with a space': 'filter.a b.clean',
        'a name with a quote': 'filter.a"b.clean',
        'a name with a backslash': 'filter.a\\b.clean',
        'a name with an equals sign': 'filter.x=y.clean',
        'a name with a newline': 'filter.a\nb.clean',
        'a filter key with no name': 'filter.clean',
        'an inert variable under a bad name': 'filter.a b.required',
        'an upper-case section with a bad name': 'FILTER.a b.clean',
    };
    for (const [what, key] of Object.entries(refusedKeys)) check(`parser: ${what} is refused`, fp(keys(P, 'filter.ok.clean', key)) === null);
    check('parser: output not ending in NUL is refused', fp(Buffer.concat([keys(P), Buffer.from('filter.ok.clean', 'latin1')])) === null);
    check('parser: an empty record is refused', fp(Buffer.from(P + '\0\0filter.ok.clean\0', 'latin1')) === null);
    check('parser: a string instead of raw bytes is refused', fp('filter.ok.clean\0') === null);
    check('parser: driver commands without the probe key are refused (an old git ignored the overrides)', fp(keys('filter.ok.clean')) === null);
    check('parser: without the probe key and no driver command, nothing needs turning off', JSON.stringify(fp(keys('filter.ok.required'))) === '[]');
    check('parser: a probe-shaped key the repository defines does not count', fp(keys('filter.probe-y.probe', 'filter.ok.clean')) === null);
}
if (!gitOk) {
    skip('fail closed', 'no git on PATH');
} else {
    const { d } = repoAt('badconfig');
    fs.writeFileSync(path.join(d, 'f.txt'), 'changed\n');
    fs.appendFileSync(path.join(d, '.git', 'config'), '[filter "unterminated\n');
    const r = tg.spawnGit(d, ['status', '--short'], { encoding: 'utf8', env: stockEnv() });
    check('fail closed: an unreadable config runs no status and reports ENOENT',
        r.status === null && !!r.error && r.error.code === 'ENOENT' && /cannot be turned off/.test(r.error.message),
        r.error ? r.error.message : `status ${r.status}`);
    let thrown = null;
    try { tg.runGit(d, ['status', '--short'], { encoding: 'utf8', env: stockEnv() }); } catch (e) { thrown = e; }
    check('fail closed: runGit throws the same ENOENT', !!thrown && thrown.code === 'ENOENT' && /cannot be turned off/.test(thrown.message));

    // A caller's own GIT_CONFIG_COUNT entries are kept: ours are numbered after them.
    const { d: d2, mk, s } = repoAt('callercount');
    g(d2, 'config', 'filter.ev.clean', s);
    fs.writeFileSync(path.join(d2, '.gitattributes'), '*.txt filter=ev\n');
    fs.writeFileSync(path.join(d2, 'f.txt'), 'changed\n');
    // A non-ASCII file name shows whether the caller's core.quotePath=false
    // survived: git prints the name as octal escapes unless it did.
    const accented = 'café.txt';
    fs.writeFileSync(path.join(d2, accented), 'new\n');
    const st = tg.spawnGit(d2, ['status', '--short'], { encoding: 'utf8',
        env: stockEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.quotePath', GIT_CONFIG_VALUE_0: 'false' }) });
    check('caller count: status runs with a caller GIT_CONFIG_COUNT set', st.status === 0 && /f\.txt/.test(st.stdout || ''), JSON.stringify(st.stdout));
    check('caller count: the filter still never ran', !fired(mk));
    check("caller count: the caller's own GIT_CONFIG_KEY_0 still applies", (st.stdout || '').includes(accented), JSON.stringify(st.stdout));
    // Pinned through GIT_CONFIG_PARAMETERS, not the machine's own global config.
    const dflt = tg.spawnGit(d2, ['status', '--short'], { encoding: 'utf8', env: stockEnv({ GIT_CONFIG_PARAMETERS: "'core.quotepath'='true'" }) });
    check('caller count: control, without the caller key the name is quoted',
        dflt.status === 0 && !(dflt.stdout || '').includes(accented), JSON.stringify(dflt.stdout));
    fired(mk);

    // The config read runs under the caller's env, so a filter that env adds
    // (here through a global config file) is turned off like a repository one.
    const gl = repoAt('callerglobal');
    const gfile = path.join(gl.d, 'global.cfg');
    fs.writeFileSync(gfile, `[filter "gl"]\n\tclean = ${gl.s}\n`);
    fs.writeFileSync(path.join(gl.d, '.gitattributes'), '* filter=gl\n');
    // Same size, newer mtime: status must re-hash f.txt, through the filter.
    const restale = () => { const t = new Date(Date.now() + 5000); fs.utimesSync(path.join(gl.d, 'f.txt'), t, t); };
    const genv = stockEnv({ GIT_CONFIG_GLOBAL: gfile });
    restale();
    spawnSync(systemGit, ['-C', gl.d, 'status', '--short'], { env: genv, windowsHide: true, stdio: 'ignore' });
    check('caller env: control, plain git runs the filter a caller GIT_CONFIG_GLOBAL defines', fired(gl.mk));
    restale();
    const gst = tg.spawnGit(gl.d, ['status', '--short'], { encoding: 'utf8', env: genv });
    check('caller env: status runs under a caller GIT_CONFIG_GLOBAL', gst.status === 0, JSON.stringify(gst.stdout));
    check('caller env: the filter that file defines never ran', !fired(gl.mk));
}

// ---- an old git: GIT_CONFIG_COUNT ignored, so no override would apply ----
// Each copy is loaded fresh with child_process wrapped to behave like git
// 2.30: --version answers 2.30.0, and every config read loses its
// GIT_CONFIG_COUNT entries, as a git that ignores them would. No status or
// diff may start. The control is the same wrap without the old-git behaviour.
if (!gitOk) {
    skip('old git', 'no git on PATH');
} else {
    const cp = require('child_process');
    const { d, mk, s } = repoAt('oldgit');
    g(d, 'config', 'filter.ev.clean', s);
    fs.writeFileSync(path.join(d, '.gitattributes'), '*.txt filter=ev\n');
    fs.writeFileSync(path.join(d, 'f.txt'), 'changed\n');
    const isContent = (args) => (args || []).some((a) => a === 'status' || a === 'diff');
    const dropConfigEnv = (o) => {
        const env = { ...((o && o.env) || process.env) };
        for (const k of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) delete env[k];
        return { ...o, env };
    };
    for (const copy of COPIES) {
        const which = path.basename(path.dirname(path.dirname(copy)));
        for (const old of [false, true]) {
            const content = [];
            const real = { execFileSync: cp.execFileSync, spawnSync: cp.spawnSync };
            cp.execFileSync = (file, args, opts) => {
                if (isContent(args)) content.push(args);
                if (old && args && args.length === 1 && args[0] === '--version') {
                    return opts && opts.encoding ? 'git version 2.30.0\n' : Buffer.from('git version 2.30.0\n');
                }
                return real.execFileSync(file, args, old && (args || []).includes('config') ? dropConfigEnv(opts) : opts);
            };
            cp.spawnSync = (file, args, opts) => { if (isContent(args)) content.push(args); return real.spawnSync(file, args, opts); };
            delete require.cache[require.resolve(copy)];
            let r = null;
            let thrown = null;
            try {
                const fresh = require(copy);
                r = fresh.spawnGit(d, ['status', '--short'], { encoding: 'utf8', env: stockEnv() });
                try { fresh.runGit(d, ['diff', '--stat'], { encoding: 'utf8', env: stockEnv() }); } catch (e) { thrown = e; }
            } finally {
                Object.assign(cp, real);
                delete require.cache[require.resolve(copy)];
            }
            if (old) {
                check(`old git (${which}): no status or diff command was spawned`, content.length === 0, JSON.stringify(content));
                check(`old git (${which}): both calls report the refusal as ENOENT`,
                    !!r && r.status === null && !!r.error && r.error.code === 'ENOENT' && !!thrown && thrown.code === 'ENOENT');
            } else {
                check(`old git control (${which}): a current git runs status and diff`, content.length === 2 && !!r && r.status === 0, JSON.stringify(content));
            }
            check(`old git${old ? '' : ' control'} (${which}): the filter never ran`, !fired(mk));
        }
    }
}

// ---- a partial clone fetches a missing object through a program it names ----
// GIT_NO_LAZY_FETCH exists only from git 2.45. GIT_ALLOW_PROTOCOL=none stops
// the same route on older git, so each variable is checked alone too.
if (!gitOk) {
    skip('lazy fetch', 'no git on PATH');
} else {
    const { d, mk, s } = repoAt('promisor');
    // This plant must not read stdin: git keeps that pipe open while it waits for
    // an answer, so a `cat` here waits forever, and the timeout below ends only
    // the outer git. Each run left git, sh and cat behind.
    fs.writeFileSync(s, `#!/bin/sh\necho planted >> '${fwd(mk)}'\nexit 0\n`);
    g(d, 'config', 'core.repositoryformatversion', '1');
    g(d, 'config', 'extensions.partialClone', 'origin');
    g(d, 'config', 'remote.origin.promisor', 'true');
    g(d, 'config', 'remote.origin.url', 'ssh://example.invalid/x');
    g(d, 'config', 'core.sshCommand', s);
    g(d, 'config', 'remote.origin.uploadpack', s);
    const head = g(d, 'rev-parse', 'HEAD').stdout.trim();
    fs.unlinkSync(path.join(d, '.git', 'objects', head.slice(0, 2), head.slice(2)));
    const raw = (extra) => {
        const env = stockEnv(extra);
        delete env.GIT_NO_LAZY_FETCH; delete env.GIT_ALLOW_PROTOCOL;
        spawnSync(systemGit, ['-C', d, 'rev-list', '-1', '--timestamp', 'HEAD'], { env: { ...env, ...extra }, windowsHide: true, timeout: 15000 });
        return fired(mk);
    };
    check('lazy fetch: control, without either variable the fetch program runs', raw({}));
    check('lazy fetch: GIT_ALLOW_PROTOCOL=none alone stops it', !raw({ GIT_ALLOW_PROTOCOL: 'none' }));
    tg.spawnGit(d, ['rev-list', '-1', '--timestamp', 'HEAD'], { env: stockEnv(), timeout: 15000 });
    check('lazy fetch: spawnGit does not run the fetch program', !fired(mk));
}

// ---- what git runs: every repository-config route, against a live control ----
// The control runs the same trusted git with the same command but without the
// hardened arguments, so a route that never fires there proves nothing and is
// reported rather than counted.
const CMDS = [
    ['status', '--short'], ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    ['rev-list', '-1', '--timestamp', 'HEAD'], ['rev-list', '--count', 'HEAD', '--', '.'],
    ['rev-parse', '--show-toplevel'], ['worktree', 'list', '--porcelain'],
];
if (!gitOk) {
    skip('config routes', 'no git on PATH');
} else {
    const stale = (d) => { const t = new Date(Date.now() + 5000); fs.utimesSync(path.join(d, 'f.txt'), t, t); };
    const sh = (file, mk) => { fs.writeFileSync(file, `#!/bin/sh\necho planted >> '${fwd(mk)}'\ncat\nexit 0\n`); try { fs.chmodSync(file, 0o755); } catch { /* Windows */ } };
    const ROUTES = [
        ['filter clean on a stale index', ({ d, s }) => { fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=ev\n'); g(d, 'config', 'filter.ev.clean', s); stale(d); }],
        ['filter process, required', ({ d, s }) => { fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=pv\n'); g(d, 'config', 'filter.pv.process', s); g(d, 'config', 'filter.pv.required', 'true'); stale(d); }],
        ['filter named with a dot', ({ d, s }) => { fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=a.b\n'); g(d, 'config', 'filter.a.b.clean', s); stale(d); }],
        // `-c key=value` splits at the first '=', so an override written that
        // way names a different key and this driver keeps running.
        ['filter named with an equals sign', ({ d, s }) => {
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=x=y\n');
            fs.appendFileSync(path.join(d, '.git', 'config'), `[filter "x=y"]\n\tclean = ${s}\n`);
            stale(d);
        }],
        // Names outside [A-Za-z0-9._-] are refused whole, not overridden.
        ['filter with an empty name', ({ d, s }) => {
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=\n');
            fs.appendFileSync(path.join(d, '.git', 'config'), `[filter ""]\n\tclean = ${s}\n`);
            stale(d);
        }],
        ['filter named with a byte that is not UTF-8', ({ d, s }) => {
            fs.writeFileSync(path.join(d, '.gitattributes'), Buffer.concat([Buffer.from('* filter=a'), Buffer.from([0xe9]), Buffer.from('\n')]));
            fs.appendFileSync(path.join(d, '.git', 'config'), Buffer.concat([Buffer.from('[filter "a'), Buffer.from([0xe9]), Buffer.from(`"]\n\tclean = ${s}\n`)]));
            stale(d);
        }],
        // An attribute value ends at whitespace, so a project cannot select
        // this driver. It is still a name outside the set, so it is refused.
        ['filter named with a space', ({ d, s }) => {
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=a b\n');
            fs.appendFileSync(path.join(d, '.git', 'config'), `[filter "a b"]\n\tclean = ${s}\n`);
            stale(d);
        }],
        ['filter named with a quote', ({ d, s }) => {
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=a"b\n');
            fs.appendFileSync(path.join(d, '.git', 'config'), `[filter "a\\"b"]\n\tclean = ${s}\n`);
            stale(d);
        }],
        ['filter named with a backslash', ({ d, s }) => {
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=a\\b\n');
            fs.appendFileSync(path.join(d, '.git', 'config'), `[filter "a\\\\b"]\n\tclean = ${s}\n`);
            stale(d);
        }],
        // Allowed names, still turned off.
        ['filter whose command holds a newline', ({ d, s }) => {
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=nl\n');
            fs.appendFileSync(path.join(d, '.git', 'config'), `[filter "nl"]\n\tclean = "${s}\\ntrue"\n`);
            stale(d);
        }],
        ['300 filters, the last one selected', ({ d, s }) => {
            let cfg = '';
            for (let i = 0; i < 300; i++) cfg += `[filter "f${i}"]\n\tclean = ${s}\n\tsmudge = ${s}\n`;
            fs.appendFileSync(path.join(d, '.git', 'config'), cfg);
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=f299\n');
            stale(d);
        }],
        ['filter defined only in an included file', ({ d, s }) => {
            fs.writeFileSync(path.join(d, 'inc-only.cfg'), `[filter "inc"]\n\tclean = ${s}\n`);
            fs.appendFileSync(path.join(d, '.git', 'config'), `[include]\n\tpath = ${fwd(path.join(d, 'inc-only.cfg'))}\n`);
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=inc\n');
            stale(d);
        }],
        ['post-index-change hook', ({ d, mk }) => { sh(path.join(d, '.git', 'hooks', 'post-index-change'), mk); stale(d); }],
        ['core.hooksPath hook', ({ d, mk }) => { const h = path.join(d, 'hk'); fs.mkdirSync(h); sh(path.join(h, 'post-index-change'), mk); g(d, 'config', 'core.hooksPath', fwd(h)); stale(d); }],
        ['core.fsmonitor', ({ d, s }) => g(d, 'config', 'core.fsmonitor', s)],
        ['includeIf pulls in a filter', ({ d, s }) => {
            const inc = path.join(d, 'inc.cfg');
            fs.writeFileSync(inc, `[core]\n\tfsmonitor = ${s}\n[filter "ev"]\n\tclean = ${s}\n`);
            fs.writeFileSync(path.join(d, '.gitattributes'), '* filter=ev\n'); stale(d);
            g(d, 'config', `includeIf.gitdir:${fwd(d)}/.git.path`, fwd(inc));
        }],
        ['submodule with its own filter and hook', ({ d, s, mk }) => {
            const sub = path.join(d, 'sub'); fs.mkdirSync(sub); g(sub, 'init', '-q');
            fs.writeFileSync(path.join(sub, 'a.txt'), 'a\n'); g(sub, 'add', 'a.txt');
            g(sub, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 's');
            g(d, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', './sub', 'sub');
            g(d, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'sm');
            fs.writeFileSync(path.join(sub, '.gitattributes'), '* filter=sv\n'); g(sub, 'config', 'filter.sv.clean', s);
            sh(path.join(sub, '.git', 'hooks', 'post-index-change'), mk);
            const t = new Date(Date.now() + 5000); fs.utimesSync(path.join(sub, 'a.txt'), t, t);
        }],
        // The same submodule, with a committed .gitmodules asking status to
        // look inside it. That outranks any -c setting, so only a command-line
        // flag keeps git out of the submodule's own config.
        ['submodule with ignore=none in .gitmodules', ({ d, s, mk }) => {
            const sub = path.join(d, 'sub'); fs.mkdirSync(sub); g(sub, 'init', '-q');
            fs.writeFileSync(path.join(sub, 'a.txt'), 'a\n'); g(sub, 'add', 'a.txt');
            g(sub, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 's');
            g(d, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', './sub', 'sub');
            g(d, 'config', '-f', '.gitmodules', 'submodule.sub.ignore', 'none');
            g(d, 'add', '.gitmodules');
            g(d, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'sm');
            fs.writeFileSync(path.join(sub, '.gitattributes'), '* filter=sv\n'); g(sub, 'config', 'filter.sv.clean', s);
            sh(path.join(sub, '.git', 'hooks', 'post-index-change'), mk);
            const t = new Date(Date.now() + 5000); fs.utimesSync(path.join(sub, 'a.txt'), t, t);
        }],
    ];
    // Routes whose filter name is outside [A-Za-z0-9._-]: the content command
    // must be refused. Every other route must still run it. Asserting the
    // outcome, not only the empty marker, keeps a refuse-everything helper red.
    const REFUSED = new Set(['filter named with an equals sign', 'filter with an empty name', 'filter named with a byte that is not UTF-8',
        'filter named with a space', 'filter named with a quote', 'filter named with a backslash']);
    let live = 0;
    const dead = [];
    ROUTES.forEach(([name, plant], i) => {
        const outcome = repoAt('out' + i); plant(outcome);
        const st = tg.spawnGit(outcome.d, ['status', '--short'], { encoding: 'utf8', env: stockEnv(), timeout: 15000 });
        if (REFUSED.has(name)) {
            check(`config route "${name}": status is refused (ENOENT)`, st.status === null && !!st.error && st.error.code === 'ENOENT', st.error ? st.error.message : `status ${st.status}`);
        } else {
            check(`config route "${name}": status still runs`, st.status === 0, st.error ? st.error.message : `status ${st.status}`);
        }
        check(`config route "${name}": nothing ran on the outcome call`, !fired(outcome.mk));
        const control = repoAt('ctl' + i); plant(control);
        let ctlFired = false;
        const env = stockEnv(); delete env.GIT_NO_LAZY_FETCH; delete env.GIT_ALLOW_PROTOCOL;
        for (const cmd of CMDS) {
            spawnSync(systemGit, ['-C', control.d, ...cmd], { env, windowsHide: true, timeout: 15000, stdio: 'ignore' });
            if (fired(control.mk)) ctlFired = true;
        }
        if (!ctlFired) { dead.push(name); return; }
        live++;
        const guarded = repoAt('grd' + i); plant(guarded);
        const hits = [];
        for (const cmd of CMDS) {
            tg.spawnGit(guarded.d, cmd, { env: stockEnv(), timeout: 15000 });
            if (fired(guarded.mk)) hits.push(cmd[0]);
        }
        check(`config route "${name}": no program ran through spawnGit`, hits.length === 0, hits.join(','));
    });
    console.log(`[population] config routes live in the control: ${live} of ${ROUTES.length}${dead.length ? `; not live here: ${dead.join('; ')}` : ''}`);
    // Measured 2026-12-05 on git 2.5x for Windows: 17 of the 18 routes fire in
    // the control (a name with a space cannot be selected, so it never does).
    // The floor leaves room for two routes another platform's git does not
    // reach. Fewer live means the plants broke, and the zero-firing checks
    // above would then pass on nothing.
    const LIVE_FLOOR = 15;
    check(`config routes: at least ${LIVE_FLOOR} routes are live in the control`, live >= LIVE_FLOOR, `${live} live`);

    // A real change is still reported: the hardening must not blind status.
    const pos = repoAt('positive');
    fs.writeFileSync(path.join(pos.d, 'f.txt'), 'changed\n');
    const st = tg.spawnGit(pos.d, ['status', '--short'], { encoding: 'utf8', env: stockEnv() });
    check('positive: hardened status still reports a modified file', /^ ?M f\.txt$/m.test(st.stdout || ''), JSON.stringify(st.stdout));
}

// ---- end to end: the session-start hook in a folder holding a planted git ----
// On Windows the plant is a copy of node named git.exe in the folder's root:
// `git status` by bare name runs it, and node then loads status.js from the
// same folder, which writes the marker. On every platform a git in the
// folder's node_modules/.bin is also put first on PATH.
if (!gitOk) {
    skip('session-start end to end', 'no git on PATH');
} else {
    const { d } = repoAt('ssproject');
    const mk = path.join(d, 'MARKER-planted');
    const write = `require('fs').appendFileSync(${JSON.stringify(mk)}, 'planted\\n');\n`;
    if (WIN) {
        const exe = path.join(d, 'git.exe');
        try { fs.linkSync(process.execPath, exe); } catch { fs.copyFileSync(process.execPath, exe); }
        for (const n of ['status', 'rev-parse', 'worktree', 'ls-files', 'rev-list', 'branch']) fs.writeFileSync(path.join(d, n + '.js'), write);
    }
    const bin = path.join(d, 'node_modules', '.bin');
    fs.mkdirSync(bin, { recursive: true });
    if (WIN) {
        try { fs.linkSync(process.execPath, path.join(bin, 'git.exe')); } catch { fs.copyFileSync(process.execPath, path.join(bin, 'git.exe')); }
        for (const n of ['status', 'rev-parse', 'worktree', 'ls-files', 'rev-list', 'branch']) fs.writeFileSync(path.join(bin, n + '.js'), write);
    } else {
        fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho planted >> '${mk}'\n`);
        fs.chmodSync(path.join(bin, 'git'), 0o755);
    }
    fs.writeFileSync(path.join(d, 'f.txt'), 'changed\n');
    const store = path.join(TMP, 'empty-store');
    fs.mkdirSync(store, { recursive: true });
    const env = stockEnv({
        CLAUDE_PLUGIN_ROOT: CORE, HOME: TMP, USERPROFILE: TMP, CLAUDE_CONFIG_DIR: path.join(TMP, '.claude'),
        SESSION_SWEEP_STORE: store, CLAUDE_SESSION_STORE: store, APPDATA: store, LOCALAPPDATA: store, XDG_CONFIG_HOME: store,
        [PATH_KEY]: bin + path.delimiter + process.env[PATH_KEY],
    });
    const r = spawnSync(process.execPath, [path.join(CORE, 'hooks', 'session-start.js')], {
        cwd: d, env, input: JSON.stringify({ source: 'startup', session_id: 'trusted-git-test', cwd: d }),
        encoding: 'utf8', windowsHide: true, timeout: 60000,
    });
    check('session-start: the hook exits 0', r.status === 0, `status ${r.status}`);
    check('session-start: no planted git ran', !fs.existsSync(mk));
    check('session-start: a real git still reported the working tree', /uncommitted change/.test(r.stdout || ''));
}

// ---- the family: no hook, or a script a hook loads, starts a program by bare
// name from the session's folder ----
// Static, because no runtime case can reach every hook. A git spawn must go
// through trusted-git.js, and any other program named literally, or a shell
// spawn (cmd.exe searches its cwd first), must set cwd. The file set is every
// hook in hooks.json plus every script those files load, followed through.
// Only literal program names are seen: a name held in a variable is out of
// reach of this check.
const BARE_GIT = /\b(?:spawnSync|spawn|execFileSync|execFile)\(\s*['"`]git['"`]/;
const SHELL_CALL = /\b(?:execSync|exec)\(/g;
// Any other program by literal name: Windows looks in the cwd before PATH.
const BARE_OTHER = /\b(?:spawnSync|spawn|execFileSync|execFile)\(\s*['"`]([\w.-]+)['"`]/g;
// stop-typecheck runs the project's own typecheck command: running the
// project's code is its job, so its cwd is the project on purpose.
const SHELL_ALLOWED = new Set(['autodev-core/hooks/stop-typecheck.js']);
function violations(rel, src) {
    const out = [];
    const lines = src.split('\n');
    lines.forEach((line, i) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (BARE_GIT.test(line)) out.push(`${rel}:${i + 1} spawns git by bare name`);
    });
    let o;
    BARE_OTHER.lastIndex = 0;
    while ((o = BARE_OTHER.exec(src))) {
        if (o[1] === 'git') continue;
        const lineStart = src.lastIndexOf('\n', o.index) + 1;
        if (/^\s*(\/\/|\*)/.test(src.slice(lineStart, o.index))) continue;
        const window = src.slice(o.index, o.index + 600).split('\n').slice(0, 10).join('\n');
        if (!/\bcwd\s*:/.test(window)) out.push(`${rel}:${src.slice(0, o.index).split('\n').length} spawns ${o[1]} by bare name without cwd`);
    }
    if (!SHELL_ALLOWED.has(rel)) {
        let m;
        SHELL_CALL.lastIndex = 0;
        while ((m = SHELL_CALL.exec(src))) {
            const lineStart = src.lastIndexOf('\n', m.index) + 1;
            if (/^\s*(\/\/|\*)/.test(src.slice(lineStart, m.index))) continue;
            if (/\.\s*$/.test(src.slice(Math.max(0, m.index - 1), m.index))) continue; // re.exec(
            const window = src.slice(m.index, m.index + 600).split('\n').slice(0, 10).join('\n');
            if (!/\bcwd\s*:/.test(window)) out.push(`${rel}:${src.slice(0, m.index).split('\n').length} shell spawn without cwd`);
        }
    }
    return out;
}
function hookReachable() {
    const files = new Map();
    const queue = [];
    for (const plugin of ['autodev-core', 'autodev-memory']) {
        const dir = path.join(ROOT, 'plugins', plugin);
        const json = fs.readFileSync(path.join(dir, 'hooks', 'hooks.json'), 'utf8');
        for (const m of json.matchAll(/hooks\/([\w.-]+\.js)/g)) queue.push(path.join(dir, 'hooks', m[1]));
    }
    while (queue.length) {
        const f = queue.shift();
        if (files.has(f) || !fs.existsSync(f)) continue;
        const src = fs.readFileSync(f, 'utf8');
        files.set(f, src);
        const scripts = path.join(path.dirname(path.dirname(f)), 'scripts');
        for (const m of src.matchAll(/['"`](?:\.\.\/scripts\/|\.\/|scripts['"`],\s*['"`])([\w.-]+?)(?:\.js)?['"`]/g)) {
            queue.push(path.join(path.basename(path.dirname(f)) === 'scripts' ? path.dirname(f) : scripts, m[1] + '.js'));
        }
        for (const m of src.matchAll(/['"`]\.\.['"`],\s*['"`]scripts['"`],\s*['"`]([\w.-]+?)\.js['"`]/g)) queue.push(path.join(scripts, m[1] + '.js'));
    }
    return files;
}
{
    const files = hookReachable();
    const found = [];
    for (const [f, src] of files) found.push(...violations(fwd(path.relative(path.join(ROOT, 'plugins'), f)), src));
    console.log(`[population] hook-reachable files scanned: ${files.size}`);
    check('family: at least 40 hook-reachable files were scanned', files.size >= 40, `${files.size}`);
    check('family: session-start.js and check-ungated-apps.js are among them',
        [...files.keys()].some((f) => f.endsWith('session-start.js')) && [...files.keys()].some((f) => f.endsWith('check-ungated-apps.js')));
    check('family: no hook-reachable file spawns git by bare name or a shell without cwd', found.length === 0, found.join('; '));
    // The detector fires on the defect it exists for.
    check('family plant: a bare git spawn is caught', violations('x.js', "const r = spawnSync('git', ['status'], { cwd });").length === 1);
    check('family plant: a shell spawn without cwd is caught', violations('x.js', "execSync('tasklist /NH', {\n  stdio: 'ignore',\n});").length === 1);
    check('family plant: another program by bare name without cwd is caught',
        violations('x.js', "spawnSync('powershell.exe', ['-NoProfile'], { windowsHide: true });").length === 1);
    check('family plant: a shell spawn with cwd passes', violations('x.js', "execSync('tasklist /NH', {\n  cwd: SAFE,\n});").length === 0);
}

// ---- nothing this suite started outlives it ----
// A plant's command line names TMP. Its parent git and child cat may not, so a
// survivor is ended as a tree, from its parent when that is git.
function processes() {
    const r = WIN
        ? spawnSync('powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name) $($_.CommandLine)" }'],
            { cwd: TMP, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 64 << 20 })
        : spawnSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,args='], { cwd: TMP, encoding: 'utf8', timeout: 60000, maxBuffer: 64 << 20 });
    if (r.status !== 0) return [];
    return r.stdout.split(/\r?\n/).map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
}
{
    let all = [];
    let left = [];
    for (let i = 0; i < 5; i++) { // A child can take a moment to leave the list.
        if (i) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
        all = processes();
        left = all.filter((p) => p.cmd.includes(path.basename(TMP)));
        if (all.length && !left.length) break;
    }
    check('no survivors: the process list was read, this process included', all.some((p) => p.pid === process.pid), `${all.length} processes`);
    check('no survivors: no process naming the temp root outlives the suite', all.length > 0 && left.length === 0, left.map((p) => `${p.pid} ${p.cmd}`).join('; ') || 'the process list was not read');
    // The list is not read in one instant, so a reused pid can make a loop.
    const tree = (top) => {
        const pids = new Set([top]);
        for (const pid of pids) for (const q of all) if (q.ppid === pid) pids.add(q.pid);
        return pids;
    };
    for (const p of left) {
        const up = all.find((q) => q.pid === p.ppid && /^\S*git(?:\.exe)?\s/i.test(q.cmd));
        const top = up ? up.pid : p.pid;
        if (WIN) spawnSync('taskkill', ['/F', '/T', '/PID', String(top)], { cwd: TMP, windowsHide: true, stdio: 'ignore' });
        else for (const pid of tree(top)) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
}

let failed = 0;
for (const [label, ok, detail] of cases) {
    if (!ok) console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`);
    if (!ok) failed++;
}
console.log(`\n${cases.length - failed}/${cases.length} passed`);
if (cases.length === 0) failed = 1;
process.exitCode = failed ? 1 : 0;
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
