#!/usr/bin/env node
'use strict';
/**
 * worktree-home.js - give every repo's `.claude/worktrees/` a home on a roomier
 * volume: `<repo>/.claude/worktrees` becomes a junction (a directory symlink on
 * POSIX) to `<home>/<repo>-<hash>`. Worktrees, their build output and the gate
 * artifacts written inside them (`<worktree>/.claude/reports`) then land on that
 * volume, while every path a brief, the desktop app or worktree-placement.js
 * uses stays `<repo>/.claude/worktrees/<name>`.
 *
 * WHY. `[measured 2026-12-21]` C: reached 97% (35 GB free) and blocked every
 * local gate: capacity.js admits a gate only while the volume holding its
 * worktree keeps its reserve. Worktrees were the bulk of what grew. C: cannot
 * grow live (a Recovery partition sits between C: and D:), and another disk had
 * 680 GB free. `fs.statfsSync` through a junction reports the TARGET volume
 * (measured: 681.9 GiB through a junction to E: against 51.7 GiB beside it), so
 * capacity admission follows the worktree to its new volume with no change.
 *
 * SAFETY. It links only a `.claude/worktrees` that is absent or an empty
 * directory. One that holds anything is reported and left alone: moving a
 * worktree with a session in it breaks that session, and the reaper empties
 * these directories over time, so a later run links them. The only thing it
 * ever removes is an empty directory, which it replaces with the junction. It
 * is idempotent: a repo already linked to its home is reported and unchanged.
 * Removing the junction (rmdir, never a recursive delete) undoes it; worktrees
 * made meanwhile stay in the home and git lists them as prunable until the link
 * is back.
 *
 * Usage:
 *   node worktree-home.js status [--home <dir>] [--repo <dir>]... [--code-root <dir>] [--json]
 *   node worktree-home.js link   --home <dir>   [--repo <dir>]... [--code-root <dir>] [--json] [--dry-run]
 * --home defaults to AUTODEV_WORKTREE_HOME. Repos are every --repo, else every
 * git repo one level under the code root (claude-paths codeDir(), which
 * AUTODEV_CODE_DIR overrides). Every run prints how many repos it scanned.
 * Exit 0 done, 1 link left a repo unlinked because its directory holds
 * something, 2 usage error or no repo scanned.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function real(p) {
    try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

/** The main worktree of the repo holding `dir`, or null when it is not in a git repo. */
function mainRoot(dir) {
    const r = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (r.status !== 0) return null;
    const common = r.stdout.trim();
    return path.basename(common) === '.git' ? real(path.dirname(common)) : null;
}

/** `<home>/<repo name>-<6 hex of its real path>`: readable, and two repos with one name never share a home. */
function homeFor(repo, home) {
    const hash = crypto.createHash('sha1').update(real(repo).toLowerCase()).digest('hex').slice(0, 6);
    return path.join(path.resolve(home), `${path.basename(repo)}-${hash}`);
}

/**
 * What `<repo>/.claude/worktrees` is now: `absent`, `empty`, `occupied` (with
 * its entry count), `linked` (with its target), `broken` (a link whose target
 * is gone) or `other` (a file).
 */
function inspect(repo) {
    const wt = path.join(repo, '.claude', 'worktrees');
    let st;
    try { st = fs.lstatSync(wt); } catch { return { state: 'absent', path: wt }; }
    if (st.isSymbolicLink()) {
        let target = null;
        try { target = fs.realpathSync.native(wt); } catch { return { state: 'broken', path: wt, target: fs.readlinkSync(wt) }; }
        return { state: 'linked', path: wt, target };
    }
    if (!st.isDirectory()) return { state: 'other', path: wt };
    const n = fs.readdirSync(wt).length;
    return n ? { state: 'occupied', path: wt, entries: n } : { state: 'empty', path: wt };
}

/**
 * Links one repo when its state allows it. Returns the inspection plus
 * `action`: linked, already, left (occupied, other, broken or linked
 * elsewhere), or would-link under dryRun.
 */
function linkRepo(repo, home, { dryRun = false } = {}) {
    const now = inspect(repo);
    const target = homeFor(repo, home);
    if (now.state === 'linked') {
        if (path.relative(now.target, real(target)) === '') return { ...now, home: target, action: 'already' };
        return { ...now, home: target, action: 'left', why: 'linked elsewhere' };
    }
    if (now.state !== 'absent' && now.state !== 'empty') {
        return { ...now, home: target, action: 'left', why: now.state === 'occupied' ? `holds ${now.entries} entr${now.entries === 1 ? 'y' : 'ies'}` : now.state };
    }
    if (dryRun) return { ...now, home: target, action: 'would-link' };
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(path.dirname(now.path), { recursive: true });
    if (now.state === 'empty') fs.rmdirSync(now.path);
    fs.symlinkSync(target, now.path, 'junction');
    const after = inspect(repo);
    if (after.state !== 'linked' || path.relative(after.target, real(target)) !== '') {
        throw new Error(`${now.path} did not become a link to ${target} (now ${after.state})`);
    }
    return { ...after, home: target, action: 'linked' };
}

/** Git repos one level under the code root, by their main worktree. */
function reposUnder(codeRoot) {
    const out = [];
    for (const d of fs.readdirSync(codeRoot, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue;
        const p = path.join(codeRoot, d.name);
        let gst = null;
        try { gst = fs.statSync(path.join(p, '.git')); } catch { /* not a repo */ }
        if (gst && gst.isDirectory()) out.push(p);
    }
    return out;
}

function parseArgs(argv) {
    const a = { mode: 'status', repos: [], codeRoot: null, home: process.env.AUTODEV_WORKTREE_HOME || null, json: false, dryRun: false };
    const rest = [...argv];
    // A missing value must stop the run: "--home --dry-run" would otherwise link for real, into "--dry-run".
    const value = (i, f) => {
        if (!rest[i] || rest[i].startsWith('--')) throw new Error(`${f} needs a value`);
        return rest[i];
    };
    if (rest[0] && !rest[0].startsWith('--')) a.mode = rest.shift();
    for (let i = 0; i < rest.length; i++) {
        const f = rest[i];
        if (f === '--repo') a.repos.push(value(++i, f));
        else if (f === '--code-root') a.codeRoot = value(++i, f);
        else if (f === '--home') a.home = value(++i, f);
        else if (f === '--json') a.json = true;
        else if (f === '--dry-run') a.dryRun = true;
        else throw new Error(`unknown flag ${f}`);
    }
    // A relative link target is read from the link's own folder, so the home is made absolute here.
    if (a.home) a.home = path.resolve(a.home);
    if (!['status', 'link'].includes(a.mode)) throw new Error(`unknown mode ${a.mode}`);
    return a;
}

const USAGE = `Usage:
  node worktree-home.js status [--home <dir>] [--repo <dir>]... [--code-root <dir>] [--json]
  node worktree-home.js link   --home <dir>   [--repo <dir>]... [--code-root <dir>] [--json] [--dry-run]
Makes <repo>/.claude/worktrees a junction to <home>/<repo>-<hash> when it is absent or empty.
--home defaults to AUTODEV_WORKTREE_HOME. Exit 0 done, 1 a repo left unlinked, 2 usage or nothing scanned.`;

function main(argv) {
    if (argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); return 0; }
    let a;
    try { a = parseArgs(argv); } catch (e) { console.error(`worktree-home: ${e.message}`); return 2; }
    if (a.mode === 'link' && !a.home) { console.error('worktree-home: link needs --home <dir> or AUTODEV_WORKTREE_HOME'); return 2; }
    let candidates = a.repos;
    if (!candidates.length) {
        const root = a.codeRoot || require(path.join(__dirname, 'claude-paths.js')).codeDir();
        if (!root) { console.error('worktree-home: no --repo and no code root'); return 2; }
        try { candidates = reposUnder(root); } catch (e) { console.error(`worktree-home: cannot read the code root ${root} (${e.code || e.message})`); return 2; }
    }
    const seen = new Set();
    const repos = [];
    for (const c of candidates) {
        const m = mainRoot(c);
        if (!m && a.repos.length) { console.error(`worktree-home: --repo ${c} is not in a git repo`); return 2; }
        if (m && !seen.has(m.toLowerCase())) { seen.add(m.toLowerCase()); repos.push(m); }
    }
    if (!repos.length) { console.error(`worktree-home: none of ${candidates.length} candidate(s) is a git repo`); return 2; }

    const rows = repos.map((r) => {
        if (a.mode === 'status') return { repo: r, ...inspect(r), home: a.home ? homeFor(r, a.home) : null };
        try { return { repo: r, ...linkRepo(r, a.home, { dryRun: a.dryRun }) }; } catch (e) { return { repo: r, state: 'error', action: 'left', why: e.message }; }
    });
    const left = rows.filter((x) => x.action === 'left');
    if (a.json) console.log(JSON.stringify({ mode: a.mode, home: a.home, scanned: repos.length, rows }, null, 2));
    else {
        console.log(`worktree-home ${a.mode}${a.dryRun ? ' (dry run)' : ''}: scanned ${repos.length} repo(s)${a.home ? `, home ${a.home}` : ''}`);
        for (const x of rows) {
            const what = x.state === 'linked' ? `linked -> ${x.target}` : x.state === 'occupied' ? `occupied (${x.entries})` : x.state;
            console.log(`  ${(x.action || what).padEnd(10)} ${x.repo}${x.action ? `  [${what}${x.why ? `; ${x.why}` : ''}]` : ''}`);
        }
        if (a.mode === 'link' && left.length) console.log(`${left.length} repo(s) left unlinked; rerun once their worktrees are reaped`);
    }
    return a.mode === 'link' && left.length ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { inspect, linkRepo, homeFor, mainRoot, reposUnder, parseArgs, main };
