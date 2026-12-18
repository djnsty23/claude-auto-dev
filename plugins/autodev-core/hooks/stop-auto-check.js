#!/usr/bin/env node
// Stop hook — keeps `auto` running until the sprint is genuinely finished.
//
// This hook can BLOCK the end of a turn, so every path below must be able to
// reach `approve`. The escape hatches, in order: an explicit auto-exit signal,
// a stale flag (>2h), an unparseable prd.json, a missing prd.json, and the
// one-shot idle marker. tooling/test-stop-auto-check.js covers all of them.
// A mission queue (scripts/mission-queue.js) holds a turn the same way for work
// outside prd.json, and releases after three stops with no change to it.
//
// THIS HOOK'S OWN CEILING: three blocked stops with no progress. A stop that
// arrives with `stop_hook_active` set, while the story `passes` fingerprint and
// the git HEAD of cwd are unchanged since the last block, counts one more. The
// third such stop approves with one stderr line saying why (noProgressRelease),
// so at most three blocks run back to back. Any change to either resets the
// count, so a working auto loop runs on. A stop without `stop_hook_active`
// never releases: it starts a fresh count.
// `[measured 2026-12-18]` without it, a session in auto mode was blocked nine
// times running and its turn ended only on the harness cap below.
//
// TWO WAYS A TURN CAN END THAT THIS FILE DOES NOT CONTROL, both enforced by the
// harness rather than by any path below:
//
//   1. Eight consecutive blocks. Claude Code 2.1.143 ends the turn with a
//      warning after eight, overridable with CLAUDE_CODE_STOP_HOOK_BLOCK_CAP.
//      The no-progress release above fires first. The cap stays the backstop
//      for a loop that keeps changing the fingerprint without finishing, and
//      its warning reads like the sprint finished rather than like a cap being
//      hit. Do not raise that cap from a shipped settings.json: it is the
//      backstop against a runaway Stop hook, and this is a public plugin.
//
//   2. An API error (rate limit, auth failure, overload). The turn then ends
//      through StopFailure and this hook never runs at all, so none of the
//      escape hatches above are consulted and the auto-active flag survives.
//      stop-failure-note.js records that case; the 2h stale-flag path below is
//      what eventually clears it.

const fs = require('fs');
const path = require('path');

// A carried-forward options-protocol item, if the transcript shows one. It rides
// on whatever decision this hook was already going to emit, rather than as a
// second Stop hook: `systemMessage` carries no decision, so it cannot fight
// stop-auto-check's approve/block, and there is no extra process.
//
// Only the EXACT finding is surfaced here - an item selected in two separate
// panels, which is proof it was re-offered. The advisory queue print stays on
// the commit path. A Stop hook fires far more often than a commit does, and a
// check that speaks every turn is one that gets ignored.
//
// Each note is `{ key, text }`. A keyed note reaches the model once per session
// (see forModel); a null key goes every time, for a note whose own path is
// already bounded.
const carry = [];
// This session's ledger of keyed notes the model has been handed. Set once the
// cwd and session are known; while null, no keyed note reaches the model.
let notesLedger = null;
// The project's `.claude/`, where ledgers lived before ledgerPath(). Swept of
// them on a session's first write.
let legacyLedgerDir = null;

// The ledger lives in the active profile's state, never in the project tree.
// Until 2026-09-29 it was `<cwd>/.claude/stop-notes.<session>`: an untracked
// file in every repo the plugin ran in, which dirtied the user's tree and made
// this repo's own gate exit 2 at check:suites, a step that refuses a dirty tree.
// Keyed on the session AND the project, because the nudge's key is the same
// text in every repo: one session moving between two repos gets each nudge once.
function ledgerPath(cwd, sid) {
    const { configDir } = require(path.join(__dirname, '..', 'scripts', 'claude-paths.js'));
    let where = path.resolve(cwd);
    if (process.platform === 'win32') where = where.toLowerCase();
    const project = require('crypto').createHash('sha256').update(where).digest('hex').slice(0, 12);
    return path.join(configDir(), 'autodev', 'stop-notes', sid + '.' + project + '.json');
}

// The note is FOR THE MODEL: it names work to pick up. `systemMessage` reaches
// only the operator's screen, so until 2026-09-23 no session ever read the
// nudge it was written for. It now also rides where the model reads: the
// reason on a block, Stop `additionalContext` on an approve. The operator copy
// stays on every stop, so what the operator sees did not change.
function decide(o) {
    if (carry.length) {
        const text = carry.map((c) => c.text).join('\n');
        o.systemMessage = text;
        if (o.decision === 'block') o.reason = o.reason + '\n\n' + text;
        else {
            const fresh = forModel(carry);
            if (fresh.length) o.hookSpecificOutput = { hookEventName: 'Stop', additionalContext: fresh.join('\n') };
        }
    }
    console.log(JSON.stringify(o));
    process.exit(0);
}

// ONE WAKE PER NOTE PER SESSION. Stop `additionalContext` is not a quiet
// channel: the harness continues the conversation so the model can act on it
// (hooks reference, "Add context for Claude"). `systemMessage` is display only
// and starts nothing. So a note sent on EVERY approve is a loop: the model
// answers in one line, the turn ends, this hook fires again with the same note.
// `[measured 2026-09-24]` a session outside auto, waiting on a background task
// in a repo with 9 actionable stories, spent about 40 full model calls on
// one-line "Waiting on run N" turns that way.
//
// A ledger that cannot be read or written sends no keyed note to the model:
// a missed nudge costs one line, a missed guard costs a model call per stop.
const LEDGER_MAX_AGE_MS = 7 * 86400000;

function forModel(notes) {
    const unkeyed = notes.filter((n) => n.key === null).map((n) => n.text);
    let sent = null;
    if (notesLedger) {
        try {
            sent = JSON.parse(fs.readFileSync(notesLedger, 'utf8'));
            if (!Array.isArray(sent)) sent = null;
        } catch (e) { sent = e && e.code === 'ENOENT' ? [] : null; }
    }
    if (!sent) return unkeyed;

    const crypto = require('crypto');
    const out = [];
    const added = [];
    for (const n of notes) {
        if (n.key === null) { out.push(n.text); continue; }
        const h = crypto.createHash('sha256').update(n.key).digest('hex').slice(0, 16);
        if (sent.includes(h) || added.includes(h)) continue;
        added.push(h);
        out.push(n.text);
    }
    if (!added.length) return out;
    try {
        fs.mkdirSync(path.dirname(notesLedger), { recursive: true });
        fs.writeFileSync(notesLedger, JSON.stringify(sent.concat(added)));
    } catch { return unkeyed; }
    // One ledger per session and project, so they accumulate. Sweep old ones
    // once, on the session's first write, and remove any this project still
    // holds from before ledgerPath(): only this hook ever wrote that name.
    if (!sent.length) {
        try {
            const dir = path.dirname(notesLedger);
            for (const name of fs.readdirSync(dir)) {
                if (!name.endsWith('.json')) continue;
                const p = path.join(dir, name);
                if (p !== notesLedger && Date.now() - fs.statSync(p).mtimeMs > LEDGER_MAX_AGE_MS) fs.unlinkSync(p);
            }
        } catch { /* a sweep must never strand a turn */ }
        try {
            for (const name of fs.readdirSync(legacyLedgerDir)) {
                if (!name.startsWith('stop-notes.')) continue;
                try { fs.unlinkSync(path.join(legacyLedgerDir, name)); } catch { /* a directory, or already gone */ }
            }
        } catch { /* no .claude here */ }
    }
    return out;
}

function approve() {
    decide({ decision: 'approve' });
}

function block(reason) {
    decide({ decision: 'block', reason });
}

// A pending story untouched for this long is not active work.
const STALE_DAYS = 30;
// Past this, the cache describes a repo that has moved on. Fail open — skip
// nothing — rather than set aside a story on a month-old measurement.
const CACHE_MAX_AGE_DAYS = 14;

// Which of these story ids the nightly drift-audit measured as long-untouched.
// Every failure path here returns an empty list, so a missing, stale, or
// corrupt cache can only make auto do MORE work, never less.
// One line naming the next story an agent could act on, or null. Read from the
// WORKING COPY on purpose: this is the repo the session is sitting in, and the
// question is "does the thing beside you have work", not "what does the trunk
// say". Every failure path returns null, and null adds nothing to the approve.
function nextStoryNudge(prdPath) {
    try {
        if (!fs.existsSync(prdPath)) return null;
        const { workPlan } = require(path.join(__dirname, '..', 'scripts', 'prd-states.js'));
        const open = workPlan(JSON.parse(fs.readFileSync(prdPath, 'utf8'))).ready;
        if (!open.length) return null;
        const [id, s] = open[0];
        const title = String(s.title || '').slice(0, 70);
        return `[Auto-Dev] ${open.length} actionable stor${open.length === 1 ? 'y' : 'ies'} in prd.json, next: ${id}`
            + (title ? ` (${title})` : '') + '. Run `auto` to pull it rather than stopping.';
    } catch { return null; }
}

function staleStories(ids, cwd) {
    const none = { skipped: [], cacheAge: null };
    try {
        const config = require(path.join(__dirname, '..', 'scripts', 'claude-paths.js')).configDir();
        const file = path.join(config, 'autodev', 'prd-story-ages.json');
        const all = JSON.parse(fs.readFileSync(file, 'utf8'));
        // Match on the real path — a repo reached through a symlink is the same
        // repo, and this hook is handed a cwd it does not control.
        const here = fs.realpathSync(cwd);
        const entry = all[here] || all[cwd];
        if (!entry || !entry.ages) return none;

        const cacheAge = (Date.now() - Date.parse(entry.computedAt)) / 86400000;
        if (!(cacheAge >= 0) || cacheAge > CACHE_MAX_AGE_DAYS) return none;

        // `null` means the audit's scan never saw the story change, i.e. it is
        // older than the scan reached — the oldest class there is, not unknown.
        const skipped = ids.filter((id) => {
            if (!(id in entry.ages)) return false;
            const d = entry.ages[id];
            return d === null || d > STALE_DAYS;
        });
        return { skipped, cacheAge };
    } catch { return none; }
}

// No-progress stops (see the header) before a block is released.
const NO_PROGRESS_LIMIT = 3;

// What counts as progress: any story's `passes` value, or the git HEAD of cwd.
// Outside a repo HEAD is a constant, so only the stories can move. git's own
// stderr is discarded: a quiet block must stay quiet. cwd is untrusted, so git
// runs through trusted-git.js, never by bare name with cwd as its folder.
function progressPrint(cwd, stories) {
    const passes = Object.keys(stories || {}).sort()
        .map((id) => [id, stories[id] && stories[id].passes !== undefined ? stories[id].passes : null]);
    let head = 'no-head';
    try {
        head = require(path.join(__dirname, '..', 'scripts', 'trusted-git.js')).runGit(cwd, ['rev-parse', 'HEAD'], {
            encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        }).trim() || 'no-head';
    } catch { /* not a repo, no commit yet, or no git: the stories decide */ }
    return require('crypto').createHash('sha256').update(JSON.stringify([passes, head])).digest('hex').slice(0, 16);
}

// Called on each of this hook's two holding blocks, before it blocks. Records
// the fingerprint and returns true when the block should be released instead.
// The count lives beside the notes ledger: one file per session and project, so
// another session's stops never move it. A count that cannot be read starts at
// zero. One that cannot be WRITTEN while stop_hook_active is set releases,
// because a count that never advances leaves the harness cap as the only exit.
function noProgressRelease(cwd, sid, stories, hookActive) {
    let prior = null;
    let count = 0;
    let saved = false;
    try {
        const file = ledgerPath(cwd, sid).replace(/\.json$/, '.noprogress.json');
        try { prior = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
        const fp = progressPrint(cwd, stories);
        const same = hookActive && prior && prior.fp === fp && Number.isInteger(prior.count);
        count = same ? prior.count + 1 : 0;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ fp, count, at: new Date().toISOString() }));
        saved = true;
    } catch { /* see above */ }
    if (!hookActive) return false;
    if (count >= NO_PROGRESS_LIMIT) {
        process.stderr.write(`[Auto-Dev] No progress across ${NO_PROGRESS_LIMIT} blocked stops (story passes and git HEAD unchanged). Allowing stop, auto stays on.\n`);
        return true;
    }
    if (!saved) {
        process.stderr.write('[Auto-Dev] Cannot record the no-progress count, so this repeated stop is allowed, and auto stays on.\n');
        return true;
    }
    return false;
}

// Keyed on the SESSION, not the directory: scripts/auto-flag.js says why.
const autoFlags = require(path.join(__dirname, '..', 'scripts', 'auto-flag.js'));

try {
    // The project Claude is working in, not the shell that spawned the hook.
    let cwd = process.cwd();
    let sid = 'no-session';
    // Set when a Stop hook, this one or another, blocked the previous stop.
    let hookActive = false;
    try {
        const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
        if (payload && payload.cwd) cwd = payload.cwd;
        sid = autoFlags.sidOf(payload);
        hookActive = !!payload && payload.stop_hook_active === true;

        // Computed BEFORE any approve()/block() below, since most turns exit at
        // the first one. Wrapped separately: a queue note must never be the
        // reason a turn cannot end.
        try {
            const transcript = payload && (payload.transcript_path || payload.transcriptPath);
            if (transcript && fs.existsSync(transcript)) {
                const { analyse, stateFileFor } = require(path.join(__dirname, '..', 'scripts', 'check-queue-drained.js'));
                const r = analyse(transcript, { stateFile: stateFileFor(transcript) });
                if (r.carried.length) {
                    const items = r.carried.map((c) => `"${c.label}" (${c.panels} panels)`).join(', ');
                    // SAY WHAT WAS OBSERVED, NOT WHY IT HAPPENED.
                    //
                    // "offered again" is measured: the item was selected in one panel
                    // and appears in a later one. "without being delivered" is a CAUSE,
                    // and this hook cannot see delivery at all - it reads panels, not
                    // work. check-queue-drained.js says so in as many words on its other
                    // branch ("this check cannot tell delivered from undelivered"), so
                    // the same mechanism was asserting a fact here and disclaiming it
                    // there.
                    //
                    // `[measured 2026-08-27]` a session reported one undelivered item
                    // while this note claimed six. Only one of those can be right and
                    // the hook has no way to know which, so it should not have taken a
                    // side. A re-offer has innocent causes too: a panel re-listing
                    // context, a partial delivery, a user re-picking something done.
                    //
                    // The ask is unchanged and is the useful half - a session that says
                    // where each item stands resolves the ambiguity the hook cannot.
                    const note = `[queue] ${r.carried.length} selected item(s) were offered again in a later panel: `
                        + `${items}. That is a re-offer, not proof of non-delivery - this hook `
                        + `reads panels, not work. Say where each one stands before the turn ends.`;
                    // Keyed on the text: the same re-offer wakes the model once,
                    // and a later panel that changes the finding is a new note.
                    carry.push({ key: 'queue:' + note, text: note });
                }
            }
        } catch { /* a queue note must never strand a turn */ }

        // Record that this turn ENDED. A transcript mtime says the file grew,
        // which is not the same thing and cannot tell working from waiting.
        // Metadata only, no transcript read: check-queue-drained above already
        // read that file, and it can run to several megabytes.
        try {
            require(path.join(__dirname, '..', 'scripts', 'fleet-heartbeat.js')).write(payload, cwd);
        } catch { /* a heartbeat must never strand a turn */ }
    } catch { /* no or malformed payload — fall back to process.cwd() */ }

    // A plain flag still on disk (written through Bash, or before the
    // PostToolUse claim existed) becomes this session's now.
    autoFlags.claim(cwd, sid);
    const { active: autoFlag, exit: exitFlag, idle: idleMarker, dir: flagDir } = autoFlags.pathsFor(cwd, sid);
    try { notesLedger = ledgerPath(cwd, sid); } catch { /* no ledger: no keyed note reaches the model */ }
    legacyLedgerDir = flagDir;
    const prdPath = path.join(cwd, 'prd.json');

    // Stale flag cleanup (>2 hours old = crashed session)
    try {
        const flagAgeMs = Date.now() - fs.statSync(autoFlag).mtimeMs;
        if (flagAgeMs > 2 * 60 * 60 * 1000) {
            fs.unlinkSync(autoFlag);
            process.stderr.write('[Auto-Dev] Removed stale auto-active flag (>2h old)\n');
        }
    } catch {
        // Flag doesn't exist — no cleanup needed
    }

    // Explicit exit signal — the user asked Claude to deactivate auto. Claude
    // can't rm the flag (sensitive-file prompt), so it writes auto-exit instead.
    if (fs.existsSync(exitFlag)) {
        for (const f of [exitFlag, autoFlag, idleMarker]) {
            try { fs.unlinkSync(f); } catch { /* already gone */ }
        }
        try { require(path.join(__dirname, '..', 'scripts', 'mission-queue.js')).clear(cwd); } catch { /* none */ }
        process.stderr.write('[Auto-Dev] auto-exit signal received. Cleaning up and allowing stop.\n');
        approve();
    }

    // A mission queue: work this session committed to outside prd.json, such as
    // a Brain mission. Pending items hold the turn open whether or not `auto`
    // is active. scripts/mission-queue.js says why, and how the hold releases.
    try {
        const m = require(path.join(__dirname, '..', 'scripts', 'mission-queue.js')).stopDecision(cwd, sid);
        if (m && m.block) block(m.block);
        if (m && m.note) carry.push({ key: null, text: m.note });
    } catch { /* a mission read must never strand a turn */ }

    // Not in auto mode. Approve, but if this repo's prd.json holds a story an
    // agent could act on, SAY SO on the way out, riding on the approve as a
    // systemMessage so it carries no decision and cannot block anything.
    //
    // `[measured 2026-09-05]` a dozen fleet sessions drained over three hours,
    // stops staggered, each one finishing the single task in its chip and
    // stopping with actionable stories sitting in prd.json a directory away.
    // Nothing told them. The pull model above only engages once `auto` has been
    // run, and a spawned session never runs it unless something says the word.
    // This is that something: one line, only when there is a story, never a
    // block. A session that reads it runs `auto` and pulls; one that does not
    // has lost nothing it had before.
    //
    // The model gets it ONCE per session, whatever the count says by then (see
    // forModel). Later stops still show it to the operator.
    if (!fs.existsSync(autoFlag)) {
        const nudge = nextStoryNudge(prdPath);
        if (nudge) carry.push({ key: 'nudge', text: nudge });
        approve();
    }

    if (!fs.existsSync(prdPath)) {
        try { fs.unlinkSync(autoFlag); } catch {}
        process.stderr.write('[Auto-Dev] No prd.json found. Cleaning up auto-active flag.\n');
        approve();
    }

    let plan;
    try {
        // BOTH container shapes, via the shared reader. This read `prd.stories`
        // alone, so a nested `{ sprints: [{ stories }] }` file — the shape
        // auto/SKILL.md documents and sprint/SKILL.md can produce — counted ZERO
        // stories here. The hook then printed "Sprint complete" over a full
        // sprint and approved the stop on the next turn, deleting auto-active
        // with every story still pending. `[measured 2026-08-29]`
        const { workPlan } = require(path.join(__dirname, '..', 'scripts', 'prd-states.js'));
        plan = workPlan(JSON.parse(fs.readFileSync(prdPath, 'utf8')));
    } catch (parseErr) {
        // Auto mode has no task list it can act on. Blocking here would loop the
        // session against a file that cannot be read.
        try { fs.unlinkSync(autoFlag); } catch {}
        process.stderr.write(
            `[Auto-Dev] prd.json parse error: ${parseErr.message}. Leaving auto mode — fix the file and re-run 'auto'.\n`
        );
        approve();
    }

    // `deferred` is a decision not to do the work, so it is NOT remaining work.
    // Counting it as pending (passes !== true) made auto block forever on a
    // sprint whose leftovers were all deferred — the 2h stale flag was the only
    // way out.
    //
    // `needs-setup` repeated that failure. [measured 2026-08-28] auto writes it
    // for work blocked on an API key or a console nobody has opened, and this
    // predicate counted it as pending — so a story waiting on the OPERATOR made
    // the session unable to end its own turn. An agent cannot conjure a
    // credential; blocking on one is blocking on a human who is not looking.
    //
    // Readiness also depends on prerequisites. workPlan is the same selector
    // auto uses, including work carried in earlier sprints.
    const pending = plan.ready;

    // A story nobody has edited in months is a decision not to do the work that
    // nobody wrote down. One repo had 14 of 15 pending stories untouched for over
    // a month and 3 for over three months, several of them blocked on a person,
    // a vendor, or a console nobody had opened — and auto blocked on all of them.
    //
    // Ages come from a cache the nightly drift-audit writes. They are NOT
    // computed here: the walk costs 1,652ms against this hook's 31ms, on every
    // Stop, for a number that changes by days. No cache (or a stale one) simply
    // means no stories are skipped — the conservative direction.
    const { skipped } = staleStories(pending.map(([id]) => id), cwd);
    const active = pending.filter(([id]) => !skipped.includes(id));

    if (active.length > 0) {
        // A previous reconciliation/completion nudge cannot consume the next
        // idle transition after real work became ready again.
        try { fs.unlinkSync(idleMarker); } catch { /* no prior idle transition */ }
        if (noProgressRelease(cwd, sid, plan.stories, hookActive)) approve();
        process.stderr.write(`[Auto-Dev] Auto mode active. ${active.length} tasks remaining. Continuing...\n`);
        block(`${active.length} tasks remaining. Next: ${active[0][0]}. Continue working.`);
    }

    // Everything left is stale. Say exactly which stories were set aside and
    // why — silently skipping work is how a backlog rots without anyone
    // deciding to let it.
    if (skipped.length > 0) {
        process.stderr.write(
            `[Auto-Dev] ${skipped.length} pending story(ies) untouched >${STALE_DAYS}d — not treated as active work: ${skipped.join(', ')}\n`
        );
    }

    const unresolved = [...plan.blocked, ...plan.invalid].map((b) => `${b.id}: ${b.reason}`);
    if (skipped.length) unresolved.push(`${skipped.length} story(ies) were skipped as untouched >${STALE_DAYS}d (${skipped.join(', ')}) — they are still pending in prd.json`);
    if (!plan.summary.total) unresolved.push('no stories found; check the prd.json shape before declaring completion');
    const deferred = plan.summary.deferred;
    // A broken backlog can contain thousands of blocked records. Keep the
    // Stop message bounded while reporting how much detail remains in prd.json.
    const details = unresolved.slice(0, 12).map((s) => s.length > 300 ? s.slice(0, 297) + '...' : s).join('. ')
        + (unresolved.length > 12 ? `. ${unresolved.length - 12} more; inspect prd.json` : '');
    const status = plan.complete
        ? `[Auto-Dev] Sprint complete${deferred ? ` (${deferred} deferred)` : ''} - running smart next action`
        : `[Auto-Dev] Sprint incomplete; no dependency-ready work. ${unresolved.length} unresolved: ` + details
          + '. Reconcile the dependency graph or report the blocker; preserve unfinished story states.';

    // Blocked on the OPERATOR, named. The unresolved list above carries each
    // needs-setup story among every other blocker, truncated at 12; this line
    // is the one that says WHO the remaining work is waiting on. It is not work
    // the agent can move (the turn still ends after one reconciliation turn),
    // but it is work for a person, and this is where they meet it. The id list
    // is bounded like `details`, so a large blocked population stays valid JSON.
    const { needsSetup } = require(path.join(__dirname, '..', 'scripts', 'prd-states.js'));
    const blockedIds = Object.entries(plan.stories).filter(([, s]) => needsSetup(s)).map(([id]) => id);
    const blockedIdList = blockedIds.slice(0, 12).join(', ') + (blockedIds.length > 12 ? `, +${blockedIds.length - 12} more` : '');
    const blockedNote = blockedIds.length ? ` Blocked on you: ${blockedIds.length} (${blockedIdList}).` : '';

    // Give one reconciliation/next-action turn. An unresolved dependency is not
    // an invitation to retry it forever, and approving Stop is not completion.
    if (fs.existsSync(idleMarker)) {
        for (const f of [idleMarker, autoFlag]) {
            try { fs.unlinkSync(f); } catch { /* already gone */ }
        }
        // Unkeyed: the idle marker already bounds this path to one approve.
        if (!plan.complete) carry.push({ key: null, text: status });
        process.stderr.write('[Auto-Dev] IDLE detection already ran. Allowing stop.\n');
        approve();
    }

    // Released before the marker is written, so a release leaves the idle
    // one-shot exactly as it found it.
    if (noProgressRelease(cwd, sid, plan.stories, hookActive)) approve();
    fs.writeFileSync(idleMarker, new Date().toISOString());
    process.stderr.write(status + blockedNote + '\n');
    block(
        status +
        (deferred ? `. ${deferred} story(ies) deferred; do not treat them as outstanding work.` : '') +
        (blockedIds.length
            ? `. ${blockedIds.length} story(ies) blocked on the operator (${blockedIdList}) — needs-setup, not actionable by an agent; tell the user what each one is waiting for (blockedReason) rather than retrying it.`
            : '') +
        (skipped.length ? ' Reconcile skipped stories or explicitly defer them rather than leaving them to age.' : '')
    );
} catch (err) {
    // Hook must never crash — a thrown error here would strand the session.
    process.stderr.write(`stop-auto-check error: ${err.message}\n`);
    approve();
}
