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
- The environment is sealed: tokens are stripped, and the gh and Doppler config folders point at empty folders.
- A run refuses to start when the quota group's weekly meter is at or below the reserve (default 15%).
- Merging stays with `merge-lock.js`. agy never merges.
- `fleet-overlap.js` cannot see agy jobs. A caller records the clone and branch it hands to agy.
