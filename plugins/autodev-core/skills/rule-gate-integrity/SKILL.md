---
name: rule-gate-integrity
description: "Ways a gate or test proves nothing while looking decisive: grading a copy of itself, passing on emptiness, a canary firing for the wrong reason, a summary read as a verdict, a probe pointed at the wrong invocation. Load before writing a gate, a mutation harness, or any check guarding generated output."
when_to_use: "Before writing a gate, test, detector or harness — again when one reports green, and again when a mutation makes one go red."
user-invocable: false
allowed-tools: Read, Grep, Glob, Bash
paths:
  - "**/check-*.js"
  - "**/find-*.js"
  - "**/test-*.js"
  - "**/preflight*.js"
---

# A gate that cannot fail is not a gate

A gate can print a **green result that means nothing**, invisible from the summary line. A
red suite proves a canary only when the assertion you predicted is the one that went red.
Output read through a pipe can be truncated while the exit code is 0. A relational property
(equal, aligned, unique) is decided by comparing items, never by passing each one.

Work through the sections in order when writing a gate. Before shipping one, go through
every rule here again and confirm it against evidence you read: these rules are the ship
checklist.

Open [references/worked-incidents.md](references/worked-incidents.md) when a rule looks
unnecessary for your case, or when you need the measured example behind sections 1 to 6,
9 or 10.

## 1. Run the real thing. Never grade a copy.

- Run the real implementation, not a reconstruction. For generated output, run the real
  generator in `--check` and read its exit code. Do not assemble the output you expect
  and diff that.
- A test imports the real function. If speed is the reason for a copy, make the slow part
  injectable through an optional parameter that production never passes.
- Snapshot what was **on disk** before any regeneration runs. A gate that regenerates and
  then reads compares the generator with itself.

## 2. Assert a population floor

- Every check over a collection asserts a floor separately from the comparison.
  Generator: at least N tokens, N shells, N themes. Parity check: both sets non-empty,
  and the same keys. Scan: at least one file was actually scanned.
- Print the verdict after the work, with the count actually read, and give zero its own
  branch: `read 0 files, so nothing was checked`.
- A suite whose subject is stubbed to nothing still exits 0, so "the suite passes" proves
  nothing about the stub.
- Zero findings can be valid. Zero execution cannot prove coverage. Establish the expected
  population from independent inputs, fail on missing expected input or coverage, and
  distinguish an intentionally empty workload from missing, unreadable or wrongly filtered
  input. Do not invent work merely to satisfy a floor.

## 3. A canary must fire, and fire for the RIGHT reason

Confirm all of these for every deliberate breakage:

1. **It fired at all.** If a canary reports an assertion vacuous, suspect the mutation
   first: one that matches nothing proves nothing.
2. **It fired for the reason you think.** A mutation that breaks the file makes every test
   throw, and an anchor that matches in two places hits the wrong code. Run **one** case by
   hand and read the actual assertion text.
3. **It has DIFFERENT PROVENANCE from the check it validates.** Ask what single edit makes
   both the check and the canary weaker at once. If one exists, the canary is decorative:
   pin it to a hardcoded literal, an expected array or a fixture written by hand. Prove
   vacuity by deleting from the subject, not by reading.
4. **THAT assertion went red**, not merely the suite. Predict the assertion by name before
   running, then diff the set of failing assertion names against the prediction. A name you
   did not predict means the mutation hit the wrong code, or another assertion does the
   work you credited to yours. Where paths are paired
   (include/exclude, allowlist/denylist, fast path/fallback), mutate the one that protects
   the invariant.

A mutant written to match the detector's own pattern verifies the wiring, not the
coverage. Also test cases that pattern cannot represent.

Check fixture context as well as contents. Verify `git rev-parse --show-toplevel` in both
the positive Git fixture and the intended non-Git fixture, and require failure in the
latter. Use an OS temporary root outside the checkout when ancestor discovery is part of
the behavior.

## 4. Never read a summary line as a verdict

- Counts are not findings. Open the members before reporting any count.
- An assertion that something is NOT reported passes when the fixture never reached the
  code. Confirm that every negative assertion reaches the code it denies.

## 5. Exit on what you print

- The exit code depends on every finding the gate prints, and every declared violation is
  counted in a total. Printing a warning and returning 0 is not a gate.
- If the CLI is how the gate is consumed, a canary must **spawn it** and assert the status.
  No in-process test can see an exit code.
- Assert complete output through the transport the caller uses: compare a substantial known
  payload byte for byte through a pipe and a file control. A passing file redirect or
  another platform does not prove a pipe drained.
- Prefer `process.exitCode` and natural completion. An immediate `process.exit()` can
  discard pending writes while returning 0, and a callback for one write does not establish
  that unrelated pending work finished.

## 6. A gate must not rewrite what it grades

- Running it leaves the tree and the fixtures unchanged. Snapshot the state it may read but
  not modify, then compare after, as `tree-inert` in `tooling/test-all.js` does. Compare
  before against after, not "is it clean": a tree is legitimately dirty during work.
- Verify that check by reintroducing the defect with real state present. It passes on
  emptiness.
- Declare how a script wants to be driven. Do not assume a bare invocation is safe.

## 7. Measure precision on the real corpus before wiring anything

Load [references/corpus-precision.md](references/corpus-precision.md) before wiring a new gate or detector: a passing selftest is not precision, so triage its first corpus run by hand and write the precision down, and prove every suppressor by watching it fire on one input, not by how often it fired.

## 8. A probe is bound to the command form it was measured on

Load [references/probe-command-form.md](references/probe-command-form.md) when a probe reads a command's exit code or output: measure it against the exact invocation the gate runs, pin the invocation and the probe on the same line, and re-measure when either moves.

## 9. Sample the input before you build the reader

- **Before writing a reader, run its extraction over the real corpus and print what it
  found, with a known-positive control beside it.** A gate keyed on a shape that is not
  there never fires and reads as an all-clear. Without the control, "zero" is a claim about
  the probe, not the corpus.
- **When the extraction returns nothing, do not soften the key until something matches.**
  Ask what the input actually contains and whether a different question is the useful one.
- "This cannot be built as specified, here is the measurement" is the deliverable. Do not
  build it anyway. If you key on something else, the header says which question it answers
  and does not carry the original name.

## 10. A floor is a property of one item. "Complete" is a property of a set.

Sort your assertions by how many items you must look at to decide them:

| shape | decidable from | examples |
|---|---|---|
| floor, ceiling, format | ONE item | `>= 44px`, has a condition clause, declares `allowed-tools` |
| absence | the whole page, as one fact | no horizontal scroll, no console error |
| **relational** | **two or more items, compared** | equal, aligned, unique, distinct, the last row is full, no two collide |

- The first two rows can never fail on the third, and adding routes never closes that gap.
  Decide every relational property by comparing items, not by passing each one.
- Read the existing suite before writing the check.
- Where you can, make the relation a shared constant, so a typecheck decides it and no gate
  is needed.
- Name the property, then the set it ranges over, then print that set's size beside the
  verdict. Print the pair that failed, not only a count. Refuse to report a pass on an
  empty set.
- In layout checks, measure the thing that is DRAWN, not the grid cell: descend to the lone
  element child and compare only painted elements.
- Expect the first run to find things outside the case that prompted it. Triage by hand
  rather than tuning until quiet. Mark a legitimate instance at the source with an
  attribute, not in an allowlist keyed on a selector that will drift.
- For skill descriptions, `check-skill-triggers.js` scores each one alone and cannot see two
  that collide. Read the actual results and triage reasons of `check-skill-collisions.js`:
  lexical overlap is a review signal, not proof of ambiguity, and a lexical pass is not an
  observed dispatch outcome.

## 11. A control must not share a mechanism with its subject

Load [references/controls-and-selftests.md](references/controls-and-selftests.md) when writing a completeness control: a control that asks the subject's own mechanism inherits its blind spot, so use a different mechanism and measure the positive half.

## 12. Asserting that a control EXISTS is not running it

Load [references/controls-and-selftests.md](references/controls-and-selftests.md) when a gate ships a selftest: name the command that executes it, because a test that greps the source for the selftest detects deletion and is blind to breakage.

## 13. Bind evidence to the candidate and transition

- Capture the prior deployed artifact before changing the target. A baseline read after
  promotion can equal the candidate and erase the entire verification set.
- Freeze baseline and candidate identities, derive expected members independently, and
  require fresh evidence when either identity or the acceptance contract changes.
- A ledger rewrite must not transfer old checkmarks to a new candidate. Deleting an
  expected row cannot turn missing verification into completion.
- Exercise those transitions with controls, not just an unchanged happy-path ledger.

## 14. Redact BEFORE you transform, and search for the TRANSFORMED value

Load [references/redaction-before-transform.md](references/redaction-before-transform.md) when a gate, collector or detector handles secrets: scrub values where they enter the record, before any transform that rewrites them, search every transformed form, and confirm a clean result by a positive marker, not by the absence of a match. The canary carries every shape the transforms can alter, and you watched it fire.
