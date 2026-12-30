---
name: qa-playtest
description: "Playtest web apps and canvas games in Playwright from cold-start states to catch inert taps, fatigue budgets, timer stalls, orphan overlays, canvas clipping, and chaos crashes, updating the Owner-Eyes rubric. Use before shipping interactive UI or when asked to playtest or fuzz."
when_to_use: "Invoked when the user says \"playtest\", \"qa playtest\", \"run automated QA\", \"check for dead clicks\", \"fuzz the UI\", \"test click friction\", or \"add to owner QA rubric\", and before shipping interactive UI or canvas game changes."
allowed-tools: Bash, Read, Write, Edit, Grep, Glob
user-invocable: true
argument-hint: "[plan.json or local URL]"
---

# QA Playtest

Interactive behavioral QA for web apps and canvas games. Complements `unslop` (static DOM geometry) and `design-review` (structured review ledger) by driving real user flows from cold-start states, counting click friction, probing canvas and button responsiveness, and running seeded chaos fuzzing against invariants.

## 1. Run a playtest plan locally

`qa-playtest.js` refuses any non-local `--base` URL (exits 2). Always serve the candidate locally from an isolated worktree on `127.0.0.1` or `localhost`.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qa-playtest.js" run \
  --base http://127.0.0.1:PORT \
  --plan path/to/playtest-plan.json \
  --out .claude/reports/qa-playtest/before \
  --widths 360x800,390x844,1920x1080 \
  --chaos 20 --strict
```

Pass `--playwright <path>` if Playwright lives in the target repo's `node_modules/playwright`.

What `run` checks on every viewport and journey:

| Check | Catches |
|---|---|
| `DEAD-CLICK` | Clicking a visible button or canvas coordinate produces zero DOM, storage, route, dialog, or canvas pixel change |
| `CLICK-FATIGUE` | Manual clicks in a journey exceed `budgetMaxClicks` |
| `TIMER-STALL` | Active countdown or timer text stays unchanged over `waitMs` |
| `ORPHAN-OVERLAY` | Transient pill, stop control, or modal stays visible after changing screen or mode |
| `OVERLAY-COLLISION` | Floating HUD elements or banners overlap or touch at mobile widths |
| `ORPHAN-WRAP` | Heading or compact button strands a 1-2 character word on a trailing line |
| `INVARIANT-VIOLATION` | Declared safety or data-isolation invariant fails after journeys or chaos fuzzing |
| `CHAOS-CRASH` | Uncaught `pageerror` or unexpected console error under seeded monkey fuzzing |

Every run writes `report.json`, `summary.md`, `vision-pack.json`, and per-step PNG screenshots with explicit population counts (`viewports`, `journeys`, `checksRun`, `deadClicksTested`, `timersChecked`, `invariantsChecked`, `buttonsScanned`, `overlaysScanned`, `headingsScanned`, `chaosActions`, `screenshotsCaptured`). Exit `0` is clean, `1` is mechanical or friction findings under `--strict`, and `2` is indeterminate (never treated as pass).

## 2. Run the multimodal Vision Critic pass

Inspect the screenshots listed in `vision-pack.json` against `references/vision-rubric.md` (canvas edge clipping, visual affordances, awkward wraps, unfinished states). Save the JSON array and merge it into the run report:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qa-playtest.js" vision-merge \
  .claude/reports/qa-playtest/before \
  --vision .claude/reports/qa-playtest/before/vision-findings.json
```

Duplicates already measured mechanically and items below the rule's `minConfidence` (default `0.4`) are dropped automatically.

## 3. Fix, re-playtest, and prove with compare

Fix mechanical P0/P1 findings in an isolated worktree, re-run the identical plan to `after`, and grade the delta:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qa-playtest.js" compare \
  .claude/reports/qa-playtest/before \
  .claude/reports/qa-playtest/after
```

`compare` exits `1` on `REGRESSED` (any newly introduced finding OR drop in `checksRun` population) and `0` on `IMPROVED` or `UNCHANGED`.

## 4. Grow the living Owner-Eyes Rubric

Whenever manual testing catches a new defect class that automated runs missed, promote it into the shared rubric so future sweeps check for it across every product:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qa-playtest.js" rubric-list
node "${CLAUDE_PLUGIN_ROOT}/scripts/qa-playtest.js" rubric-add \
  --id MY-NEW-CLASS \
  --kind vision \
  --severity P1 \
  --description "Describe what the check catches in one clear sentence." \
  --source "owner-caught: brief context"
```

## 5. Self-check the engine

Verify every mechanical detector fires on its planted defect and passes on its clean control:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qa-playtest.js" --selftest
```
