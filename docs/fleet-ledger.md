# Fleet ledger

One append-only event log that every session in the fleet writes to without being asked, folded into a
ranked digest the coordinator (the Brain) reads in a few hundred tokens. It replaces reading the session
list, five session details, the inbox and the outstanding list just to learn who needs a decision.

Code: `plugins/autodev-core/scripts/fleet-ledger.js` (CLI and library),
`plugins/autodev-core/hooks/fleet-ledger-hook.js` (the turn writer) and `plugins/autodev-core/scripts/git-head.js`
(repo and branch without a spawn). Suites: `tooling/test-fleet-ledger.js`, `tooling/test-fleet-ledger-hook.js`.

## What it consolidates

The fleet already kept five partial records: the session register and heartbeat (who is alive), the mission
store and queue (what headless workers do), stop notes in the inbox, the outstanding list and Brain mail.
Each answered one question and none answered "who needs me now". The ledger adds one log and no new
registry:

- Presence stays where it is. `session-register.js` and `fleet-heartbeat.js` already record pid, cwd,
  transcript and stop time. The digest reads them at fold time.
- The ledger records only what those records lack: the turn's recap, its open ask, what blocks it and on
  whom, the next step, evidence, explicit claims, acks and conflicts.
- Brain mail stays the one wake channel. The ledger decides when to use it.

## Q1. Automatic writes

Two hook legs write, both silent and fail-open (zero stdout and stderr, `process.exitCode` only):

| Writer | Event | What it appends |
|---|---|---|
| `fleet-ledger-hook.js` | PostToolUse on `mcp__ccd_turn__wrap_up` | `status`: recap, ask, state `blocked` when the turn asked something, else `idle`, plus repo and branch |
| `panel-recommendation.js` | an ask held while the operator is away | `status` with `held: true`, which ranks 2 |

The wrap-up call is the one point every desktop turn already passes through with a written summary, so the
writer costs no extra tokens and no extra tool call. Headless workers and anyone else write with the CLI:
`fleet-ledger.js status --state working --recap "..." --next "..."`.

A hook appends one line with a single `O_APPEND` write and takes no lock. A lock that can stall has no
place on a turn's critical path, and appends of one line under 4,000 bytes do not interleave. Text fields
are clipped (recap 240, ask and next 200 characters) before the write.

Only a digest that moves a cursor writes `snapshot.json`. It tries the snapshot lock once and never waits.
Under the lock it publishes only a fold that reaches further than the snapshot on disk, so a slow session
cannot put an older one back. If a live session holds the lock, the digest skips this one cache write and
still prints everything, because it folds the log itself. A lock left by a dead session is reclaimed on the
same try. Appends never look at the lock.

## Q2. Schema

`<ledger>/events.jsonl` is the log. Each line is one JSON event with `type`, `at`, `owner` and fields by
type: `status`, `claim`, `release`, `ack`, `conflict`, `wake`. An event's `seq` is its 1-based line number,
so there is no counter to race on.

| File | Role |
|---|---|
| `events.jsonl` | the log, append only |
| `snapshot.json` | a cache of the fold up to a byte offset, rebuilt when missing, malformed or past the end of the log |
| `cursors/<reader>.json` | how far a reader has read: `{ gen, seq, at }` |
| `digest-cost.jsonl` | one line per digest: chars, estimated tokens, lines, dropped |
| `config.json` | `{ fleetDirs, wakeMailbox, wakeTtlMin, wakeCap }` |

The ledger dir is `AUTODEV_LEDGER_DIR`, else `<claude config>/autodev/ledger`. Session states are
`working`, `idle`, `blocked`, `done-unverified` and `done`. `done-unverified` is set from the CLI only.

## Q3. Claims and overlap

The owner of a claim is the desktop session id (`local_<uuid>`) when known, else the CLI session id. A
claim is live while its owner is live in presence, or for two hours after it was made.

- **Implicit branch claim.** Every live session on a non-trunk branch holds `branch:<repo>#<branch>`.
  Two live sessions on one branch in different checkouts are a conflict nobody had to declare. Two
  sessions in one checkout (a side session in its parent's folder or in a subfolder of it) are not. An
  implicit conflict ranks
  3, so it shows in the digest but never wakes the Brain.
- **Explicit claims.** `claim --paths a,b` or `claim --topic x`. Path claims overlap on prefix. `claim`
  exits 3 when a live owner already holds an overlapping key, unless `--force`. A forced claim records
  the conflict under the shorter of the two keys, the same id the scan gives the pair.
- **Conflicts.** Each new overlapping pair is appended once as a `conflict` event. An explicit one ranks
  1. A conflict leaves the digest when it is acked or when fewer than two of its owners still hold the
  key.

## Q4. Digest

`fleet-ledger.js digest --reader brain` prints the items newer than the reader's cursor, ranked:

| Rank | Item |
|---|---|
| 1 | an explicit claim conflict |
| 2 | an ask held for the Brain, or `blocked-on brain` |
| 3 | blocked or asking (on the operator), or a branch-only conflict |
| 4 | done-unverified |
| 5 | stale: live, mid-turn, transcript quiet 30 minutes or more |
| 6 | everything else live |

Each line is at most 200 characters and always keeps its trailing `age #seq`, so an ack can name it.
Ranks 1 and 2 always print. Lower ranks fill the budget (default 1,500 estimated tokens). The cursor moves
only past what was printed: to one before the oldest dropped seq, so the next read picks the rest up.
`--peek` reads without moving the cursor, `--all` ignores it.

## Q5. Wake policy

`brain-clock.js` calls `wakeCheck` on every tick (every five minutes). It mails the Brain only when an
unacked rank 1 or 2 item sits past the Brain's cursor, and it appends the `wake` event only after the mail
write succeeds, so a failed send never suppresses the next try. An unread wake holds further wakes for
`wakeTtlMin` (45 minutes), then re-sends. At most `wakeCap` (12) wakes go out per UTC day. The digest
footer says how many wakes are unread. `BRAIN_CLOCK_LEDGER=off` skips the check, and with no `wakeMailbox`
configured the clock reports `ledger: no wakeMailbox configured` and sends nothing.

Everything below rank 2 waits for the Brain's next scheduled read. A wake costs 64k to 102k tokens warm
and far more cold, so only a decision the Brain alone can make may cause one.

## Q6. Self-tuning

Shipped now: `ack <seq> --acted|--ignored` records whether a surfaced item was worth it, and every digest
appends its own size to `digest-cost.jsonl`. Designed, not built: a `tune` step that after 14 days reads
the ack ratio per rank and the cost log, then proposes a new budget, TTL or rank order for the operator to
accept.

## Q7. Both accounts and workers

`config.json` lists every `fleetDirs` entry presence is read from. A second account either points
`AUTODEV_LEDGER_DIR` and `AUTODEV_FLEET_DIR` at the first account's dirs, or the first account lists both
fleet dirs. Headless workers use the CLI and pass no id: it reads `CLAUDE_CODE_HOST_SESSION_ID`, then
`CLAUDE_CODE_SESSION_ID`, so a session reads its own id from its environment before it refuses to write.

**A held ask stays held.** The hold hook makes the turn end on a recap-only `wrap_up`. That status updates
the recap and keeps the held ask at rank 2. Only a Brain `ack` of the held seq, a CLI status or a new ask
replaces it, so the question never vanishes before the Brain answers it.

**Stale needs a turn boundary.** A session counts as stale only when its last transcript write came more
than two minutes after its last Stop beat, so a turn is running, and is 30 minutes or more old. With no
Stop beat nothing is stale, since an idle session also keeps its transcript quiet. The known gap: a turn
that hangs within two minutes of its Stop beat never reads as stale. It ranks 5 and wakes nobody, so the
cost is a missed hint, not a missed block.

## Activation

1. Release the plugin version that carries the hook legs and the clock call.
2. Write `<claude config>/autodev/ledger/config.json` with `fleetDirs` and `wakeMailbox`.
3. The Brain reads `fleet-ledger.js digest --reader brain` at the start of each wake instead of listing
   sessions.

## Review findings

One adversarial review (plan-reviewer, Opus) read the first draft. Each finding and what the build does:

| Code | Finding | Fix |
|---|---|---|
| F1 | A wake could fire before its mail existed, and could storm | wake event only after the mail write, 45 minute TTL, 12 a day, unread count in the footer |
| F2 | A lock on the hook path can stall a turn | hooks append lockless with `O_APPEND`, the lock is CLI and wake only |
| F3 | A separate seq counter and a snapshot of record can drift from the log | seq is the line number, the snapshot is a rebuildable cache |
| F4 | Rotation changes line numbers | compaction is a follow-up, `gen` is 0 and cursors carry it |
| F5 | An ask held while the operator is away is invisible | the held-ask leg writes it, at rank 2 |
| F6 | Logging presence duplicates the register | presence stays in session-register and the heartbeat |
| F7 | A pid alone cannot name an owner across restarts | owner is the desktop id, else the session id, with pid liveness |
| F8 | Claimed savings were not measured | measured numbers below |
| F9 | A budget cut can hide a decision forever | ranks 1 and 2 never drop, the cursor moves only over what printed |
| F10 | Concurrent writers shared one tmp name | per-pid tmp names |
| F11 | A hook cannot know a result is verified | `done-unverified` is set from the CLI only |

## Measured

Today's method, measured on the live fleet on 2026-12-17 by one reading agent: the session list (20
sessions) at about 17,000 characters plus five session details at about 900 to 1,000 characters each,
about 22,000 characters or 5,500 tokens per read. The inbox (713 files, 453 KB) and the outstanding list
(718 KB) come on top whenever the Brain consults them. The digest size for the same fleet is recorded in
the pull request that ships this, and every later read logs its own size in `digest-cost.jsonl`.
