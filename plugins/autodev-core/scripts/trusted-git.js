// trusted-git.js: run git on a folder whose contents are untrusted.
//
// A hook that asks git about the current project reads a folder somebody else
// wrote: a clone, or a downloaded or extracted copy with its own .git. Both can
// choose a program for git to start, in two ways this module closes.
//
//   * WHICH git runs. Spawning `git` by bare name with the project as cwd runs
//     a git.exe committed to the project root on Windows (the executable search
//     looks in the current directory first, with or without a shell), and a
//     PATH entry inside a project (node_modules/.bin under `npm run`) runs a
//     git shipped in a dependency. So git is resolved to an absolute path from
//     PATH entries that are absolute, outside every folder the caller names,
//     not inside any repository or package (no ancestor holds .git or
//     package.json), and, when the caller passes Claude project slugs, not the
//     folder of any of those projects. It is then run without a shell, from
//     this module's own folder, and pointed at the project with -C.
//   * WHAT git runs. Repository config can name programs. Every call here turns
//     off the routes that a read-only command can reach: the pager, fsmonitor,
//     signature verification, hooks (an index refresh fires
//     post-index-change), the index write itself, every configured filter
//     driver (status re-hashes files through clean filters when the stat data
//     is stale, which it always is in a downloaded copy), and network fetches
//     (a partial clone fetches a missing object through the repository's
//     upload-pack or ssh command; GIT_NO_LAZY_FETCH needs git 2.45,
//     GIT_ALLOW_PROTOCOL=none is honoured by older git too).
//
// This file is kept byte-identical in autodev-core and autodev-memory, each
// plugin shipping its own copy. tooling/test-trusted-git.js holds them equal.

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
// Only real executables: a .cmd or .bat needs a shell to run.
const EXE_SUFFIXES = IS_WIN ? ['.exe', '.com'] : [''];
const WORKSPACE_MARKERS = ['.git', 'package.json'];
// A hooks folder that does not exist, so no repository hook can run.
const NO_HOOKS = path.join(__dirname, '.trusted-git-no-hooks');

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

function isUnder(dir, root) {
    const rel = path.relative(root, dir);
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

// True when `dir` or any folder above it holds a .git or a package.json.
function insideWorkspace(dir) {
    for (let cur = dir; ; cur = path.dirname(cur)) {
        for (const m of WORKSPACE_MARKERS) {
            try { fs.lstatSync(path.join(cur, m)); return true; } catch { /* not here */ }
        }
        if (path.dirname(cur) === cur) return false;
    }
}

// Claude stores a project's memory under its path with every character that
// is not a letter or digit replaced by '-'. Encoding a PATH entry the same way
// tells whether it sits in such a project without decoding the slug, which is
// lossy: `my-tool` and `my/tool` share one slug.
const slugOf = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
const inSlug = (dir, slugs) => {
    const s = slugOf(dir);
    return slugs.some((slug) => slug && (s === slug || s.startsWith(slug + '-')));
};

function pathVar(env) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    return env[key] || '';
}

// Absolute path of a git outside every untrusted place, or null.
function resolveGit({ untrusted = [], slugs = [], env = process.env } = {}) {
    const bad = untrusted.filter(Boolean).map((d) => realOf(d) || path.resolve(d));
    for (const raw of pathVar(env).split(path.delimiter)) {
        const entry = raw.replace(/^"|"$/g, '');
        if (!entry || !path.isAbsolute(entry)) continue;
        const dir = realOf(entry);
        if (!dir || bad.some((b) => isUnder(dir, b)) || inSlug(dir, slugs)) continue;
        for (const suffix of EXE_SUFFIXES) {
            const candidate = path.join(dir, 'git' + suffix);
            let st;
            try { st = fs.statSync(candidate); } catch { continue; }
            if (!st.isFile() || (!IS_WIN && !(st.mode & 0o111))) continue;
            if (insideWorkspace(dir)) break;
            return candidate;
        }
    }
    return null;
}

function gitEnv(base = process.env) {
    return { ...base, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
}

const BASE_ARGS = [
    '--no-pager', '--no-optional-locks',
    '-c', 'core.fsmonitor=false',
    '-c', 'log.showSignature=false',
    '-c', `core.hooksPath=${NO_HOOKS}`,
    // A submodule is a repository with config of its own, which the filter
    // list above never reads: never descend into one. A committed .gitmodules
    // outranks this setting, so the commands in SUBMODULE_FLAG also get
    // --ignore-submodules=all on their own command line, which nothing outranks.
    '-c', 'diff.ignoreSubmodules=all',
    '-c', 'submodule.recurse=false',
    '-c', 'status.submoduleSummary=false',
];

// Config overrides as GIT_CONFIG_COUNT / GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n,
// numbered after any the caller already set. Each key travels whole in its own
// variable, where `-c key=value` is split at the first '=' and so cannot name
// a filter whose name holds one.
function configEnv(base, pairs) {
    if (!pairs.length) return {};
    const start = Number.parseInt(base.GIT_CONFIG_COUNT || '0', 10) || 0;
    const out = { GIT_CONFIG_COUNT: String(start + pairs.length) };
    pairs.forEach(([key, value], i) => {
        out[`GIT_CONFIG_KEY_${start + i}`] = key;
        out[`GIT_CONFIG_VALUE_${start + i}`] = value;
    });
    return out;
}

function spawnOpts(extra, trustRepo, pairs = []) {
    const env = (extra && extra.env) || process.env;
    return {
        cwd: __dirname, shell: false, windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
        ...extra,
        env: trustRepo ? env : { ...gitEnv(env), ...configEnv(env, pairs) },
    };
}

// GIT_CONFIG_COUNT arrived in git 2.31. An older git ignores it, so an
// override sent that way would silently not apply. Asked once per git.
function versionTakesConfigEnv(text) {
    const m = /^git version (\d+)\.(\d+)/.exec(String(text || '').trim());
    return !!m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 31));
}
const configEnvSupport = new Map();
function takesConfigEnv(git) {
    if (!configEnvSupport.has(git)) {
        let ok = false;
        try {
            ok = versionTakesConfigEnv(execFileSync(git, ['--version'], spawnOpts({ encoding: 'utf8', timeout: 5000 }, false)));
        } catch { ok = false; }
        configEnvSupport.set(git, ok);
    }
    return configEnvSupport.get(git);
}

// [key, ''] and [required key, 'false'] for every filter driver the
// repository configures, so no clean, smudge or process command can start.
// Reading config runs nothing. null when the drivers cannot all be turned off:
// the config could not be read, a name cannot be expressed, or git is too old
// to take the overrides. The caller then runs nothing.
function filterOff(git, repoDir) {
    let out = '';
    try {
        out = execFileSync(git, ['-C', repoDir, ...BASE_ARGS, 'config', '-z', '--name-only', '--get-regexp', '^filter\\.'],
            spawnOpts({ encoding: 'utf8', timeout: 5000 }, false));
    } catch (e) {
        // Status 1 is "no filter configured". Anything else is unknown.
        return e && e.status === 1 ? [] : null;
    }
    const pairs = [];
    for (const key of out.split('\0')) {
        const m = /^filter\.([\s\S]+)\.(clean|smudge|process)$/i.exec(key);
        if (!m) continue;
        if (/[\r\n]/.test(m[1])) return null;
        pairs.push([key, ''], [`filter.${m[1]}.required`, 'false']);
    }
    if (pairs.length && !takesConfigEnv(git)) return null;
    return pairs;
}

// Commands that re-hash working-tree files, and so can reach a filter driver.
const CONTENT_COMMANDS = new Set(['status', 'diff', 'diff-files', 'diff-index', 'add', 'stash', 'checkout', 'restore', 'reset']);
// Commands that take --ignore-submodules.
const SUBMODULE_FLAG = new Set(['status', 'diff', 'diff-files', 'diff-index']);
const resolved = new Map();

// No git qualified. The code is ENOENT, what a spawn of a missing program
// reports, so a caller that names the spawn error reads the same either way.
const noGit = () => Object.assign(new Error('no trusted git on PATH'), { code: 'ENOENT' });
// The repository's filters could not all be turned off, so git was not run.
// Same code, so every caller stays as silent as it is with no git at all.
const refused = () => Object.assign(new Error('repository filters cannot be turned off'), { code: 'ENOENT' });

// The trusted git for repoDir, resolved once per process for each set of
// untrusted folders and slugs. null when PATH holds none.
function gitFor(repoDir, { git, untrusted, slugs } = {}) {
    if (git) return git;
    const want = { untrusted: untrusted || [repoDir], slugs: slugs || [] };
    const key = JSON.stringify(want);
    if (!resolved.has(key)) resolved.set(key, resolveGit(want));
    return resolved.get(key);
}

// plain keeps only --no-pager, for a caller that reads a setting the hardened
// list overrides (core.hooksPath). It still uses a trusted git.
//
// trustRepo is for the fleet's own repositories, which a tool fetches from and
// writes to on purpose: plain arguments and no network block, so only WHICH git
// runs is guarded. Never pass it for a folder the session merely opened.
// The argument list and filter overrides for one call, or null when it must not run.
function prepare(git, repoDir, args, plain) {
    if (plain) return { argv: ['-C', repoDir, '--no-pager', ...args], pairs: [] };
    const pairs = CONTENT_COMMANDS.has(args[0]) ? filterOff(git, repoDir) : [];
    if (!pairs) return null;
    const cmd = SUBMODULE_FLAG.has(args[0]) ? [args[0], '--ignore-submodules=all', ...args.slice(1)] : args;
    return { argv: ['-C', repoDir, ...BASE_ARGS, ...cmd], pairs };
}

// Run `git <args>` on repoDir with a trusted git. Throws when there is none or
// git fails, like execFileSync. opts: git (already resolved), untrusted, slugs,
// plain, trustRepo, and any execFileSync option (encoding, timeout, maxBuffer, env).
function runGit(repoDir, args, opts = {}) {
    const { git: given, untrusted, slugs, plain, trustRepo, ...exec } = opts;
    const dir = path.resolve(repoDir);
    const git = gitFor(dir, { git: given, untrusted, slugs });
    if (!git) throw noGit();
    const prep = prepare(git, dir, args, plain || trustRepo);
    if (!prep) throw refused();
    return execFileSync(git, prep.argv, spawnOpts(exec, trustRepo, prep.pairs));
}

// The same call shaped like spawnSync: { status, stdout, stderr, error }, and
// it never throws. With no trusted git, status is null and error says so.
function spawnGit(repoDir, args, opts = {}) {
    const { git: given, untrusted, slugs, plain, trustRepo, ...exec } = opts;
    try {
        const dir = path.resolve(repoDir);
        const git = gitFor(dir, { git: given, untrusted, slugs });
        if (!git) return { status: null, stdout: '', stderr: '', error: noGit() };
        const prep = prepare(git, dir, args, plain || trustRepo);
        if (!prep) return { status: null, stdout: '', stderr: '', error: refused() };
        return spawnSync(git, prep.argv, spawnOpts({ stdio: ['ignore', 'pipe', 'pipe'], ...exec }, trustRepo, prep.pairs));
    } catch (error) {
        return { status: null, stdout: '', stderr: '', error };
    }
}

module.exports = { resolveGit, runGit, spawnGit, gitEnv, insideWorkspace, slugOf, versionTakesConfigEnv, BASE_ARGS };
