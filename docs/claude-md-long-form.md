# CLAUDE.md, long form

This is the full text of `CLAUDE.md` as it stood on 2026-09-24 at f08de1a, 33,174 bytes, before it was
cut to the 8 KB budget. `CLAUDE.md` keeps every rule. This file keeps the incidents and measurements
behind them. It is history: nothing grades it against the tree, so a number or mechanism here is true
as of the date it carries, not today. Where the two files disagree, `CLAUDE.md` is current.

---

## The text

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

A **Claude Code plugin marketplace**, not an application. Nothing runs as a
service; everything under `plugins/` executes inside *someone else's* Claude Code
session. A hook that throws kills their turn; a hook that prints needlessly costs
them context on every prompt. Everything outside `plugins/` is repo machinery and
never ships.

## Commands

```bash
npm run gate                 # THE GATE: eleven steps chained with &&. Run this.
npm run gate:fast            # the cheap steps only, in seconds. NOT the gate; see below.
npm test                     # every tooling/test-*.js suite, then validate. Step 1 of 11.
node tooling/bump.js 8.9.0   # the ONLY correct way to change the version
node tooling/test-pre-tool-filter.js   # a single suite; there is no name filter
node tooling/generate-agents-md.js --write   # after editing any rule-*/SKILL.md; step 7 fails on drift
node tooling/check-claude-md.js        # step 8: does THIS FILE still describe the tree?
npm run check:coverage       # step 9: the suite again under coverage; red only ABOVE the measured floor
```

**`npm test` is ONE ELEVENTH of the gate, and every step it skips fails silently.**
`[measured 2026-08-30]` a session ran nine green `npm test` runs and never
executed `check:suites`, so a newly added suite was reported green while
`check-suites-can-fail.js` had it counted as NOT verified. The suite in question
was the one gating pushes.

Nothing about the first command hints at the rest, which is why `npm run gate`
now exists: it chains all eleven.

`[measured 2026-09-07]` **THE CHAIN IS `&&`, so a red first step means the other
ten NEVER RAN.** The gate is

```
npm test && npm run check:suites && npm run check:probe-shapes
  && npm run check:population && npm run check:entrypoints
  && npm run check:skill-tools && npm run check:skill-plugin-root
  && npm run check:agents-md && npm run check:decisions
  && npm run check:claude-md && npm run check:coverage
```

Steps eight, nine and ten are the cheap ones, and they sit where they do for the reason `&&`
makes unavoidable: a cheap step that goes red early hides every expensive step
behind it, so nothing that matters is skipped when one of these is the one that
fails. `check:agents-md` regenerates `AGENTS.md` from the `rule-*` skills to a
temp path and diffs it, takes milliseconds, and its only failure is a stale
document. `check:decisions` lints `docs/decisions.md` for the damage a botched conflict resolution leaves —
a `## <date>` heading welded into a paragraph, an entry with no body, the same
decision twice. `[measured 2026-09-08]` it was wired because THREE open PRs
(#208, #201, #196) each carried the identical welded line
`7,480 rows removed with a verified backup first.## 2026-09-08: the quota wall …`,
which markdown renders as paragraph text: in #201 and #196 that decision is gone
as an entry entirely, and nothing in the repo noticed, because the file still
resolves every path it names. `check:claude-md` grades the mechanically checkable claims in THIS
FILE against the tree — the gate chain above, the `passes` table, the population
counts, the branch-protection claim. **It is also the reason the numbers in this
section can be trusted now.** Every one of them used to be a sentence that went
stale in silence, and three did inside 48 hours; this very sentence pair is what
the tenth step reads. The eleventh, `check:coverage`, is the expensive one and the
last: it runs every suite a second time under `NODE_V8_COVERAGE` and fails only
when the count of plugin functions no suite enters rises above the floor dated
in its source (`tooling/find-untested-functions.js`), so it sits behind the three
cheap steps because a stale sentence in this file must not cost a second suite
run to discover, and nothing sits behind it. It is a floor against regression,
not a claim of quality; see "Four coverage questions" below.

A session landing a rescued commit read the resulting exit 1 as "the gate is
red", and was one step from describing the commit as gated when `check:suites` —
the step that catches exactly the unverifiable-new-suite case above — had not
executed at all. Its change ADDED a suite, so that was the one step it could not
afford to skip. When the first step fails, run the remaining ten yourself; the
chain's exit status is a verdict on one step, not on eleven.

**And `npm run gate` is NOT "what CI runs"**, in both directions. CI adds a
`node --check` parse loop over every `plugins/*/hooks/*.js` that the gate has no
equivalent for, and the gate runs `check:probe-shapes`, which CI does not. Seven
of CI's steps are `if: matrix.os == 'ubuntu-latest'`, so a green local gate on
macOS and a green CI run are not claims about the same set of checks.

**Run it on a CLEAN tree, after committing and before pushing.** `check:suites`
grades HEAD, in a private worktree under tmpdir, so it refuses a dirty tree and
exits 2: run it dirty and every verdict is about committed code while the output
names files you are still editing. Iterate with `npm test`, then commit, then
`npm run gate`, then push. A commit you intend to describe as gated needs that
second command to have run against it.

⚠️ **This paragraph said "rewrites sources in place" until 2026-09-05, and it
had been false since 7d70fab on 2026-08-31**, when the sweep stopped touching
the shared tree. The refusal was right the whole time and its stated reason was
not, which is the harder kind of stale claim: a sentence that is still USEFUL
goes uncorrected because the advice it gives works. It survived here, in the
file every session reads, and in the script's own refusal message, where it told
people to stash to protect work that was never at risk.

Worth generalising, because this file is full of the same shape. An INVARIANT
cannot rot: "a 42703 means the column is missing" is a property of the world. An
IMPLEMENTATION DESCRIPTION rots the instant someone refactors, and both read as
mechanism. The discriminator is whether the sentence names something a refactor
can change: a tool, a file, a data structure, a code path. When it does, it is a
dated claim whether or not it carries a date.

⚠️ **"An exit 2 here is load; re-run it on a quiet machine" was wrong, and it
was the advice in this file and in the project memory until 2026-09-10.** The
measurement is in `docs/evidence-check-suites-budget-2026-09-10.md`; three runs
over five hours, and the quietest was five times the slowest with five times the
conflicts. Load is not the mechanism in either direction, and the refutation needs
no theory — it is arithmetic over this repo's own constants. A suite that blows the
child budget costs seconds through the sweep's exact invocation, so a timeout
demands a blowup far beyond the largest slowdown `spawn-budget.js` will even admit
(`CONTENTION_MAX`). Compare the two yourself rather than trusting this sentence:
time the suite, then read the clamp.

⚠️ **That holds per SUITE and fails at ONE call site, so read the conflict line
before applying it.** `[measured 2026-09-11]` `test-all.js (runner canary run)
did not run (ETIMEDOUT)` is the exception, and for it the paragraph above gives
backwards advice. The arithmetic there assumes the child is one suite costing
seconds; this child is `test-all.js`, which does **not** fail fast — it exits only
after every suite has run (`tooling/test-all.js`, its final `process.exit`) — so
the runner canary must fit the ENTIRE suite population inside the one child
budget. 129 suites that day, against 900 s: ~1.3x is enough, not 45x. The control
is what makes this stand rather than a second theory: the same commit, zero code
change, exit 2 at 15-min load 28.8 with three peer sweeps live, then exit 0 in
16m17s at load 15.7 with `0 NOT verified`. Rule your own change out first by
timing the suite you touched — the change measured here added 0.7 s of the 900.
Receipt: `~/claude-memory/evidence-2026-09-11-dispatch-readiness-class-split/`.

⚠️ **That paragraph ended "so for THAT line, re-running quiet is the fix", and it
stopped being true within the hour.** The estimate above was also generous:
`test-all.js` was timed directly at **890 s** (6 concurrent peer sweeps) and
**827 s** (8 concurrent runs, 129/129 passed) against the 900 s every child
shared, so the real figure is **1.01x–1.09x**, not 1.3x. That is not a margin, it
is a coincidence, and it is why the same commit could exit 2 and then exit 0 with
nothing changed. **The runner call site now carries its own budget** — 2 700 000 ms,
3x the worst measured runtime, with the per-suite number deliberately unchanged at
900 000 — so a `runner canary` ETIMEDOUT is a real finding again, and waiting for a
quiet box is now the wrong move rather than the right one. `checkValidator` was
never the second such call site: its child is `validate.js` at 3.7–4.2 s, a ~215x
margin, and it keeps the per-suite budget.

And note which kind of sentence each of these is, by this file's own test two
paragraphs up: the refutation above is arithmetic over a constant, and this
qualifier names a CODE PATH — `test-all.js` not failing fast. Make that suite
stop on first failure and this paragraph is stale the same day, with nothing to
announce it.

**And it went stale within the hour — by a route that was not on its own list.**
The sentence above names fail-fast as its expiry condition. What actually
falsified it was the BUDGET moving, in a PR that landed the same evening. A
self-declared expiry condition is still far better than none, and this is the
honest limit of the technique: **the condition is itself a guess, so it narrows
what you will notice rather than guaranteeing you notice.** Naming one trigger
does not make it the only one, and the named trigger is the one you already
thought of — which is exactly the one least likely to catch you. Treat a stated
expiry as a floor on staleness checking, never a ceiling.

What was actually wrong is a shape worth recognising anywhere: **two timeout
regimes, nested, with no relationship to each other, and the inner ceiling the
larger one.** The sweep gave each suite a fixed budget while several suites could
self-grant more than that through `runBudgeted` — one of them passing a
`maxTimeout` equal to the whole outer budget, so a single widened retry could eat
it alone. (`node tooling/check-suites-can-fail.js` and `tooling/spawn-budget.js`
hold the live numbers; the doc above holds the ones measured that day.) Neither system
could then report: the outer kill landed mid-retry, so the suite never printed the
INDETERMINATE line it had computed, and the sweep, holding only `ETIMEDOUT`,
recorded a conflict with no cause. The fix was not a bigger number — the budget is
unchanged — it is that the parent now PUBLISHES its deadline and the inner policy
clamps to it. **When a budget is enforced by a process other than the one spending
it, the two have to know about each other, or the only reliable outcome is that
nobody gets to say what happened.**

Two corollaries that keep costing sessions. `os.loadavg()` is not a usable
contention signal on this box — it read 12.37 at idle and 12.37 under 28 busy
workers in the same ramp — so a load figure beside a timing proves nothing about
whether the machine was contended. And a contention probe built from
single-threaded work reads **1.00 until runnable threads exceed the core count**,
so on 14 cores every load this gate actually runs at measures as idle.

**And a child killed on timeout still carries everything it printed.** `spawnSync`
returns its `stdout` and `stderr` populated, and the suites here print their
assertions as they go, so the last lines name what was in flight. Nine timeouts
across those three runs were reported as the bare string `ETIMEDOUT` with that
evidence in hand and discarded, which is why five hours produced no diagnosis.
Whatever you are writing that reports a result with no exit code: the budget is
spent either way, so spend it on evidence.

**And do not touch the tree WHILE it runs.** Clean at the start is not enough:
`test-all.js` snapshots `git status` before the suites and compares after, so a
file edited mid-run fails `tree-inert` with "THE TEST RUN MODIFIED THE WORKING
TREE. A suite rewrote what it grades." `[measured 2026-09-02]` that fired on a
run where no suite had done anything: two tracked files were edited 13 s and 42 s
into it, established by mtime rather than by reflog adjacency. Every other suite
exited 0, which is the point of the check and also why the red is easy to
misread as being about the diff.

Gate runs take tens of minutes here, so the temptation to keep editing is real.
Draft in the scratchpad instead and apply once the run ends. Ignored paths are
invisible to `tree-inert`, so a report under `.claude/reports/` can be written
mid-run. Check before relying on that: `.gitignore` lists individual `.claude/`
paths rather than the directory, so `git check-ignore -v <path>` is the answer
and "it is under `.claude/`" is not.

One trap while checking any of this: `$?` after a pipe is the PIPE's status.
`npm run check:suites | tail -3` reports 0 while the script exits 2. That cost
two wrong readings in the session that wrote this paragraph.

`test-all.js` discovers suites by pattern (`/^test-.*\.js$/`) — a new
`tooling/test-*.js` needs no registration.

### The fast tier: `npm run gate:fast`

`[measured 2026-09-15 at d07c421, this machine, 14 cores, load 2.3 rising to
5.7]` every step of the chain timed INDEPENDENTLY on a clean tree, each exit
code captured to a FILE because `$?` after a pipe is the pipe's:

| step | seconds | share |
|---|---|---|
| `npm test` | 665.4 | 22.66% |
| `check:suites` | 1510.6 | 51.45% |
| `check:probe-shapes` | 0.2 | 0.01% |
| `check:population` | 0.6 | 0.02% |
| `check:entrypoints` | 12.7 | 0.43% |
| `check:skill-tools` | 0.3 | 0.01% |
| `check:skill-plugin-root` | 0.2 | 0.01% |
| `check:agents-md` | 0.2 | 0.01% |
| `check:claude-md` | 2.6 | 0.09% |
| `check:coverage` | 743.4 | 25.32% |
| **total** | **2936.2 (48.9 min)** | |

**Three steps are 99.43% of it — each one a full pass over the suites — and the
rest are seconds together.** So `gate:fast` runs the cheap ones, and
`npm run gate -- --here` still runs everything. The shape is what the split rests
on, and the figures are not: this table said TWO steps and 99.46% on 2026-09-08, before
`check:coverage` joined the chain, and nothing announced the change. Re-time
before quoting a share.

`[measured 2026-09-15, load 3.3]` end to end the tier is 16.6 s (n=3, 16.9 /
16.6 / 16.6) against 49 minutes. `gate:fast` spawns each step through
`npm run`, ~0.3 s apiece, so that is more than the sum of the step times.
`check:entrypoints` is most of it: it probes every script under `tooling/` with
`--help` under a 10 s budget each, so its worst case is minutes and its cost
grows with the script count — 7.8 s on 2026-09-08, 12.7 s here at a lower load.

**`[stated 2026-10-17]` `gate:fast` is the merge bar, never the release bar.** An
ordinary PR merges on a wrapped `gate:fast` run after its rebase. The full gate
runs on GitHub on every push to main, and `publish-release.js` takes that run or a
local full receipt, nothing less (docs/decisions.md, 2026-12-24). Its exit 0 means
"the steps it ran are clean", never "the gate passed".

**`gate:fast` IS NOT THE GATE, and it says so on every run — including a clean
one.** It prints what it ran, what it DEFERRED, and a summary line counting the
steps that ran against the steps in the gate chain, then the number deferred. A
partial run that renders like a complete one is precisely the false green this
file exists to prevent, so silence is not available to it; the other steps
already print their population on a clean run for the same reason. **Nothing was
dropped.** A session running `npm run gate` from memory got every step until
2026-12-24. Since then it is told where the full gate runs, and exits 2.

It is a script and not a second `&&` chain, for three reasons the chain itself
demonstrates. `&&` short-circuits, so a red step hides every step behind it.
Exit 2 is INDETERMINATE here, and a chain folds that refusal into a verdict.
And a partial run has to be able to LOOK partial. Every step runs on its own and
the three states stay three.

**The step list is DERIVED from the gate chain, never copied.** Since 2026-09-25
that is `scripts["gate:chain"]`: `scripts.gate` is the lock wrapper,
`tooling/gate-lock.js`, and `readGateChain()` there is the one reader. `gate-fast.js`
splits that chain on `&&` — the same authority `check-claude-md.js` grades this
file's counts against — and anything it does not recognise is DEFERRED, so a step
added to the chain lands in the slow tier by default rather than being assumed
cheap. A hand-maintained copy would rot the first time someone added a step,
silently, exactly as the `passes` table came to list four states while five
existed. The safe default is for the fast tier to claim LESS than it covers.

### Four coverage questions, none substituting for another

```bash
node plugins/autodev-core/scripts/find-orphan-checks.js .   # scripts nobody runs
npm run check:hooks       # wired hooks no suite drives (hard gate in validate)
npm run check:functions   # functions never entered (a full suite run under coverage; --gate is step 9)
npm run check:vacuity <subject.js> <suite.js>   # code no assertion depends on
```

**Coverage measures execution; mutation measures verification.** A function can be
entered every run while nothing asserts anything about it.

`check:vacuity` **rewrites its subject with mutants**. It refuses a dirty subject,
and `validate` fails while a `*.vacuity-backup` exists. After killing a run,
confirm no survivor is left — one rewrites the file underneath you. Kill it the
way the next paragraph says, by pid; this line used to read "`pkill -9` then
`pgrep` to confirm" and was still saying it after the paragraph below was added
to forbid exactly that. Two sentences, each plausible alone, contradicting each
other four lines apart.

**Kill by pid, never by pattern.** Every session runs these suites from its own
worktree with the same command line, so `pkill -f test-all.js` is a fleet-wide
action: it matches every peer's run exactly as well as it matches yours.
`[measured 2026-09-08]` this clone had 34 worktrees registered, one of them a
live `check:suites` sweep, and all of them would have matched; a session that
ran that pattern kill the same day reported ending a peer's `check:suites` and
another session's `test-hook-execution-evidence`. The cost is worse than the
interruption, because a killed run writes no exit file and an ABSENT verdict is
indistinguishable from a failing one — the peer inherits a red they did not
cause and cannot explain. `pgrep -f <pattern>` is the right way to LIST
candidates and the wrong way to choose among them: confirm a pid's cwd is yours,
then `kill -9 <pid>`.

## Architecture

`autodev-core` (the workflow, its skills, agents and hooks, the sprint system) ·
`autodev-memory` (sqlite memory, its own hooks) · `autodev-stack` (vendor
skills). `${CLAUDE_PLUGIN_ROOT}` resolves **per plugin**, so cross-plugin paths
cannot work — if core needs a file, core ships it.

**That sentence carried four counts until 2026-09-08, and three of them were
wrong.** It was written on 2026-08-17 as "43 skills, 4 agents, 7 hook events"
for core and "4 hook events" for memory, and all four were exact that day.
`[measured 2026-09-23]` core has **57 skills, 4 agents and 11 hook events**;
memory's 4 is still right, and it is right because nobody has added a memory
hook, not because anything checks.

The drift is not carelessness, it is the shape of the sentence. Of the 526
commits since it was written, 18 added a skill to core and 14 touched core's
`hooks.json` — and 9 edited this file, none of them noticing. A count is the
purest IMPLEMENTATION DESCRIPTION in the sense used above: it is falsified by
the ordinary act of doing the work here, and falsifying it emits nothing. The
shipped manifests already know this — `marketplace.json` and every `plugin.json`
name what a plugin *does* ("brainstorm, auto, iterate, audit, review, ship, plus
the prd.json sprint system") and count nothing.

**So do not put the numbers back.** `ls plugins/autodev-core/skills | wc -l` is
correct every day; a number in prose is correct only on the day it is typed. And
no gate would have caught this one. `check:population` is the plausible
candidate and is not it: it asks whether a script reporting an absence says what
it scanned, it never reads a document, and it is advisory by design because it
has demonstrated false positives. Nothing in the gate grades prose against the
tree — which is the reason the prose must not make claims the tree can falsify.

### Skills are the unit of behaviour

`plugins/<plugin>/skills/<name>/SKILL.md`, frontmatter-driven. User-invocable ones
take their command name from the directory. **No `rule-*` skill is auto-loaded, and
a `paths:` glob loads nothing.** This paragraph said until 2026-09-23 that
`user-invocable: false` plus a matching `paths:` glob auto-loaded a rule skill.
`[measured 2026-09-23]` over 30 days of transcripts, every recorded load of a
`rule-*` skill (29 of them) was a Skill tool call the model chose, and none was
triggered by a file read. The frontmatter only hides the skill from the slash menu.
So a rule skill is present only when something reaches for it, and an absent rule
looks exactly like a rule nobody needed: the lesson `rule-gate-integrity` draws
about vetoes, turned on the rule library itself. **Load `rule-diagnosis`,
`rule-ab-testing` and `rule-gate-integrity` explicitly** before proposing a cause, a
detector or a gate. `node plugins/autodev-core/scripts/analyze-skill-invocations.js
--days 30` shows which rule skills were reached, and it is correct every day, while a
count in this file would not be. Long reference material goes in `references/`
beside the skill so it loads on demand.

### The prd.json sprint system

`prd.json` at a user's project root is the shared state between `auto`, `status`,
the Stop hook and the drift audit. Stories live in a `stories` object keyed by id;
the load-bearing field is **`passes`**:

| value | remaining work? | an agent can act on it? |
|---|---|---|
| `null` | yes — pending | yes |
| `true` | no — done | — |
| `false` | yes — failed | yes, retry |
| `"deferred"` | **no** — a decision not to do it | no |
| `"needs-setup"` | **yes** — blocked on a human | **no** |

`deferred` exists because counting it as pending (`passes !== true`) made `auto`
block forever on work nobody intended to do. **`needs-setup` repeated that
incident from the other side** and is the state most readers get wrong: it is
work that still counts as remaining, but that no agent can advance, because it
waits on something only a person can supply — an API key, a dashboard toggle, an
account. Retrying it burns a turn every run; counting it as done hides a blocked
story forever. The two questions are independent, which is why the table has two
columns: *is this still remaining work* and *can an agent move it* are different
questions, and four of the five values answer them differently.

Anything reading this file must distinguish **all five** states, not treat
`passes` as a boolean and not stop at four. Use `summarise()` from
`plugins/autodev-core/scripts/prd-states.js` rather than hand-rolling a filter —
it keeps the five apart and carries an `unrecognised` bucket so a sixth value
surfaces instead of being folded into a neighbour. Every hand-rolled filter in
this repo's history has been wrong, always by collapsing a state into the one
next to it: `needs-setup` was missing from `archive-prd`'s keep-list, and
`false` was folded into "pending" by `session-start.js` so the word *failed*
appeared nowhere.

`[measured 2026-08-29]` this table said **four** states for as long as
`needs-setup` had existed, and briefs written from it propagated the omission to
other sessions. A schema documented in prose drifts from the schema in code
silently; when you add a state, this table and `prd-states.js` change in the
same commit.

`stop-auto-check.js` blocks the end of a turn while pending stories remain, so a
wrong answer there hangs the session rather than erroring. Its escape hatches, in
order: an explicit auto-exit signal, a stale flag (>2h), an unparseable
`prd.json`, a missing one, and an idle one-shot tracked by a marker file. It also
skips stories the nightly drift audit measured as long-untouched — a stale backlog
otherwise blocks `auto` indefinitely.

### Hooks run on every turn

Registered in `plugins/<plugin>/hooks/hooks.json`. Resolve paths only through
`${CLAUDE_PLUGIN_ROOT}` — validate rejects `~/.claude` and relative paths. Wrap
the body in try/catch and `process.exit(0)` unless blocking *is* the purpose:
`pre-tool-filter.js` fails **closed**, but its private-name block deliberately
fails **open**, because it ships installed and a defect there persists until the
user reinstalls.

**A hook with nothing to say must emit zero bytes** — assert zero stdout *and*
stderr, not merely "no context". Mutants have survived because a test checked one
stream. Every wired hook needs a suite (`check:hooks` is a hard gate); drive it as
a subprocess, following `tooling/test-pre-tool-filter.js`.

### Version is six files and one writer

`VERSION` is the source of truth; `bump.js` propagates it to `package.json`,
`.claude-plugin/marketplace.json` and every
`plugins/*/.claude-plugin/plugin.json`, enumerating plugins from disk. Hand-editing
is how a release got tagged on a commit that failed validate.

**A version number is a plugin-cache key, so two trees must never share one.**
2026-08-21: two sessions released 8.98.0 from this clone within minutes, with
different trees. The cache is keyed on the number, so `claude plugin update`
reported *"already at the latest version"* and installed a build missing one
session's change entirely — a green message describing a number rather than the
code behind it. It took a throwaway 8.97.0 earlier the same day to move the key
for the same reason. **Re-read `VERSION` immediately before `bump.js`**, not when
you started work; in a shared clone it moves under you.

## Conventions that have actually cost something

- **macOS `realpathSync`**: `/var/folders` and `/private/var/folders` are the same
  directory. Resolve any path compared against a child's `process.cwd()`.
- **`git commit -F <file>`, never `-m`** — the shell eats backticks as command
  substitution. ⚠️ **The second half of this line said "and force-push is blocked
  so the message cannot be amended" until 2026-09-08, and it was false.**
  `[measured 2026-09-08]` **force-push is not blocked**: `main` carries no branch
  protection (the API answers 404 *Branch not protected*), the repo has zero
  rulesets, `tooling/githooks/` holds only `commit-msg` and a `pre-push` that
  runs `validate.js` and says nothing about force, and `pre-tool-filter.js`
  records blocking `--force-with-lease` as a PAST mistake it will not repeat.
  `[measured 2026-10-15]` That changed with U14: GitHub rulesets and the
  pre-push push-guard now refuse a force-push to main, stable and `v*` tags
  ([release-rulesets](release-rulesets/README.md)), and CLAUDE.md says so.
  Two sessions took worse paths on that sentence's authority in one morning —
  one kept an unwanted merge commit and carried an eleven-file diff into review,
  another merged where a rebase was correct. The real reason not to amend is two
  bullets down and has nothing to do with force: several sessions commit to this
  clone at once. `check:claude-md` now grades this line against the API in BOTH
  directions, so enabling protection tomorrow makes it stale the other way round
  and says so.
- **`;` is not `&&`**, and never pipe a validation run into `head`/`tail` inside a
  chain: the pipeline's exit status is the last command's, so red reads as green.
- **This repo is PUBLIC.** `check-no-private-names.js` gates the tree and
  `tooling/githooks/commit-msg` gates messages. Enable both per clone:
  `git config core.hooksPath tooling/githooks`.
  When a rule keeps failing that gate, stop redacting and split it. `rule-local-first`
  needed three redactions in one evening before the real problem showed: one document
  was trying to be two. **The test is "would this sentence still be true and useful on
  a machine that is not this one?"** Yes → it ships here. No — it names a repo, a port,
  a task, a backup target, or counts this operator's projects — → `~/.claude/rules/`,
  which is on the backup allowlist and so survives a reinstall anyway. Generalising
  usually strengthens the guidance: the portable form warns a reader about THEIR repos,
  where the specific form only reports on someone else's.
  **The denylist is stored as digests, not names** — a plaintext denylist in a public
  repo discloses precisely what it protects, which is what this one did until
  2026-08-22. Add a name without ever committing it:
  `node tooling/check-no-private-names.js --digest <name>` prints one hex line; append
  it to `DIGESTS` and re-sort. It reads stdin when given no argument, if you want the
  name out of shell history too. Do not "restore" the plaintext for readability.
- **Never `git commit --amend` here.** Several sessions commit to this clone at
  once and HEAD moves in seconds, so an amend can land on a commit that stopped
  being yours. 2026-08-21 one did: it rewrote another session's release message
  and absorbed their version bump. Recoverable (safety branch, `--mixed` reset to
  `origin/main`, re-commit) but it left a stray `wip:` message permanently in
  shared history. Commit small and forward; never rewrite.
- **Stage explicit paths, never `git add -A`** — the same concurrency sweeps
  another session's in-flight work into your commit.
- **`process.exit()` can truncate pending output.** This is not macOS-only.
  [Node's process I/O contract](https://nodejs.org/api/process.html#a-note-on-process-io)
  makes stdout/stderr pipes asynchronous on POSIX, including Linux and macOS,
  and synchronous on Windows. File output is synchronous on both; terminal
  output is asynchronous on Windows and synchronous on POSIX. Passing Linux CI
  does not establish that a pipe write was synchronous or completely drained.
  The 2026-09-07 incident reported 65,536 of 84,752 bytes from
  `rendered-layout-gate.js --json`, with exit 0. That observed byte boundary is
  not a portable buffer-size guarantee.
  `[measured 2026-09-09]` Node 24.19.0 on macOS, three variants each writing
  1,048,576 bytes to a pipe and a file: immediate exit delivered 65,536 pipe
  bytes; setting `process.exitCode` and waiting for the write callback each
  delivered all 1,048,576. All six runs exited 0, and all three file redirects
  were complete. Linux and Windows were not executed in this control.
  Set `process.exitCode` and let the event loop drain. A callback for one write
  is sufficient only if no other pending work needs to finish. Test the actual
  subject through a pipe with output large enough to exercise backpressure,
  compare exact content against an independently known payload, and use a file
  redirect as a separate control. Exit 0 or a complete redirected file alone
  does not prove that piped output survived.
- **A pipe-vs-file byte check is a canary for ONE LARGE WRITE, and much weaker
  for a stream of small ones.** `[measured 2026-09-08]` across the 19 scripts
  that carried the truncation above: a `--json` branch emitting one 94KB
  `console.log` stranded 29KB at the exit, while the human report on the SAME
  fixture — 70KB, also over the buffer — lost nothing and stayed green under the
  mutation. Hundreds of small writes drain opportunistically while the parent
  reads; one big write does not. So a size assertion plus an equality is not
  automatically a canary. Say in the test which of the two shapes it is grading,
  or the green line reads as cover it does not give.
  And where a subject's output is STRUCTURALLY BOUNDED — a fixed taxonomy, a
  `slice(0, 10)` — no fixture can reach 64KiB and no threshold belongs there.
  Assert the equality alone and record that the mutation leaves it green, rather
  than planting a size check that can only ever fail for the wrong reason.
- **A scripted rewrite of `process.exit(X)` into `return X` misses nested
  parens.** `process.exit(rows.some((r) => r.bad) ? 1 : 0)` is two levels deep,
  so a one-level regex skips it and leaves a function that returns everywhere
  else and still exits there — half-converted, and silent. Match the argument by
  COUNTING parens, then grep every touched file for a surviving `process.exit(`
  before believing the conversion. Watch for files that carry the call as a
  STRING: `find-orphan-checks.js` has `process\.exit\(1\)` inside its own
  assertion-detecting regex, and a loose substitution rewrites the detector.
- Avoid nested quoting in `node -e`; write a scratch file.

## Product repos

**Commit and push autodev freely; ask before touching a product repo.** They
deploy to production and often run several concurrent sessions — use
`git worktree add`, never `git checkout` in a live main tree, and re-run *their*
gate **after** a rebase, not before: a change green on its own can go red on a new
base without being touched.

## Moved out of CLAUDE.md on 2026-09-29 (the 8 KB diet)

- **The gate lock.** `npm run gate` takes the machine-wide full-gate lock (`tooling/gate-lock.js`).
  It waits in autodev-core's `full-gate-queue.js` queue across every lane the machine allows, and
  prints who it is behind. It queues as a harness gate: product gates are served first, first come
  within each class, and harness gates hold at most lanes minus one lanes when there are two or more, whether or not a product gate waits, since a running holder is never preempted. It moves a dead holder's lock aside to `.stale-HHMM`,
  and on any outcome hands the lock to the next ticket or renames it to `.released-HHMM`. A chain it
  did not see finish exits 2. `AUTODEV_GATE_LOCK=0` skips the lock.
- **`gate:fast`** runs the cheap steps it derives from `scripts["gate:chain"]`, takes no lock, and
  names what it deferred.
- **`tree-inert`**: `test-all.js` compares `git status` before and after. `git check-ignore -v <path>`
  says whether a path under `.claude/` is ignored.
- **`check:conflict-markers`** greps every `git ls-files` path for a line of exactly seven `<`, `=` or
  `>` plus a space or end of line. Markdown lines inside a closed fence are exempt.
- **Kill by pid**: `pkill -f` reaches peers, because every worktree runs the same command lines.
- **Coverage asks four questions**: `find-orphan-checks.js` (scripts nobody runs), `check:hooks` (hooks
  no suite drives), `check:functions` (functions never entered), `check:vacuity` (code no assertion
  depends on, and it rewrites its subject).

## Moved out of CLAUDE.md on 2026-10-11 (enforced byte budget)

Each numbered entry preserves the previous wording of a shortened block. The retained rule follows it. These are historical quotations, including the old immediate-exit hook wording. Current hooks use `process.exitCode` as required by the output-draining rule.

### A6-01

> - **`npm run gate` waits its turn** in the machine-wide `full-gate-queue.js` queue
>   (`tooling/gate-lock.js`), as a harness gate behind every product gate, then runs `scripts["gate:chain"]`
>   and passes its exit code through unless the machine explains a red (next bullet).
>   A waiter stopped by hand leaves its ticket: `full-gate-queue.js leave --pid <pid>` removes it.

Retained rule:

- **`npm run gate` waits its turn** via `tooling/gate-lock.js` in the machine-wide `full-gate-queue.js`, behind product gates, then runs `scripts["gate:chain"]`. Remove a stopped waiter with `full-gate-queue.js leave --pid <pid>`.

### A6-02

> - **Exit 2 is INDETERMINATE**, never a pass or a fail: a chain the lock did not see finish, a
>   conflict, or a red with machine evidence from `tooling/gate-recovery.js` (ENOSPC under the disk
>   floor, a port still taken, a crash exit with event 2004). Inside `npm test` that evidence must sit
>   in every failed suite's own log. Read the conflict line before re-running.

Retained rule:

- **Exit 2 is INDETERMINATE**, never pass or fail. Read the conflict or `tooling/gate-recovery.js` machine evidence (unfinished chain, ENOSPC below the disk floor, occupied port, crash with event 2004). In `npm test`, evidence belongs in each failed suite's own log.

### A6-03

> - **One full gate per merge, on the frozen candidate.** Iterate with `npm test`. Then rebase onto
>   `origin/main`, commit, and run the gate once on that clean tree: `check:suites` grades HEAD in a
>   private worktree and refuses a dirty tree. Merge with `plugins/autodev-core/scripts/merge-lock.js`,
>   which takes the per-repo merge lock, refuses a base that moved, and reads the merged tree back.

Retained rule:

- **One full gate per merge, on the frozen candidate.** Iterate with `npm test`, rebase onto `origin/main`, commit, then gate the clean tree. `check:suites` grades HEAD in a private worktree and refuses dirt. Use `plugins/autodev-core/scripts/merge-lock.js` for the per-repo lock, base check and merged-tree readback.

### A6-04

> - **A product's small candidate can take the fast lane** where the operator's policy grants it:
>   `plugins/autodev-core/scripts/fast-lane.js run` classifies the diff (size and sensitive paths),
>   runs lint, typecheck, test and build, and writes a receipt that `merge-lock.js --fast-lane-receipt`
>   accepts after classifying GitHub's diff again. This repo always takes its own full gate.

Retained rule:

- **Product fast lanes require operator policy.** `plugins/autodev-core/scripts/fast-lane.js run` classifies size and sensitive paths, runs lint/typecheck/test/build, and records a receipt. `merge-lock.js --fast-lane-receipt` reclassifies GitHub's diff. This repo always uses its full gate.

### A6-05

> - **Do not touch the tree while it runs.** `test-all.js` fails `tree-inert` when a suite changes
>   `git status` under a stable HEAD. A moved HEAD makes that row INDETERMINATE, so the run exits 2,
>   or 1 when a suite also failed on its own. Draft in a scratchpad. `check:coverage` grades the receipt that `npm test` left and refuses (exit 2) one
>   that is missing, stale, partial or red; `find-untested-functions.js --fresh` measures anew.

Retained rule:

- **Do not touch the tree during a gate.** `test-all.js` fails `tree-inert` for changed `git status` under stable HEAD. Moved HEAD exits 2, or 1 if a suite also fails. Draft in a scratchpad. `check:coverage` refuses missing/stale/partial/red receipts with exit 2. `find-untested-functions.js --fresh` measures anew.

### A6-06

> `autodev-core` (the workflow, its skills, agents and hooks, the sprint system) · `autodev-memory`
> (sqlite memory, its own hooks) · `autodev-stack` (vendor skills). `${CLAUDE_PLUGIN_ROOT}` resolves
> per plugin, so cross-plugin paths cannot work: if core needs a file, core ships it.

Retained rule:

`autodev-core` ships workflow, skills, agents, hooks and sprints. `autodev-memory` ships sqlite memory and hooks. `autodev-stack` ships vendor skills. `${CLAUDE_PLUGIN_ROOT}` resolves per plugin. If core needs a file, core must ship it.


### A6-07

> `plugins/<plugin>/skills/<name>/SKILL.md`, frontmatter-driven. User-invocable skills take their
> command name from the directory. **No `rule-*` skill is auto-loaded, and a `paths:` glob loads
> nothing**: over 30 days every load of a rule skill was a Skill call the model chose. Load
> `rule-diagnosis`, `rule-ab-testing` and `rule-gate-integrity` explicitly before proposing a cause, a
> detector or a gate. Long reference material goes in `references/` beside the skill.

Retained rule:

`plugins/<plugin>/skills/<name>/SKILL.md` is frontmatter-driven. Invocable names come from directories. **No `rule-*` skill is auto-loaded, and a `paths:` glob loads nothing.** Explicitly load `rule-diagnosis`, `rule-ab-testing` and `rule-gate-integrity` before proposing a cause, detector or gate. Put long references in the skill's `references/`.


### A6-08

> `prd.json` at a user's project root is shared state between `auto`, `status`, the Stop hook and the
> drift audit. Stories live in a `stories` object keyed by id. The field that matters is **`passes`**:

Retained rule:

`prd.json` shares state between `auto`, `status`, Stop and drift audit. Its `stories` object is keyed by id. **`passes`** means:


### A6-09

> Anything reading this file must distinguish **all five** states, not treat `passes` as a boolean and
> not stop at four. Use `summarise()` from `plugins/autodev-core/scripts/prd-states.js`: it keeps the
> five apart and has an `unrecognised` bucket. A new state changes this table and `prd-states.js` in
> one commit.
>
> `stop-auto-check.js` blocks the end of a turn while pending stories remain, so a wrong answer hangs
> the session. Its escape hatches: an explicit auto-exit signal, a flag older than 2h, an unparseable or
> missing `prd.json`, an idle one-shot marker, and stories the drift audit measured as long-untouched.

Retained rule:

Readers must distinguish **all five** states, not boolean truthiness and not stop at four. Use `summarise()` in `plugins/autodev-core/scripts/prd-states.js`, including its `unrecognised` bucket. Change this table and the parser together for new states.

`stop-auto-check.js` blocks turn end while work is pending. Escapes: explicit auto-exit, flag older than 2h, missing/unparseable PRD, idle one-shot marker, or drift-audited long-untouched stories.


### A6-10

> Registered in `plugins/<plugin>/hooks/hooks.json`, with paths only through `${CLAUDE_PLUGIN_ROOT}`
> (validate rejects `~/.claude` and relative paths). Wrap the body in try/catch and `process.exit(0)`
> unless blocking is the purpose. `pre-tool-filter.js` fails closed, but its private-name block fails
> open, because it ships installed and a defect there lasts until the user reinstalls.
>
> **A hook with nothing to say emits zero bytes**: assert zero stdout and zero stderr. Every wired hook
> needs a suite (`check:hooks` is a hard gate), driven as a subprocess like
> `tooling/test-pre-tool-filter.js`.

Retained rule:

Register hooks in `plugins/<plugin>/hooks/hooks.json` using only `${CLAUDE_PLUGIN_ROOT}` paths. Validate rejects `~/.claude` and relative paths. Wrap bodies in try/catch, set `process.exitCode` and drain output. Only intentional blockers fail. `pre-tool-filter.js` fails closed except its private-name block, which fails open.

**Nothing to say means zero stdout and stderr.** Every wired hook needs a subprocess suite (`check:hooks` is a hard gate). Follow `tooling/test-pre-tool-filter.js`.


### A6-11

> `VERSION` is the source of truth. `bump.js` propagates it to `package.json`,
> `.claude-plugin/marketplace.json` and every `plugins/*/.claude-plugin/plugin.json`. A version number
> is a plugin-cache key, so two trees must never share one: re-read `VERSION` and the origin branches
> immediately before `bump.js`.

Retained rule:

`VERSION` is authoritative. Only `bump.js` writes versions to `package.json`, `.claude-plugin/marketplace.json` and every `plugins/*/.claude-plugin/plugin.json`. Versions are cache keys, so never reuse one for two trees. Re-read `VERSION` and origin branches immediately before bumping.


### A6-12

> - **Never `git commit --amend`, and stage explicit paths, never `git add -A`.** Several sessions
>   commit to this clone at once, so HEAD moves in seconds and `-A` sweeps up their work.

Retained rule:

- **Never `git commit --amend` or `git add -A`.** Stage explicit paths. Concurrent sessions move HEAD and leave unrelated work.

### A6-13

> - **This repo is PUBLIC.** `check-no-private-names.js` gates the tree and
>   `tooling/githooks/commit-msg` gates messages: enable both per clone with
>   `git config core.hooksPath tooling/githooks`. A sentence that would not be true on another machine
>   belongs in `~/.claude/rules/`, not here. The denylist is stored as digests. Add a name with
>   `node tooling/check-no-private-names.js --digest <name>`, never in plaintext.

Retained rule:

- **This repo is PUBLIC.** Enable tree/message privacy gates with `git config core.hooksPath tooling/githooks`. Machine-specific rules belong in `~/.claude/rules/`. Keep denylisted names as digests, generated by `node tooling/check-no-private-names.js --digest <name>`, never plaintext.

### A6-14

> The rules for this repository. The incidents behind them are in

Retained rule:

Keep this file within 8,192 bytes, enforced by `check:claude-md`. Incidents and moved text are in

### A6-15

> A **Claude Code plugin marketplace**, not an application. Everything under `plugins/` runs inside
> someone else's session: a hook that throws kills their turn, and one that prints needlessly costs
> them context on every prompt. Everything outside `plugins/` is repo machinery and never ships.

Retained rule:

A **Claude Code plugin marketplace**. `plugins/` ships into other people's sessions. Hook errors kill turns and needless output costs context. Everything else is unshipped repo machinery.

### A6-16

> **Commit and push autodev freely.** In a product repo, who merges and deploys is the operator's
> decision policy (`~/.claude/rules/decision-policy.md`), and without one, ask first. Use
> `git worktree add`, never `git checkout` in a live main tree, and re-run its gate after a rebase.
> Then `plugins/autodev-core/scripts/shared-install.js link <worktree>` hardlinks the main
> checkout's node_modules, and a linked tree is unshared before anything installs into it
> ([docs/shared-install.md](docs/shared-install.md)).

Retained rule:

**Commit and push autodev freely.** Product merges/deploys follow `~/.claude/rules/decision-policy.md`, otherwise ask. Use `git worktree add`, never checkout in a live main tree. Re-run the product gate after rebasing. `plugins/autodev-core/scripts/shared-install.js link <worktree>` hardlinks main's node_modules. Unshare before installs ([details](docs/shared-install.md)).

### A6-17

> - **`process.exit()` can truncate pending output.** Pipes are asynchronous on POSIX. Set
>   `process.exitCode` and let the event loop drain. Test it with one write big enough to hit
>   backpressure.

Retained rule:

- **`process.exit()` can truncate output.** POSIX pipes are asynchronous. Set `process.exitCode`, drain the event loop, and test a write large enough for backpressure.

### A6-18

> - **The gate is not what CI runs.** `check:hook-parse` is CI's `node --check` loop over
>   `plugins/*/hooks/*.js`, but seven of CI's steps are `if: matrix.os == 'ubuntu-latest'`.
> - **A conflict marker inside a string still parses**, so `check:conflict-markers` greps every tracked
>   file. Show a conflict in a doc only inside a closed fence.

Retained rule:

- **The gate differs from CI.** `check:hook-parse` runs CI's `node --check` on `plugins/*/hooks/*.js`. Seven of CI's steps are `if: matrix.os == 'ubuntu-latest'`.
- **Conflict markers in strings parse.** `check:conflict-markers` scans all tracked files. Doc examples need closed fences.
