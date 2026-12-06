# Routines across desktop accounts

The app stores scheduled tasks per account, so a second account starts without the
fleet's routines. One manifest, `~/.claude/autodev/routines.manifest.json`, is the source.
Run this at session start on whichever account is signed in.

1. Call `list_scheduled_tasks` (scheduled-tasks server) and save its JSON array unchanged to a
   scratch file.
2. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/routine-sync.js" --live <file> --manifest
   ~/.claude/autodev/routines.manifest.json`. Add `--model <id>` to limit the scope, and
   `--include-manual` to count routines with no schedule. Exit 0: stop here. Exit 2: fix the
   input, apply nothing.
3. On exit 1, apply each entry of `actions` with the scheduled-tasks tools:
   - `create`: pass `taskId`, `title`, `prompt`, `model` and, when present, `cronExpression`.
     With `thenPause`, pass no schedule and set `enabled: false` straight after. Then add
     `recordAltId` to the routine's `altIds` in the manifest.
   - `update`: send only the fields in `set`.
   - `pause`: set `enabled: false`, and nothing else.
4. List again and rerun the script on the new dump. Report what is left.

Rules:
- A routine that spends money, contacts a person or captures a person's messages carries
  `ownerConfirm: true` in the manifest. It is created paused and the owner switches it on.
- Never switch a routine on, delete one or edit its prompt file here. Entries under `owner`
  go to the owner.
- When the owner pauses a routine, set `enabled: false` and a `pausedReason` in the manifest
  in the same session. Otherwise the other account keeps running it.
- Two accounts share one prompt file, not one switch. Pausing on one account leaves the
  other running until its own next sync, and two accounts open at once both run a routine.
- Setting a schedule on a paused task switches it on. Pause last, then list to confirm.
