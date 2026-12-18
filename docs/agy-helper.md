# Antigravity (agy) as a fleet helper

Two scripts in `plugins/autodev-core/scripts/` connect the fleet to the Antigravity CLI (`agy`).

- `agy-sync.js` installs curated skills, a condensed rules file and the fleet tools into agy's own folders, and verifies them.
- `agy-task.js` runs one headless agy job against a brief and writes a receipt.

## Modes

| Mode | Who drives | What it gets |
|---|---|---|
| Standalone | a person inside agy | the installed skills and rules, the fleet tools by path, agy's own permission preset |
| Helper | a Claude session or the Brain | one `agy-task.js run` per job, a sealed environment, a receipt to read |

## Threat model

agy-task is defense in depth around agy's own permission system. It is not an isolation boundary. agy, every command agy runs and the caller's --accept command all run as the caller's user, with that user's files, OS keyring and git credential helpers in reach.

It guards against an agy run that is prompt-injected but still inside agy's permission policy. Such a run must not leak credentials, must not get a forbidden path committed, and must not leave a stale or redirected result, receipt or commit message.

It does not contain an agy that escapes its own sandbox: one that writes a path its policy denies, runs a command its deny rules refuse, or uses a bypass those rules cannot express. Examples are a command built from strings, or a script agy writes and starts through an allowed `npm test` that resets the sealed variables. Untrusted repos run in WSL or a VM.

The deny rules cover the seal bypasses a pattern can name. They refuse any command that names a variable the seal sets (`GIT_CONFIG_COUNT=0 npm test`, `Remove-Item env:GH_TOKEN`), a one-off `git -c` with or without quotes, and `gh` by name, by path or through `(Get-Command gh).Source`. Out of scope, as above: a variable or command name assembled at run time, a script agy writes that changes its own environment and runs through an allowed command, a copy of gh under another name, and git option spellings the patterns do not list, such as a quoted `"-c"` or an alias. The answer to those is WSL or a VM, not more patterns.

## Helper contract

The caller sends a brief and a worktree and gets back a receipt.

**Brief** (Markdown file): the goal, the files in scope, and what done looks like.

**Call:**

```bash
node agy-task.js run --brief <file> --cwd <clone> --out <dir> \
  [--route review|code|mechanical] [--accept "<cmd>"]
```

- `--cwd` is a `git clone --local` on a `claude/agy-*` branch. A `git worktree` is refused: its git directory sits outside the folder and agy's sandbox cannot read it.
- `--out` is outside `~/.claude` and `~/.gemini`. agy may not write there, so the run is refused with 4.
- `--route` picks the model. Use `review` for adversarial review, `code` for overflow code and judgement, and `mechanical` for small, well-specified edits.
- `--accept` is the acceptance command. agy-task runs it in the clone after agy returns. A non-zero exit fails the run.
- agy-task never pushes and never opens a PR. It commits on the clone's `claude/agy-*` branch and prints the sha. The coordinator reviews that diff and pushes it through `merge-lock.js`. `--pr` is refused with 4 before quota is read or agy starts.

**Receipt** (`<out>/receipt.json`, schema 1):

| Field | Meaning |
|---|---|
| `exit` | 0 done, 1 failed, 2 indeterminate, 3 quota refused, 4 worktree or path refused |
| `agyStatus` | what agy itself reported. SUCCESS is not proof: read `accept` |
| `commit` | the commit agy-task made from what agy left, or why it could not |
| `accept` | `{cmd, exit, log, head}` of the acceptance command |
| `quotaBefore`, `quotaAfter`, `weeklyUsed` | the weekly meter of the model's quota group, in percentage points |
| `refused`, `tools` | tool calls the policy denied, and every tool call |
| `headAfter` | the branch head when the run ended |

## Why agy-task commits, not agy

The agy terminal sandbox denies writes under `.git`, `index.lock` included. This was measured on agy 1.5.29, Windows: `Set-Content .git/x` and `git add` both returned "Permission denied" on three of three attempts.

So the prompt tells agy to leave its changes in the tree and write `<out>/commit-msg.txt`. agy-task then stages each changed path by name and commits with `-F`. Changes left without a message fail the run. So does a changed path under `.github/`, any name starting `.git` except `.gitkeep` (`.gitmodules`, `.gitattributes`, `.gitignore`, a nested `.git`), or `.agents/mcp_config.json` without `--mcp`: agy-task commits none of it, and the coordinator makes those changes itself.

agy-task records HEAD and the branch before agy starts. Before it commits, HEAD must still be on that branch, the recorded commit must still be in its history, and every commit made since then, one by one, must avoid the same paths. Otherwise the run fails with 1. The same check, and the git config hash, run again after `--accept`, because the acceptance command runs code agy may have edited.

## Safety

- agy may write `--out`, so a link it leaves there could point agy-task at a file agy chose. After the run, agy-task checks `--out` and every file it reads or writes there (`result.md`, `receipt.json`, `commit-msg.txt`, `prompt.md`, `settings.json`, `events.jsonl`, `accept.log`). A symlink, a junction, a hard link or a swapped folder fails the run with 1 before anything is read, committed or written, and no receipt is written. Each file agy-task writes there is removed first and then created exclusively, so it never writes through a link.
- Every run gets a policy file. It denies push, merges and rebases onto main, history rewrites, all `gh`, deploy CLIs, the Supabase CLI, migrations, Doppler, network fetchers, shell wrappers and secret files.
- Reads are deny by default as far as agy can express it. The policy allows reads of the worktree, `--out` and the ported skills, and no `read_file(*)` or `read_url(*)`. It denies credential paths under home (`.claude/.credentials.json`, `.claude.json`, `.config`, `.aws`, `.npmrc`, `.git-credentials`, `.doppler`, `.ssh`, the gemini OAuth files and others), every `read_url`, and each `.env*` file found in the worktree and in the local repo it was cloned from.
- agy cannot express a full allowlist. A `read_file` target is a recursive path prefix with no glob, rules apply as deny, then ask, then allow, and a path no rule names falls to agy's own review in `request-review` mode. So `.env*` files are denied one by one by path at run start, and a secret outside the named paths is guarded only by that review.
- The environment is sealed: tokens and connection strings are stripped, and the gh and Doppler config folders point at empty folders. Those folders and the policy file agy reads sit in a fresh temp folder outside every agy grant, denied to agy and removed when the run ends. `--out` keeps a copy of the policy for the record only. A connection string is caught by name (`DATABASE_URL`, `*_URI`, `POSTGRES*`, `PGPASSWORD`, `REDIS*`, `MONGO*`, `MYSQL*`) or by a URL value with a user:password part under any name.
- agy-task's own git calls (status, add, commit) run with credential variables stripped and `core.hooksPath` set to an empty temp folder. agy writes the tree git reads, so no hook runs, a tracked hooks folder included, and the subprocess suite shows a filter set in the config before the run sees no token. Stripping variables does not hide the OS keyring, which `gh` and git credential helpers read.
- agy-task runs git by absolute path, resolved from PATH out of an empty temp folder before agy starts, and refuses with 4 when it resolves inside the worktree or `--out`. It also sets `NoDefaultCurrentDirectoryInExePath`, so Windows never runs a `git.exe` agy planted in the worktree.
- agy may not write the worktree's `.git` folder, `.gitmodules`, any nested `.git` that exists when the run starts, the git dir of the local repo the worktree was cloned from, or git's global config (`~/.gitconfig`, `~/.config/git`, and `$XDG_CONFIG_HOME/git` and `$GIT_CONFIG_GLOBAL` when set). agy-task also hashes every git config its git may read before agy runs: `config`, `config.worktree` and `info/attributes` in the top git dir, each submodule git dir under `.git/modules`, `.gitmodules`, every nested `.git`, and the global config files named above. A nested `.git` that agy creates changes the hash too. The search for nested `.git` fails closed: past 32 folders deep, past 200,000 entries, or at a folder it cannot read, the run is refused with 4, before agy starts or before the commit. It skips `node_modules`, so agy-task also refuses to commit a nested repository or any gitlink (mode 160000), including one in a commit agy made itself. If any changed, it runs no git status, add or commit and the run fails with 1.
- `--accept` runs code agy may have edited, through a shell, outside agy's sandbox. Only its environment is sealed.
- `--accept` is not a credential boundary. It runs as the caller, so the OS keyring, git's credential helper and the caller's files are in reach of any test agy rewrote. Review the diff before trusting what it reports.
- A run refuses to start when the quota group's weekly meter is at or below the reserve (default 15%).
- Merging stays with `merge-lock.js`. agy never merges.
- `fleet-overlap.js` cannot see agy jobs. A caller records the clone and branch it hands to agy.
