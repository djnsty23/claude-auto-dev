'use strict';
/**
 * git-head.js - which repository and branch a directory is on, read from the
 * .git files alone. No git subprocess: hooks call this on every Stop and every
 * session start, and a spawn costs more than the whole hook budget allows.
 *
 * Handles a plain checkout (.git is a directory), a linked worktree (.git is a
 * file naming its gitdir, whose `commondir` names the shared .git) and a
 * detached HEAD (branch null). Any failure returns null fields, never throws.
 *
 *   gitHead(cwd) -> { root, repo, repoName, branch }
 *     root      the working tree root that holds .git
 *     repo      the shared .git directory, resolved: one value for every
 *               worktree of one repository, so it is the repository key
 *     repoName  the folder that holds the shared .git, for display
 *     branch    refs/heads/<name> without the prefix, or null when detached
 */
const fs = require('fs');
const path = require('path');

const EMPTY = Object.freeze({ root: null, repo: null, repoName: null, branch: null });

function readText(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function gitHead(cwd) {
    try {
        if (typeof cwd !== 'string' || !cwd) return EMPTY;
        let dir = path.resolve(cwd);
        for (let i = 0; i < 64; i++) {
            const dotGit = path.join(dir, '.git');
            let st = null;
            try { st = fs.statSync(dotGit); } catch { st = null; }
            if (st) {
                let gitDir = dotGit;
                if (st.isFile()) {
                    const m = /^gitdir:\s*(.+)$/m.exec(readText(dotGit) || '');
                    if (!m) return EMPTY;
                    gitDir = path.resolve(dir, m[1].trim());
                }
                const head = (readText(path.join(gitDir, 'HEAD')) || '').trim();
                const branch = head.startsWith('ref: refs/heads/') ? head.slice(16) : null;
                const common = (readText(path.join(gitDir, 'commondir')) || '').trim();
                const repo = common ? path.resolve(gitDir, common) : gitDir;
                const repoName = path.basename(path.basename(repo) === '.git' ? path.dirname(repo) : repo);
                return { root: dir, repo, repoName, branch };
            }
            const up = path.dirname(dir);
            if (up === dir) return EMPTY;
            dir = up;
        }
        return EMPTY;
    } catch {
        return EMPTY;
    }
}

module.exports = { gitHead };
