---
name: rule-local-first
description: "Verification happens on this machine, in a browser you drive, before anything is pushed. Covers the local gate, the batched publish cadence, why GitHub Actions is not the gate, and why a restored browser session fakes a pass. Load before verifying, before pushing, and before any visual check."
when_to_use: "Before verifying, pushing, or calling any work done."
user-invocable: false
allowed-tools: Read, Grep, Glob, Bash, mcp__Claude_Browser__*
paths:
  - "**/*.workflow.js"
  - "**/.claude/launch.json"
  - "**/PUBLISH-QUEUE.md"
---

# Verify locally, then verify the requested delivery boundary

Run the relevant checks against the candidate on an identified environment.
A remote CI result complements the local evidence when the project uses CI; it
does not replace observing the behavior the user requested. Likewise, local
success alone does not establish that a later deployed artifact works.

The current request and project policy determine publication, CI and batching.
Read [historical notes](references/history-2026-09-09.md) only for earlier
incidents. Their operator quotes, disabled schedulers and host-specific tool
limits are not a present grant, prohibition or capability inventory.

## Execute the actual gate

Discover the project's package manager and real gate command. Use its full
verification chain, preserving each process's exit status and complete failure
output. If there is no aggregate gate, run and record the necessary commands
explicitly; use `setup-project` (its gate-file step) to consolidate them when that change is in scope.
Do not assume every repository uses npm, typecheck or a particular script name.

For final delivery, commit the owned changes and run the full gate on that exact
clean candidate. Do not edit tracked files while a mutation/check suite is
running. A later edit or base integration invalidates the earlier full-candidate
result. If a chained stage fails, name the stages that did not run and execute
them separately when useful; their results do not turn the failed chain green.

**Never delete a Next.js `.next` folder as hygiene before a build or gate, or brief a worker to.** `next build` rewrites it, and a host permission layer can refuse `rm -rf .next`, so the step costs a retry. When stale output really breaks a run, regenerate instead. Starting the dev server on the branch for a few seconds rewrites `.next/dev/types`. For a clean build, use a fresh `git worktree add` or a `git archive` copy of the commit, which has no `.next`, then give it dependencies and any `.env.local` it needs before building.

On a machine where several sessions share one full-gate lock, queue for it
rather than polling it. A gate that takes the lock itself through this queue
(autodev's own `npm run gate -- --here` does) needs nothing more: run it. For any other
gate, run the wait, the gate and the release in ONE script, so the pid the lock
names lives until the release:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/full-gate-queue.js" wait --pid "$PID" --what "<branch, head, worktree>" || exit $?
AUTODEV_GATE_LOCK=0 npm run gate; code=$?
node "${CLAUDE_PLUGIN_ROOT}/scripts/full-gate-queue.js" release --pid "$PID"
```

Only the ticket at the front may take the lock, and a release hands the lock
straight to it, so the queue decides and poll timing does not. Product gates
are served first and harness gates after them, first come within each class.
A gate defaults to product, and a harness or tooling repo passes `--class harness`
(autodev's own gate does). Harness gates never hold more than lanes minus one
lanes when there are two or more, and nobody is preempted. Running the
gate's steps one by one is still a full gate and still queues. A machine that
allows more than one gate at a time sets its lane count once with `lanes N`;
every waiter then takes whichever lane frees first. `status` shows each lane's
holder and queue. Where the lane hours went is `node
"${CLAUDE_PLUGIN_ROOT}/scripts/gate-cost.js" --days 7`: gates, median and p90
hold, lane hours and re-runs of one head, per project, read from the release
records beside the lock.

A gate that ran instead as a GitHub Actions dispatch, where the operator allows
one, is bound to its run: pass `--gate-run OWNER/NAME#<run id>` with its
downloaded receipt to `merge-lock.js`, which refuses that receipt without it.

## The fast lane for a small candidate

Where the operator's policy grants a fast lane, a candidate that is small and
touches nothing sensitive runs lint, typecheck, test and build on the rebased
tree instead of the full gate, with no queue. `fast-lane.js` decides it from
the diff against the base, refuses with its reasons otherwise, and writes the
receipt that `merge-lock.js` accepts:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/fast-lane.js" classify --repo-dir . --head "$(git rev-parse HEAD)"
node "${CLAUDE_PLUGIN_ROOT}/scripts/fast-lane.js" run --repo-dir . --head "$(git rev-parse HEAD)" --out "${TMPDIR:-/tmp}/fast-lane.json"
node "${CLAUDE_PLUGIN_ROOT}/scripts/cheap-review.js" review --repo OWNER/NAME --pr N --head "$(git rev-parse HEAD)" --repo-dir . --out "${TMPDIR:-/tmp}/review.json"
node "${CLAUDE_PLUGIN_ROOT}/scripts/merge-lock.js" merge --repo OWNER/NAME --pr N --head "$(git rev-parse HEAD)" --fast-lane-receipt "${TMPDIR:-/tmp}/fast-lane.json" --review-receipt "${TMPDIR:-/tmp}/review.json"
```

Write the receipt outside the checkout, or `run` refuses the next candidate as
dirty. The limit and the sensitive patterns live in `fast-lane.js --help`. A
product tightens them with an `autodevFastLane` key in its package.json, read
at the base, so a candidate cannot loosen its own bar. Merge-lock classifies
GitHub's diff again under the lock. An ineligible verdict means the full gate,
not a retry.

A product with a preview-only surface (an unlisted, noindex page under one
route folder) can add `"previewPaths": ["app/(preview)/offer/**"]` and an
optional `"previewTest": "<script>"` to the same key at the base. A diff of any
size whose every path matches a glob, with no sensitive path, is then eligible
as profile "preview": it runs typecheck, build and the previewTest script, and
the receipt says `"profile": "preview"`. Merge-lock refuses that receipt when
GitHub's diff has a path outside previewPaths. A previewPaths added only in the
candidate does nothing: the base decides.

## Launch an owned candidate

For UI work, use the host's available supervised preview/browser capability.
When `preview_start` exists, inspect the launch configuration and its working
directory. Otherwise use a supported owned server process with recorded PID,
cwd, port and cleanup. A Bash background process is acceptable only when its
lifecycle is actually managed.

Confirm the server serves this repository and candidate before testing it.
An HTTP response on the first open port proves reachability only. Read back a
build marker or another verifiable candidate identity. A production URL without
matching deployment identity is evidence about production, not a local change.
Stop only processes this task owns.

## Exercise the real flow

Use the current browser driver's actual API. Record a nonzero viewport and the
dimensions relevant to the surface, then interact through the rendered controls.
Inspect console/network errors and relevant persisted state. Capture useful
screenshots for visual changes. An unavailable browser or screenshot capability
is an explicit verification gap, not a reason to substitute a source read and
claim a visual pass.

Admin/internal UI has users too. Verify its affected workflows and permission
states. Server-only changes need their real API/data boundary checks; they do
not automatically need a browser.

Check the effective interaction region, including pseudo-elements and overlays,
before interpreting a small element rectangle as a broken touch target. Record
the tested population and representative behavior, not a bare count.

## Establish the intended user state

Use an owned test profile/account or supported isolated context for first-contact
flows such as signup, consent, onboarding and sign-in. Verify that the required
state is fresh. Clearing JavaScript-visible cookies does not prove an HttpOnly
session or another origin was cleared.

Do not reset a shared personal browser profile incidentally. Reuse an existing
authorized session for ordinary feature checks when appropriate; disclose the
state. Suppress onboarding only when it is deliberately outside the scenario,
and verify onboarding separately when it is part of acceptance.

## Publish within the existing mandate

Default to a verified local commit unless the current request/project mandate
includes publication. Preserve a still-valid grant across turns; do not ask
again merely because a skill boundary or turn changed. A queue age or historical
operator quote does not authorize a new destination or effect.

Resolve whether push/merge triggers deployment before acting. Follow `ship` for
the intended release, with fresh whole-batch evidence, deployed artifact
identity, relevant live flow and recovery. Keep the shared publish queue in
tracked `PUBLISH-QUEUE.md` when the project uses it. A configured batching policy
does not imply an empty queue should publish.

A backup mirror is a separate authorized scope, not a universal exception that
lets any repository push. Read its actual configuration and result before
claiming an automatic backup exists.
