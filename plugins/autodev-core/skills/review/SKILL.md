---
name: review
description: Review changed code for correctness and quality, then apply the project-specific checks Claude Code's built-in reviewer does not know about.
when_to_use: "Invoked when the user says \"review\", \"check this\", \"review the diff\", or before shipping a change."
allowed-tools: Bash, Read, Grep, Glob, Task
model: sonnet
user-invocable: true
argument-hint: "[quick|deep]"
---

# Review

Use the host’s code review capability when available. Inspect the installed
command/tool and its supported arguments; do not infer effort flags or cloud
behavior from a skill example. If unavailable, perform the review directly and
state which reviewer ran. For CLI review channels load `docs/codex-channels.md`
when present. Existing authorization applies; an unavailable preferred reviewer
does not prevent local review.

## A pull request: autoreview first

When the change is an open pull request, load `autoreview` and run it before
anything below. It sends the diff to a cheap reviewer, writes the review
receipt `merge-lock.js` requires, and escalates only what it cannot settle.
Do not start with the expensive reviewer: a green cheap pass costs a fraction
of an opus read, and an escalation tells you exactly what the cheap pass could
not decide.

- approve: the receipt is the review. Add the project-specific delta below only
  for what the cheap prompt cannot see (a rendered surface, a redesign).
- request_changes: fix, then run it again on the new head.
- escalate, or a money, auth or migration diff: use the opus `code-reviewer`
  agent, and the two independent passes described below. `autoreview` Step 4
  says how its escalation receipt is saved.

For a local diff with no pull request there is no receipt to write, so review
directly as below.

## An adversarial pass: `cheap-review.js attack`, not opus subagents

When a change needs someone to attack it, run the attacker on the Gemini plan
instead of spawning opus subagents for the job:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/cheap-review.js" attack --repo OWNER/NAME --pr N \
  --head <sha> --repo-dir . --out .claude/reports/attack-<pr>.json
```

It uses the same reviewer, sandbox, secret scan and size caps as the review
receipt, with a prompt that assumes the PR is broken. It writes a claims file:
each claim names the input or state, the wrong result, a severity and the
quoted diff line, plus `quote_in_diff`. Exit 0 means the attacker answered, 3
that it did not.

**Every claim is an unverified lead.** On 2026-12-08 this attack prompt caught
13 of 15 planted defects, against 7 for opus, but it raised a false P0 or P1 on
every fixed twin it was shown. That study took one `why` per finding, so the
figures are for that answer format. Read each claim against the code, reproduce
the ones that survive, and drop the rest. A claim whose quote is no added or
context line of the diff (`quote_in_diff: false`) starts out suspect, and
`true` proves only that the line exists. An attacker that escalates with no
claim is a failed run, exit 3, not a clean diff.

The claims file is advisory. `merge-lock.js` refuses it as a review receipt and
as an escalation receipt, so it never approves or blocks a merge. Opus stays
the escalation reviewer: an `escalate` receipt, or a money, auth or migration
diff, still goes to the opus `code-reviewer` agent as above.

Review correctness, edge cases, error handling, data boundaries, reuse and
simplification. The project-specific checks below supplement that review.

## Before a release: review twice, independently

**Independent passes can find different defects.** In one measurement on
2026-08-17: two reviewers were given a byte-identical prompt over the same two
files, and both ran the same model. They converged on about six findings — and
each surfaced about six more the other missed entirely. One caught a
`git rev-parse HEAD^` that silently returned HEAD's own sha because `execSync`
routes through `cmd.exe`, where `^` is the escape character. The other caught two
live instructions in shipped skills that contradicted a rule in the same plugin.
Neither pass was worse; their overlap was simply partial.

For a risky release, use **two independent passes** where capability and budget
allow. Load `rule-agent-concurrency` before dispatching; use supported tools and
sequential passes if independent agents are unavailable. Record that limitation:

- Identical prompt, both read the files themselves. Do not hand the second pass
  the first one's findings — priming collapses the independence that produces the
  extra yield.
- Merge and de-duplicate afterwards, then check each surviving finding against the
  code before acting on it. Extra passes can add false positives too.
- **Ask each pass to state what it checked and found clean**, not only what it
  found. The categories one pass declares empty are where the other's unique
  findings tend to land.

Do **not** do this for routine edits. It doubles review cost for a yield that only
matters when a mistake ships — pre-release, a risky migration, anything touching
money, auth, or data you cannot re-derive. For a one-line change, one pass is the
right amount of review.

## Then check the project-specific delta

**Read `.claude/project-rules.md` first if it exists** — it was measured from
this codebase and outranks both the list below and the `standards` skill. A rule
listed there as "Undecided" must not be flagged in either direction. If it does
not exist, suggest `setup-project` (its conventions step) once, then continue with the defaults below.

Work through these against the changed files and affected callers/contracts;
keep the review tied to the change’s reachable behavior.

### 1. prd.json alignment
If a `prd.json` story covers this change, does the diff actually satisfy its
acceptance criteria — or only the easy half? Flag partial completion explicitly
rather than marking the story done.

### 2. Design tokens
No hardcoded colors. Semantic tokens only (`text-foreground`, `bg-background`),
with the one exception the `rule-design-system` skill documents for dynamic
gradient surfaces. This is a project convention, not a general rule, so a
general-purpose reviewer will not flag it.

### 3. UI states
Every component that fetches handles all four: `loading → error → empty →
content`. A component that renders only the happy path is incomplete here even
when it compiles.

### 4. Verification actually ran
Cross-check against `rule-verification`: an API change needs a real curl with
real params and expected status/body/side effects, a UI change needs the
affected user flow and states in a browser, and a bulk change needs an enumerated
search proving the old behavior is gone. Check the tested revision/environment
and preserve failures or gaps; an unrelated green run is not current proof. "Types pass" is not
verification for any of those.

### 5. Supabase specifics (if the diff touches the database)
RLS policies enforce the intended access matrix. Secrets remain in trusted
server runtimes, never client-reachable code. For deployment scope, verify the
deployed revision and exercise affected functions after deploy. Defer to the `supabase` skill
for the details.

### 6. A redesign kept what production has
A UI change that restructures pages (a redesign, a new layout, a framework
move) is otherwise graded only against itself. Before merging one, compare its
preview with production:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/parity-capture.js" \
  --baseline https://example.com --candidate https://preview.example.com \
  --harvest-baseline base.json --harvest-candidate cand.json --intent intent.json
```

It reports, route by route, what the candidate lost or changed: MISSING or
redirected routes, SEO fields, JSON-LD types, links, CTAs, forms and text, each
classed `replaced`, `intentional`, `lost` or `unclear`. Exit 1 blocks. Exit 2
means something was not measured, which is never a pass. The population line
names every route it compared. Read it before trusting a clean result. A
preview behind deployment protection answers 401 or 403 at `/`, and the run
then stops at exit 2 with a `candidate-protected` line: point `--candidate` at
an unprotected preview or a local server.

The harvest files hold what each page rendered. Print the probe with
`--print-probe`, then for each route in the population line, on each side:
open the page in the browser pane, evaluate the printed expression with the
pane's JavaScript tool (`javascript_tool`), and append the returned object to
that side's JSON array. Without both harvests, the rendered fields stay
UNVERIFIED. The intent file lists removals the author meant:
`{"removedRoutes": [], "removedHrefs": [], "textPatterns": [], "changedFields": []}`.

## Reporting

Report the built-in reviewer's findings and yours as one list, most severe
first. Do not repeat a finding the built-in reviewer already made — add to it.

If the delta above turns up nothing, say so in one line. A review that
manufactures findings to look thorough is worse than a short one.

## Feeding the learning loop

**Threshold — a reproduced failure recurring in separate changes suggests a
class.** Two reviewers reporting the same instance is one observation, not
recurrence. Distinguish independently confirmed incidents from duplicate reports.

When that happens, add the class to `.claude/project-rules.md` under
`## What this project keeps getting wrong` with its count, rather than writing
the comment a third time. `review` and `audit` both read that file, so a class
recorded once is checked on everything after it — which is the difference between
reviewing and teaching.

## Requirement handoff

For a PRD story or mission result, load core's `references/requirements.md` and
read canonical acceptance, verification obligations and pinned spec content.
Compare the current requirements with the admitted snapshot before using its
evidence. Report stale or missing criteria explicitly; a passed test, received
envelope or old spec hash cannot close a revised story. Review affected scope
without discarding unrelated completed work.
