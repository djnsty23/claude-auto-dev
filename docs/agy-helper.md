# Antigravity (agy) as a fleet helper

Two scripts in `plugins/autodev-core/scripts/` connect the fleet to the Antigravity CLI (`agy`).

- `agy-sync.js` installs curated skills, a condensed rules file and the fleet tools into agy's own folders, and verifies them.
- `agy-task.js` runs one headless agy job against a brief and writes a receipt.

## Modes

| Mode | Who drives | What it gets |
|---|---|---|
| Standalone | a person inside agy | the installed skills and rules, the fleet tools by path, agy's own permission preset |
| Helper | a Claude session or the Brain | one `agy-task.js run` per job, a sealed environment, a receipt to read |

## Helper contract

The caller sends a brief and a worktree and gets back a receipt.

**Brief** (Markdown file): the goal, the files in scope, and what done looks like.

**Call:**

```bash
node agy-task.js run --brief <file> --cwd <clone> --out <dir> \
  [--route review|code|mechanical] [--accept "<cmd>"] [--pr]
```

- `--cwd` is a `git clone --local` on a `claude/agy-*` branch. A `git worktree` is refused: its git directory sits outside the folder and agy's sandbox cannot read it.
- `--out` is outside `~/.claude` and `~/.gemini`. agy may not write there, so the run is refused with 4.
- `--route` picks the model. Use `review` for adversarial review, `code` for overflow code and judgement, and `mechanical` for small, well-specified edits.
- `--accept` is the acceptance command. agy-task runs it in the clone after agy returns. A non-zero exit fails the run and blocks `--pr`.
- `--pr` pushes to the real GitHub remote and opens the PR there. A clone's origin is a folder, so agy-task follows it to that folder's own origin and pushes straight to it. When neither is a GitHub repo, the run is refused with 4 before quota is read or agy starts.

**Receipt** (`<out>/receipt.json`, schema 1):

| Field | Meaning |
|---|---|
| `exit` | 0 done, 1 failed, 2 indeterminate, 3 quota refused, 4 worktree or path refused |
| `agyStatus` | what agy itself reported. SUCCESS is not proof: read `accept` |
| `commit` | the commit agy-task made from what agy left, or why it could not |
| `accept` | `{cmd, exit, log, head}` of the acceptance command |
| `quotaBefore`, `quotaAfter`, `weeklyUsed` | the weekly meter of the model's quota group, in percentage points |
| `refused`, `tools` | tool calls the policy denied, and every tool call |
| `headAfter`, `pr` | the branch head, and the PR if `--pr` opened one |

## Why agy-task commits, not agy

The agy terminal sandbox denies writes under `.git`, `index.lock` included. This was measured on agy 1.5.29, Windows: `Set-Content .git/x` and `git add` both returned "Permission denied" on three of three attempts.

So the prompt tells agy to leave its changes in the tree and write `<out>/commit-msg.txt`. agy-task then stages each changed path by name and commits with `-F`. Changes left without a message fail the run.

## Safety

- Every run gets a policy file. It denies push, merges and rebases onto main, history rewrites, all `gh`, deploy CLIs, the Supabase CLI, migrations, Doppler, network fetchers, shell wrappers and secret files.
- Reads are deny by default as far as agy can express it. The policy allows reads of the worktree, `--out` and the ported skills, and no `read_file(*)` or `read_url(*)`. It denies credential paths under home (`.claude/.credentials.json`, `.claude.json`, `.config`, `.aws`, `.npmrc`, `.git-credentials`, `.doppler`, `.ssh`, the gemini OAuth files and others), every `read_url`, and each `.env*` file found in the worktree and in the local repo it was cloned from.
- agy cannot express a full allowlist. A `read_file` target is a recursive path prefix with no glob, rules apply as deny, then ask, then allow, and a path no rule names falls to agy's own review in `request-review` mode. So `.env*` files are denied one by one by path at run start, and a secret outside the named paths is guarded only by that review.
- The environment is sealed: tokens and connection strings are stripped, and the gh and Doppler config folders point at empty folders. Those folders and the policy file agy reads sit in a fresh temp folder outside every agy grant, denied to agy and removed when the run ends. `--out` keeps a copy of the policy for the record only. A connection string is caught by name (`DATABASE_URL`, `*_URI`, `POSTGRES*`, `PGPASSWORD`, `REDIS*`, `MONGO*`, `MYSQL*`) or by a URL value with a user:password part under any name.
- agy-task's own git calls (status, add, commit, push) run with credential variables stripped and `core.hooksPath` set to an empty temp folder. agy writes the tree git reads, so no hook runs, a tracked hooks folder included, and the subprocess suite shows a filter set in the config before the run sees no token. Stripping variables does not hide the OS keyring, which `gh` and git credential helpers read.
- agy-task runs git and `gh` by absolute path, resolved from PATH out of an empty temp folder before agy starts, and refuses with 4 when either resolves inside the worktree or `--out`. It also sets `NoDefaultCurrentDirectoryInExePath`, so Windows never runs a `git.exe` or `gh.exe` agy planted in the worktree. `gh` gets git's stripped environment plus `GH_CONFIG_DIR`, so a gh logged in only through `GH_TOKEN` cannot open the PR.
- agy may not write the worktree's `.git` folder, `.gitmodules`, any nested `.git` that exists when the run starts, the git dir of the local repo the worktree was cloned from, or git's global config (`~/.gitconfig`, `~/.config/git`, and `$XDG_CONFIG_HOME/git` and `$GIT_CONFIG_GLOBAL` when set). agy-task also hashes every git config its git may read before agy runs: `config`, `config.worktree` and `info/attributes` in the top git dir, each submodule git dir under `.git/modules`, `.gitmodules`, every nested `.git`, and the global config files named above. A nested `.git` that agy creates changes the hash too. If any changed, it runs no git status, add, commit or push and the run fails with 1. It checks the same files again before the push, because `--accept` runs in between and agy's write denies do not bind it. It also refuses the push when HEAD moved after its own commit, and pushes that commit's sha, never HEAD. A direct GitHub origin is pinned as a URL before agy runs.
- `--accept` runs code agy may have edited, through a shell, outside agy's sandbox. Only its environment is sealed.
- A run refuses to start when the quota group's weekly meter is at or below the reserve (default 15%).
- Merging stays with `merge-lock.js`. agy never merges.
- `fleet-overlap.js` cannot see agy jobs. A caller records the clone and branch it hands to agy.
