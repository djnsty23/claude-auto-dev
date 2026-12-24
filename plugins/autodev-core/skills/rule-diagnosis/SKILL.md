---
name: rule-diagnosis
description: "A wrong fix costs one cycle; a wrong diagnosis costs every cycle until someone questions the premise. Reproduce before explaining, suspect the frame before inventing a mechanism, and attribute a failure before repairing it. Load before proposing any cause, fix, or explanation."
when_to_use: "Before stating why something is happening — any cause, fix, or explanation, including one that looks obvious."
user-invocable: true
allowed-tools: Read, Grep, Glob, Bash
---

# Diagnose before you fix

**A wrong fix costs one cycle. A wrong diagnosis costs every cycle until someone
questions the premise.** The usual failure is sound reasoning on an unexamined frame: one
machine, one state, one suite, one shape.

Before you present a cause, confirm sections 1, 3, 4 and 6 every time, and 2, 5 and 7 when
their case occurs.

Open [references/worked-incidents.md](references/worked-incidents.md) when an explanation
feels obvious, or when you need the measured example behind a rule.

## 1. Reproduce it, in the state it actually happens

- Reproduce in the state the user is in, not the state that is convenient.
- Before explaining, ask: can I make it happen on demand? If not, or if you could not
  measure, say so, and say which way you are guessing.

## 2. When two sources disagree, suspect the FRAME before inventing a mechanism

- First suspect that you measured the wrong thing, in the wrong place or at the wrong time.
  Only then consider an exotic mechanism.
- **The tell:** you are constructing an explanation whose job is to make two incompatible
  observations both fit. Stop there and ask what would have to be true for both to be
  ordinary. Do not build a theory that rescues the contradiction.

## 3. Read the actual failure text, never the summary

- Counts, exit codes and status lines are compressions. Open one case by hand and read what
  it actually said.
- The same applies to success. **A status line is a claim, and the artefact is the
  evidence.**

## 4. Ask which artifact ANSWERS the question, before reading one that is near it

Every artifact is authoritative about one layer and silent about the others. Make the
evidence answer the layer you claim: code and config for implementation, the target
artifact and observed behavior for live state.

A migration, a code comment, a PR body and a memory file record what was true WHEN THEY
WERE WRITTEN. `AGENTS.md`, `CLAUDE.md` and `README` govern repository conventions, but they
drift too and do not prove installed or deployed state. Guidance and history alone never
prove a capability is active.

For "is this built, and how does it work today", read the repo's guidance to locate the
intended implementation. Then inspect current code, the activating configuration and a
direct behavior or readback on the relevant revision and target.

| the question | what answers it | what merely mentions it |
|---|---|---|
| is this capability live? | target identity, active configuration and a successful real invocation tied to the deployed artifact | docs, a migration header, a TODO, a memory file |
| which backend does it use? | the config the running code reads | a credentials map, which is authoritative about credentials and silent about consumers |
| did this land? | target branch ancestry for integration; installed/deployed artifact readback for release | commit message, PR status alone, a doc saying "planned" |

- **If no primary source is in your evidence list, you have not checked yet.**
- Check hardest before acting on "not done yet". A stale one sends someone to redo finished
  work, and nothing signals the mistake.

### Same rule for WHO said or did something: cite the message, never recall it

- Before any claim about who said or did something, including a third party, open the
  message and cite it. That covers "you said X" and "that was you". Having it in context is
  not having read it.
- Before accepting "you said X" about yourself, open it too.
- Do not assume peer identity is evident from a message. Two sessions can present as the
  same role.

## 5. Attribute before you repair

- When something goes red after a change, establish *whose* change before fixing or
  reverting. Fixing immediately destroys the evidence.
- **Bisect one step before theorising.** `HEAD~1` in a worktree, or the same command in the
  state before the change, is usually enough.

## 6. Say what would change your mind

- Write the disconfirming observation down *before* you go looking. A diagnosis with no
  stated falsifier is a belief.
- Ask "if this were true, what else would be true?" and check that.

## 7. A gate is what you add when diagnosis failed

**Diagnose the class first. Add a gate only when it recurs, or when the cost of missing it
once is unacceptable.** Ask, in order:

1. Was this a one-off frame error, or a class this codebase keeps producing?
2. Would a correct diagnosis have prevented it, without any new machinery?
3. If a gate is genuinely warranted, does an existing one already cover it?

If you still propose a gate, say why diagnosis alone will not hold. **Fewer gates, better
diagnosed, beats more gates.**
