// Points the red-blue runner at this repo's TypeScript parser for its suites.
// The runner itself reads only RED_BLUE_TYPESCRIPT or its own resolution, and
// never a target's. A check:suites worktree has no node_modules, so the suites
// look in this checkout and then in the main checkout that owns its .git.
// Returns the path it set, or null, in which case every JS and TS file is held.
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');

function useRepoParser() {
  if (process.env.RED_BLUE_TYPESCRIPT) return process.env.RED_BLUE_TYPESCRIPT;
  const bases = [path.join(__dirname, '..')];
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: __dirname, encoding: 'utf8', windowsHide: true });
  if (r.status === 0 && r.stdout.trim()) bases.push(path.dirname(r.stdout.trim()));
  for (const base of bases) {
    try {
      const where = require.resolve('typescript', { paths: [base] });
      process.env.RED_BLUE_TYPESCRIPT = where;
      return where;
    } catch {
      // not installed under this base
    }
  }
  return null;
}

module.exports = { useRepoParser };
