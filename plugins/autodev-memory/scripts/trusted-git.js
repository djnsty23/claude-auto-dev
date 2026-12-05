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
    // list above never reads: never descend into one.
    '-c', 'diff.ignoreSubmodules=all',
    '-c', 'submodule.recurse=false',
    '-c', 'status.submoduleSummary=false',
];

function spawnOpts(extra, trustRepo) {
    const env = (extra && extra.env) || process.env;
    return {
        cwd: __dirname, shell: false, windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000,
        ...extra,
        env: trustRepo ? env : gitEnv(env),
    };
}

// `-c filter.<name>.<key>=` for every filter driver the repository configures,
// so no clean, smudge or process command can start. Reading config runs nothing.
function filterOff(git, repoDir) {
    let out = '';
    try {
        out = execFileSync(git, ['-C', repoDir, ...BASE_ARGS, 'config', '--name-only', '--get-regexp', '^filter\\.'],
            spawnOpts({ encoding: 'utf8', timeout: 5000 }, false));
    } catch { return []; /* status 1: no filter configured */ }
    const off = [];
    for (const key of out.split(/\r?\n/)) {
        const m = /^filter\.(.+)\.(clean|smudge|process)$/i.exec(key.trim());
        if (m) off.push('-c', `filter.${m[1]}.${m[2]}=`, '-c', `filter.${m[1]}.required=false`);
    }
    return off;
}

// Commands that re-hash working-tree files, and so can reach a filter driver.
const CONTENT_COMMANDS = new Set(['status', 'diff', 'diff-files', 'diff-index', 'add', 'stash', 'checkout', 'restore', 'reset']);
const resolved = new Map();

// No git qualified. The code is ENOENT, what a spawn of a missing program
// reports, so a caller that names the spawn error reads the same either way.
const noGit = () => Object.assign(new Error('no trusted git on PATH'), { code: 'ENOENT' });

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
function argsFor(git, repoDir, args, plain) {
    if (plain) return ['-C', repoDir, '--no-pager', ...args];
    return ['-C', repoDir, ...BASE_ARGS, ...(CONTENT_COMMANDS.has(args[0]) ? filterOff(git, repoDir) : []), ...args];
}

// Run `git <args>` on repoDir with a trusted git. Throws when there is none or
// git fails, like execFileSync. opts: git (already resolved), untrusted, slugs,
// plain, trustRepo, and any execFileSync option (encoding, timeout, maxBuffer, env).
function runGit(repoDir, args, opts = {}) {
    const { git: given, untrusted, slugs, plain, trustRepo, ...exec } = opts;
    const dir = path.resolve(repoDir);
    const git = gitFor(dir, { git: given, untrusted, slugs });
    if (!git) throw noGit();
    return execFileSync(git, argsFor(git, dir, args, plain || trustRepo), spawnOpts(exec, trustRepo));
}

// The same call shaped like spawnSync: { status, stdout, stderr, error }, and
// it never throws. With no trusted git, status is null and error says so.
function spawnGit(repoDir, args, opts = {}) {
    const { git: given, untrusted, slugs, plain, trustRepo, ...exec } = opts;
    try {
        const dir = path.resolve(repoDir);
        const git = gitFor(dir, { git: given, untrusted, slugs });
        if (!git) return { status: null, stdout: '', stderr: '', error: noGit() };
        return spawnSync(git, argsFor(git, dir, args, plain || trustRepo), spawnOpts({ stdio: ['ignore', 'pipe', 'pipe'], ...exec }, trustRepo));
    } catch (error) {
        return { status: null, stdout: '', stderr: '', error };
    }
}

module.exports = { resolveGit, runGit, spawnGit, gitEnv, insideWorkspace, slugOf, BASE_ARGS };
