---
name: unslop
description: Sweep a product's routes at phone and desktop widths for layout slop (mismatched control rows, glued controls, double borders, short stripes, page bars cut off at 2200px, missing gutters, small tap targets, truncated text, broken rhythm, overflow), turn what is measured into fix stories by component, hand them to auto, and prove each fix with a before/after scorecard.
when_to_use: "Invoked when the user says \"unslop\", \"sweep the UI\", \"is it sloppy\", \"clean up the UI\", \"visual sweep\", before ship on any UI change, or when the Brain dispatches a scheduled per-product sweep."
allowed-tools: Bash, Read, Write, Edit, Grep, Glob, Agent, Task
model: opus
user-invocable: true
argument-hint: "[product dir, or nothing for this repo] [--base http://localhost:PORT]"
---

# Unslop

One word, a whole operation: **sweep, rank, story, fix, re-sweep, compare.** It
is a sibling of `heal`. `heal` sweeps for what an attacker can reach; this sweeps
for what a customer can see.

**Why a skill of its own and not a mode of `design` or `audit`.** `design` makes
one surface and checks that surface. `audit` reads code. This one drives every
route of a running product at 390, 414, 1280 and 2200 wide and at two short phone
heights (390x664, 414x736), opens its menus, measures the rendered page, and
proves a fix moved the numbers. A mode hidden inside another skill would not
fire on "unslop", and the before/after proof is its own procedure.

## The two kinds of finding, kept apart

| | Mechanical | Vision |
|---|---|---|
| What | A measured rule with a threshold, in `layout-checks.js` | A review agent's judgement against a fixed rubric |
| Can fail a gate | Yes (`--strict`) | **Never.** Advisory only |
| Carries | the measured values and the threshold | a confidence 0..1 |
| Becomes a story | Yes | Only when the user or the Brain promotes it |

Vision findings the rules already measured are dropped as duplicates, so the
advisory list holds only what a rule cannot see: hierarchy, copy, empty and
error states, things that read as unfinished.

## The rules and their thresholds

Each threshold is a knob in `DEFAULTS` of `layout-checks.js`, echoed beside every
finding, and overridable on `rendered-layout-gate.js` as `--<name> <n>`.

| Rule | Fires when | Threshold |
|---|---|---|
| `ROW-HEIGHT` | interactive controls in one flex or grid row differ in height (a status chip is not compared) | spread > `rowHeightTolPx` 2 |
| `ROW-CENTER` | their vertical centres differ | spread > `rowCenterTolPx` 2 |
| `ROW-BORDER` | framed controls in the row use different border or ring weights | spread > `rowBorderTolPx` 0.5 |
| `ROW-RADIUS` | non-pill controls use different corner radii | spread > `rowRadiusTolPx` 2 |
| `ROW-PADDING` | text controls inset their labels differently | spread > `rowPaddingTolPx` 4 |
| `GLUED-CONTROLS` | two controls touch and differ in height, frame or fill | gap < `gluedGapPx` 2 |
| `DOUBLE-BORDER` | a frame sits inside another frame on all four sides, or one element has a border and an outer ring | every gap <= `doubleBorderPx` 2 |
| `SHORT-BAR` | a thin painted stripe on a container's top or bottom edge covers most of it but not all | height <= 8, covers >= 50%, misses an edge by > 2 |
| `CUT-BAR` | a page bar (sticky, fixed, or a page-level header or footer) has its own background, border or shadow and ends at a max-width container while the page goes on past both ends in another colour. A bar that neither sticks nor is fixed needs more than a line. Shows only in a window wider than the container: 2200, and 1280 for a narrow one | page goes on > `cutBarMinGapPx` 48 and > 5% of the viewport each side, bar >= `cutBarMinWidthPx` 900, colour differs by >= `cutBarColourTol` 8 of 255 |
| `NO-GUTTER` | text or a control sits too close to the screen edge | < `gutterMinPx` 12, widths <= 767 |
| `TAP-TARGET` | an interactive element (with any positioned pseudo-element) is small | < `tapMinPx` 44 either axis, widths <= 767 |
| `TRUNCATED-TEXT` | an ellipsis, a line clamp or a nowrap clip is hiding content | content exceeds its box by > 1 |
| `RHYTHM` | 3+ repeated sibling blocks are spaced unevenly | spread > `rhythmTolPx` 8 |
| `RAGGED-GROUP` | sibling buttons and links in one flex or grid container wrap onto 2+ lines with unequal line counts, misaligned columns, a boxed control beside an unframed one, or unequal heights | a column edge off by > `groupAlignTolPx` 2, height spread > `rowHeightTolPx` 2 |
| `SLIDER-DRIFT` | a slider or carousel changes its frame size, or moves its previous, next or dot controls, between slides (every slide is activated through its own control) | spread > `sliderDriftTolPx` 1, the slider population printed per width, `--no-sliders` skips it |
| `OVERLAY-UNREACHABLE` | a menu, drawer, sheet or dropdown is opened and its first or last item cannot be scrolled on screen and tapped | cut by > `overlayTolPx` 2, or covered. Triggers, opened and judged panels are printed per viewport, and no panel judged is not a pass. `--no-overlays` skips it |
| `DOC-SCROLL`, `OVERFLOW-CULPRIT`, `CLIPPED-TEXT`, `TEXT-OCCLUDED` | the existing overflow and occlusion checks | see `rendered-layout-gate.js --how` |

Sliders and menus are driven at 390, 414, 1280 and the two short heights. The
2200 window measures the page and skips them, because it shows the same desktop
controls and driving them is most of a capture's time. Swept as the only desktop
width, it drives them too.

Correct shapes that look like defects are exempt and **counted**: a segmented
button group (consistent, or with one selected segment joined by square corners), a pill or avatar (radius), a centred accent
(narrow), a progress fill (track), a horizontal rail, a full-bleed band, a link
inside a sentence, a page bar that is a floating card, a column's or panel's own heading, or carried to the edges by a pseudo-element, a small control wrapped by a 44px label or parent, a
non-interactive chip in a row of controls, text in a closed `<details>`,
text under a short sticky or fixed bar on the viewport bottom of a page that
scrolls, and a wrapped group that is a nav, a run of inline links, a list of
unboxed text links, a one-width stack, or an aligned grid. The only
way to exempt a real element is `data-unslop-ok="CODE ..."` in the product's
source, reviewed like code and counted as `markedOk`. `CUT-BAR` looks
at the screen before it reports a bar, and is silent when the picture goes on
past an end. A bar that ends over a picture or a gradient, was covered, or sits
in a panel that scrolls by itself counts as `barUnseen`, and the report prints
how many there were. A sticky bar with words above it in its own column counts
as a list heading. The rule does not see a `nav` outside a header that does not
stick, one capped row of a header with several, or a line drawn as an inset
shadow. Look at the 2200 screenshot for all of these.

## Run it

Use the product's own worktree, never its live main tree.

1. **Serve it locally.** `git worktree add .claude/worktrees/unslop-<date> -b chore/unslop-<date> origin/main`,
   copy `.env.local` in, link its dependencies (`node "${CLAUDE_PLUGIN_ROOT}/scripts/shared-install.js" link .claude/worktrees/unslop-<date>`, which hardlinks
   the main checkout's node_modules or prints the `npm ci` to run), start the dev server (or a prod build) on a free port.
   **The sweep refuses any base that is not localhost, 127.0.0.1, [::1], *.localhost or *.test**,
   because it may sign in with a test login.
2. **See what it will sweep**, and which test-login variable names exist:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/unslop-sweep.js" routes --root . --sitemap auto --base http://localhost:PORT
   ```
   It reads the Next app router (route groups, locale segments, dynamic routes sampled
   from the sitemap), a sitemap, or `--routes-file`. Dynamic patterns with no sample are
   printed as **unsampled**: say so in the report, never imply they were swept.
3. **Sweep**, signed out, and signed in when a test login exists:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/unslop-sweep.js" sweep --root . --base http://localhost:PORT \
     --sitemap auto --out .claude/reports/unslop/<date>-before --sha "$(git rev-parse --short HEAD)"
   ```
   For the signed-in leg, add `--email-env QA_X_EMAIL --password-env QA_X_PASSWORD` and run it
   under `doppler run --` so the values reach the env and never argv. Use only the product's
   own test accounts, and only on localhost. A product whose sign-in goes to a hosted identity
   provider needs the operator to run this leg: give them the exact command. Values are never
   printed; the report says only whether each name was present.
   Add `--init-storage <json>` (local storage) or `--cookies name=value` to pre-set a stored consent choice, so a banner does not cover
   every screenshot.
4. **Vision pass (advisory).** `unslop-sweep.js vision-pack <out> --max 12`, then spawn one
   `Agent` (opus) with `vision-pack.json` and
   `${CLAUDE_PLUGIN_ROOT}/skills/unslop/references/vision-rubric.md`. It returns findings in the
   rubric's JSON shape. `unslop-sweep.js vision-merge <out> --vision <its json>` drops what the
   rules already measured and keeps the rest as ADVISORY.
5. **Stories.** `unslop-sweep.js stories <out> --prd prd.json` (dry run), then `--write`.
   Findings group by component: anything inside a header, nav or footer landmark is one story
   however many routes show it. Open stories are not added twice.
6. **Fix.** Hand the stories to `auto`. Fix the component, not the page.
7. **Re-sweep against the baseline**, with the same flags plus `--baseline <before out>` so each
   screenshot gets a pixel-diff percentage, then:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/unslop-sweep.js" compare <before out> <after out> [--codes GLUED-CONTROLS] [--routes /app]
   ```
   **A fix counts only when its target count dropped AND no other count rose anywhere**: no
   other rule, no axe violation, on no other route. Verdicts: `COUNTS`, `NO-DROP`,
   `REGRESSED-ELSEWHERE`. Exit 1 unless it counts.
8. **Blind judge panel.** `unslop-sweep.js pairs <before> <after> --pairs <dir>` writes shuffled
   pairs and keeps the key apart. Then:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/judge-panel.js" run <dir> [--reference <approved shots>] [--owner <picks.json>]
   ```
   Three tool-less judges with different lenses answer alone; the majority per pair is scored
   against the key. Exit 0 KEEP, 1 REVERT (no net win, or a regressed capture over
   `--max-loss-share`), 2 could not judge, which is never a pass. Report the win rate, the
   agreement and, when the owner has picked the same pairs, the owner agreement. The panel is a
   ratchet against regressions; until owner agreement is known it is not a measure of taste.
9. **Hill-climb.** For polish beyond the stories, iterate: one change, re-sweep (step 7),
   panel (step 8). Keep the iteration only when compare does not regress and the panel exits 0,
   then make that sweep the new baseline. Otherwise revert it. Stop after two rounds in a row
   with no kept change, and report each round's verdicts.

## Before publish: generic template tells

The rules above measure geometry, so a perfectly aligned page can still be the
template every agent ships. Before any publish of a site build, run the pinned
`impeccable detect` through the probe, against the local base URL or the built
source directory:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/impeccable-probe.js" http://localhost:PORT
```

Exit 0 is clean, 1 is findings (purple gradients, overused fonts, nested cards,
cream palettes, buzzword copy and the rest of its rules) and 2 is indeterminate.
**Exit 2 is never a pass**: npx absent, impeccable failed, output unparseable, or
a directory that held no scannable file. Report it as "not run" and fix the
cause. Findings go into the report beside the mechanical ones and become stories
the same way. A tell the owner keeps on purpose is recorded as a brand rule in
`design-review`, never silenced. Use `design-review` around this sweep for the
full ledger: its `generic-tells` row takes the probe's `--out` artifact, and its
untested rows stay unknown. A zero count here and a positive vision opinion
cannot fill those gaps.

The probe runs only when this step is run. No hook calls it and nothing runs per turn.

## The scorecard

Every capture writes a row to `scorecard.json`: rule hits by rule id, the axe violation count
(when the product has `axe-core` installed; otherwise n/a), the overflow, occlusion and
clipping count, and the pixel-diff percentage against the baseline. An unmeasured value is
null and prints n/a, never 0.

## Report

Routes swept of planned, unsampled patterns, widths, signed-in status, findings by rule
**with the number of captures each rule judged**, the top 10 ranked findings with their
measured values and thresholds, the impeccable probe's exit and findings by rule (or "not
run" with its reason), stories added, the compare table and verdict, the judge
panel's decision, win rate and agreement, and the advisory vision list kept apart.

## Where it is wired

- `ship` Step 1d runs it on any change that touches UI, before deploy. Mechanical findings are
  done-bar item 3 evidence; unmet ones become stories.
- The Brain dispatches it per product on a schedule: `unslop-sweep.js brief --repo <dir> --base <local url> --return <address>`
  writes the brief, and `unattended-worker.js enqueue --without-criteria "<reason>"` queues it (its outputs are dated).
