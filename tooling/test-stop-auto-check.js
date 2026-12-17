#!/usr/bin/env node
// Tests for autodev-core's Stop hook — the state machine that drives `auto`.
//
// This hook can BLOCK the end of a turn, so a wrong answer here does not throw,
// it hangs the session. It shipped untested. Every transition is covered below,
// including the two that must always terminate: the idle one-shot, and a sprint
// whose remaining stories are all deferred.
//
// A HOOK CHILD THAT DIED OF THE MACHINE SAID NOTHING ABOUT THE HOOK. Every
// spawn goes through spawn-budget.js runVerdict, which re-runs a child that
// died (nativeDeath) and, when one never answers, stops grading: the cases
// after it print SKIP and the suite exits 2. An ABSENCE check reads the parsed
// decision first (`decision !== null &&`), so a hook that exits 0 and prints
// nothing fails it instead of passing it.
//
// Run: node tooling/test-stop-auto-check.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const sb = require('./spawn-budget.js');

const PLUGIN_ROOT = path.resolve(__dirname, '..', 'plugins', 'autodev-core');
const HOOK = path.join(PLUGIN_ROOT, 'hooks', 'stop-auto-check.js');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stopcheck-test-')));
// Every child gets its own profile dir. The hook keeps per-session state under
// CLAUDE_CONFIG_DIR, and a suite that inherits the real one writes into it.
const CFG = path.join(TMP, 'cfg-home');
const hookEnv = (cfg = CFG) => ({ ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, CLAUDE_CONFIG_DIR: cfg });

const cases = [];
// The third field is set when a hook child had already produced no verdict,
// and the case is then reported as not graded.
const check = (label, ok) => cases.push([label, ok, sb.lostVerdict()]);

// The hook exits 0 on every path, so any other status is its own answer.
function spawnHook(input, opts) {
    return sb.runVerdict(process.execPath, [HOOK], Object.assign({ input, encoding: 'utf8' }, opts));
}

// Each scenario gets a clean project directory.
let n = 0;
function project({ auto = false, exit = false, idle = false, prd = undefined, autoAgeMs = 0 } = {}) {
    const dir = path.join(TMP, 'proj' + ++n);
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    if (auto) {
        const f = path.join(dir, '.claude', 'auto-active');
        fs.writeFileSync(f, '');
        if (autoAgeMs) {
            const when = new Date(Date.now() - autoAgeMs);
            fs.utimesSync(f, when, when);
        }
    }
    if (exit) fs.writeFileSync(path.join(dir, '.claude', 'auto-exit'), '');
    if (idle) fs.writeFileSync(path.join(dir, '.claude', 'auto-idle-triggered.sess'), 'x');
    if (prd !== undefined) {
        fs.writeFileSync(path.join(dir, 'prd.json'), typeof prd === 'string' ? prd : JSON.stringify(prd));
    }
    return dir;
}

function run(dir, payload = {}, cfg = CFG) {
    const r = spawnHook(JSON.stringify({ session_id: 'sess', cwd: dir, hook_event_name: 'Stop', ...payload }), {
        cwd: dir,
        env: hookEnv(cfg),
    });
    let decision = null;
    try { decision = JSON.parse(r.stdout); } catch { /* stays null */ }
    return { r, decision };
}

// A flag is present under its plain name OR claimed under any session key
// (auto-flag.js renames it to <name>.<session>). Checking the plain name alone
// would read a claimed flag as cleared, and every 'cleared' assertion would pass.
const exists = (dir, f) => {
    try { return fs.readdirSync(path.join(dir, '.claude')).some((n) => n === f || n.startsWith(f + '.')); } catch { return false; }
};

const SPRINT_PENDING = { stories: { 'S1-001': { title: 'a', passes: true }, 'S1-002': { title: 'b', passes: null } } };
const SPRINT_DONE = { stories: { 'S1-001': { title: 'a', passes: true } } };
const SPRINT_DEFERRED = {
    stories: {
        'S1-001': { title: 'a', passes: true },
        'S1-002': { title: 'b', passes: 'deferred' },
    },
};

// ---------------------------------------------------------------- not in auto

let d = project({ prd: SPRINT_PENDING });
let { r, decision } = run(d);
check('no auto flag → exit 0', r.status === 0);
check('no auto flag → approve', decision?.decision === 'approve');
check('no auto flag → emits valid JSON', decision !== null);

// ---------------------------------------------------------------- blocking

d = project({ auto: true, prd: SPRINT_PENDING });
({ decision } = run(d));
check('auto + pending story → block', decision?.decision === 'block');
check('block names the next story', (decision?.reason || '').includes('S1-002'));

// ---------------------------------------------------------------- idle one-shot

d = project({ auto: true, prd: SPRINT_DONE });
({ decision } = run(d));
check('auto + all done, first stop → block for idle detection', decision?.decision === 'block');
check('idle marker written', exists(d, 'auto-idle-triggered'));

// The critical termination property: a second stop must NOT block again.
({ decision } = run(d));
check('auto + all done, second stop → approve (idle is one-shot)', decision?.decision === 'approve');
check('idle marker cleared', decision !== null && !exists(d, 'auto-idle-triggered'));
// ---------------------------------------- needs-setup: blocked on a HUMAN
//
// [measured 2026-08-28] auto/SKILL.md instructs sessions to write
// passes: "needs-setup" for work blocked on an API key, a vendor, or a console
// nobody has opened. This hook counted it as pending, so a story waiting on the
// OPERATOR made the session unable to end its own turn — the same failure
// `deferred` was given its own state to prevent, repeated with a new value.
//
// Under the old predicate this fixture produced:
//   "1 tasks remaining. Next: S2. Continue working."
// which told the session to keep re-attempting a credential it cannot supply.
{
    const d = project({ auto: true, prd: { stories: {
        S1: { title: 'done', passes: true },
        S2: { title: 'blocked on an API key', passes: 'needs-setup' },
    } } });
    const { decision, r } = run(d);
    const said = (r.stdout || '') + (r.stderr || '');
    check('needs-setup does NOT count as remaining work',
        decision !== null && !/tasks remaining/.test(said));
    check('...and the sprint does NOT read complete',
        decision !== null && !/Sprint complete/.test(said));
    // The other half: it must not silently vanish either. A human is still on the
    // hook for it, and a report that omits it says the sprint is finished when it
    // is waiting on him.
    check('...and the reason names it rather than dropping it',
        /S2/.test(decision?.reason || '') && /setup|blocked/i.test(decision?.reason || ''));
    // Named, not merely counted. `blockedOnOperator` was computed by this hook
    // and never printed, so the sprint-complete line could not say WHICH story
    // was waiting on a person. [measured 2026-09-08]
    check('...the block reason names the story id under "blocked on the operator"',
        /blocked on the operator \(S2\)/.test(decision?.reason || ''), decision?.reason);
    check('...and stderr carries "Blocked on you: 1 (S2)"',
        /Blocked on you: 1 \(S2\)/.test(r.stderr || ''), r.stderr);
    // THE TERMINATION PROPERTY, pinned: a backlog whose only remaining story is
    // needs-setup must let the turn END, not merely say "complete" on the first
    // stop. The deferred case below drives this to approve; this one did not.
    let dec = decision;
    let guard = 0;
    while (dec?.decision === 'block' && guard++ < 5) ({ decision: dec } = run(d));
    check('...and a needs-setup-only backlog reaches approve within a few stops',
        dec?.decision === 'approve', dec);
    check('...leaving the auto flag cleared', !exists(d, 'auto-active'));
}
{
    // Two blocked and one done: the count and both ids appear, so a mutant
    // that prints only the first, or the count of something else, is seen.
    const d = project({ auto: true, prd: { stories: {
        S1: { title: 'done', passes: true },
        S2: { title: 'needs a key', passes: 'needs-setup' },
        S3: { title: 'needs a domain', passes: 'needs-setup' },
    } } });
    const { decision } = run(d);
    check('two needs-setup stories: count is 2 and both ids are named',
        /2 story\(ies\) blocked on the operator \(S2, S3\)/.test(decision?.reason || ''), decision?.reason);
}
{
    // CONTROL for the naming: with no needs-setup story the phrase must be
    // absent, or the assertion above passes against a hook that always says it.
    const d = project({ auto: true, prd: { stories: {
        S1: { title: 'done', passes: true },
    } } });
    const { decision, r } = run(d);
    check('CONTROL: no needs-setup story → no "blocked on the operator" phrase',
        decision !== null && !/blocked on the operator/.test(decision.reason || '') && !/Blocked on you/.test(r.stderr || ''));
}
{
    // The known-positive control, through the identical path. Without it, both
    // assertions above pass against a hook that never blocks at all.
    const d = project({ auto: true, prd: { stories: {
        S1: { title: 'done', passes: true },
        S2: { title: 'genuinely pending', passes: null },
    } } });
    const { decision } = run(d);
    check('CONTROL: a genuinely pending story still blocks',
        decision && decision.decision === 'block');
}
{
    // And a mix: one actionable, one blocked on a human. The actionable one must
    // still be found — needs-setup must not suppress real work beside it.
    const d = project({ auto: true, prd: { stories: {
        S1: { title: 'real work', passes: false },
        S2: { title: 'blocked on a key', passes: 'needs-setup' },
    } } });
    const { r } = run(d);
    check('a mix still reports the actionable story',
        /1 tasks? remaining/.test((r.stdout || '') + (r.stderr || '')));
}

check('auto flag cleared after idle', !exists(d, 'auto-active'));

// And a third stop, with the flag gone, still approves.
({ decision } = run(d));
check('third stop → approve', decision?.decision === 'approve');

// ------------------------------------------------- deferred stories terminate

// `deferred` means "not doing this now". Counting it as remaining work makes
// auto mode block forever on a sprint that is, in fact, finished — the 2h stale
// flag was the only escape.
d = project({ auto: true, prd: SPRINT_DEFERRED });
({ decision } = run(d));
// It may still block once for idle detection — that is the normal
// sprint-complete path — but it must not claim there is work outstanding.
check('auto + only deferred left → not counted as remaining work',
    decision !== null && !/tasks remaining/.test(decision.reason || ''));

// Drive it to completion the same way the idle path terminates.
let guard = 0;
while (decision?.decision === 'block' && guard++ < 5) ({ decision } = run(d));
check('deferred sprint reaches approve within a few stops', decision?.decision === 'approve');

// ---------------------------------------------------------------- exit signal

d = project({ auto: true, idle: true, prd: SPRINT_PENDING, exit: true });
({ decision } = run(d));
check('auto-exit → approve even with pending work', decision?.decision === 'approve');
check('auto-exit consumes the exit flag', !exists(d, 'auto-exit'));
check('auto-exit clears the auto flag', !exists(d, 'auto-active'));
check('auto-exit clears the idle marker', !exists(d, 'auto-idle-triggered'));

// ---------------------------------------------------------------- stale flag

d = project({ auto: true, prd: SPRINT_PENDING, autoAgeMs: 3 * 60 * 60 * 1000 });
({ decision } = run(d));
check('auto flag older than 2h → approve', decision?.decision === 'approve');
check('stale auto flag removed', !exists(d, 'auto-active'));

// A flag just inside the window still blocks.
d = project({ auto: true, prd: SPRINT_PENDING, autoAgeMs: 60 * 60 * 1000 });
({ decision } = run(d));
check('auto flag younger than 2h still blocks', decision?.decision === 'block');

// ---------------------------------------------------------------- no prd.json

d = project({ auto: true });
({ decision } = run(d));
check('auto flag with no prd.json → approve', decision?.decision === 'approve');
check('auto flag with no prd.json is cleaned up', !exists(d, 'auto-active'));

// ---------------------------------------------------------------- bad input

// A malformed prd.json must not strand the session in auto mode.
d = project({ auto: true, prd: '{ not json' });
({ r, decision } = run(d));
check('malformed prd.json → exit 0', r.status === 0);
check('malformed prd.json → does not block forever', decision?.decision === 'approve');
check('malformed prd.json clears the auto flag', !exists(d, 'auto-active'));

// Malformed stdin must still produce a decision.
d = project({ prd: SPRINT_PENDING });
r = spawnHook('not json', { cwd: d, env: hookEnv() });
let parsed = null;
try { parsed = JSON.parse(r.stdout); } catch { /* stays null */ }
check('malformed stdin → exit 0', r.status === 0);
check('malformed stdin → still approves', parsed?.decision === 'approve');

// ---------------------------------------------------------------- payload cwd

// The hook must act on the project Claude is working in, not on the shell that
// spawned it.
const other = project({ auto: true, prd: SPRINT_PENDING });
const elsewhere = path.join(TMP, 'elsewhere');
fs.mkdirSync(elsewhere, { recursive: true });
r = spawnHook(JSON.stringify({ session_id: 's', cwd: other, hook_event_name: 'Stop' }), {
    cwd: elsewhere,
    env: hookEnv(),
});
try { parsed = JSON.parse(r.stdout); } catch { parsed = null; }
check('uses payload cwd, not process cwd', parsed?.decision === 'block');

// ------------------------------------------- stale stories are not active work
//
// A pending story nobody has edited in months is a decision not to do the work
// that nobody wrote down. Ages come from the cache drift-audit writes; every
// failure path must fail OPEN (skip nothing), because the damage from skipping
// real work exceeds the damage from blocking on stale work.

const STALE_PRD = {
    stories: {
        'S1-001': { title: 'done', passes: true },
        'S1-002': { title: 'ancient', passes: null },
        'S1-003': { title: 'active', passes: null },
    },
};

// Writes an isolated CLAUDE_CONFIG_DIR carrying an age cache for `dir`.
function withAges(dir, ages, { computedAt = new Date().toISOString() } = {}) {
    const cfg = path.join(TMP, 'cfg' + Math.random().toString(36).slice(2));
    fs.mkdirSync(path.join(cfg, 'autodev'), { recursive: true });
    fs.writeFileSync(
        path.join(cfg, 'autodev', 'prd-story-ages.json'),
        JSON.stringify({ [fs.realpathSync(dir)]: { computedAt, scanDepth: 120, ages } })
    );
    return cfg;
}

function runWithCfg(dir, cfg) {
    const r = spawnHook(JSON.stringify({ session_id: 's', cwd: dir, hook_event_name: 'Stop' }), {
        env: hookEnv(cfg),
    });
    let out = null;
    try { out = JSON.parse(r.stdout); } catch { /* stays null */ }
    return { out, stderr: r.stderr || '' };
}

// One story stale, one fresh → auto keeps working on the fresh one only.
{
    const dir = project({ auto: true, prd: STALE_PRD });
    const cfg = withAges(dir, { 'S1-002': 200, 'S1-003': 2 });
    const { out } = runWithCfg(dir, cfg);
    check('stale story excluded: blocks on the fresh one', out?.decision === 'block');
    check('  names the ACTIVE story, not the stale one',
        /S1-003/.test(out?.reason || '') && !/Next: S1-002/.test(out?.reason || ''));
    check('  counts 1 remaining, not 2', /\b1 tasks remaining/.test(out?.reason || ''));
}

// Every pending story stale: bounded reconciliation, never a completion claim.
{
    const dir = project({ auto: true, prd: STALE_PRD });
    const cfg = withAges(dir, { 'S1-002': 200, 'S1-003': 99 });
    const { out, stderr } = runWithCfg(dir, cfg);
    check('all pending stale → incomplete reconciliation',
        /incomplete/i.test(out?.reason || '') && !/Sprint complete/.test(out?.reason || ''));
    check('  NOT silent: names both skipped stories in the reason',
        /S1-002/.test(out?.reason || '') && /S1-003/.test(out?.reason || ''));
    check('  tells Claude they are still pending, not done',
        /still pending in prd\.json/.test(out?.reason || ''));
    check('  logs the skip to stderr too', /untouched >30d/.test(stderr));
}

// `null` age = older than the audit's scan reached. The oldest class, not unknown.
{
    const dir = project({ auto: true, prd: STALE_PRD });
    const cfg = withAges(dir, { 'S1-002': null, 'S1-003': 1 });
    const { out } = runWithCfg(dir, cfg);
    check('null age treated as very old, not as unknown',
        /\b1 tasks remaining/.test(out?.reason || '') && /S1-003/.test(out?.reason || ''));
}

// --- fail-open paths: each must skip NOTHING

{
    const dir = project({ auto: true, prd: STALE_PRD });
    const cfg = path.join(TMP, 'cfg-empty');
    fs.mkdirSync(cfg, { recursive: true });
    const { out } = runWithCfg(dir, cfg);
    check('no cache at all → skips nothing (2 remaining)', /\b2 tasks remaining/.test(out?.reason || ''));
}

{
    const dir = project({ auto: true, prd: STALE_PRD });
    // 30 days old, past CACHE_MAX_AGE_DAYS.
    const cfg = withAges(dir, { 'S1-002': 200, 'S1-003': 200 },
        { computedAt: new Date(Date.now() - 30 * 86400000).toISOString() });
    const { out } = runWithCfg(dir, cfg);
    check('cache older than 14d → skips nothing', /\b2 tasks remaining/.test(out?.reason || ''));
}

{
    const dir = project({ auto: true, prd: STALE_PRD });
    const cfg = path.join(TMP, 'cfg-corrupt');
    fs.mkdirSync(path.join(cfg, 'autodev'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'autodev', 'prd-story-ages.json'), '{ not json');
    const { out } = runWithCfg(dir, cfg);
    check('corrupt cache → skips nothing', /\b2 tasks remaining/.test(out?.reason || ''));
}

{
    const dir = project({ auto: true, prd: STALE_PRD });
    // A cache that describes a DIFFERENT repo must not be applied to this one.
    const cfg = path.join(TMP, 'cfg-other');
    fs.mkdirSync(path.join(cfg, 'autodev'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'autodev', 'prd-story-ages.json'),
        JSON.stringify({ '/some/other/repo': { computedAt: new Date().toISOString(), ages: { 'S1-002': 200, 'S1-003': 200 } } }));
    const { out } = runWithCfg(dir, cfg);
    check('cache keyed to another repo → skips nothing', /\b2 tasks remaining/.test(out?.reason || ''));
}

{
    const dir = project({ auto: true, prd: STALE_PRD });
    // A story the audit never measured is not skippable.
    const cfg = withAges(dir, { 'S1-002': 200 });
    const { out } = runWithCfg(dir, cfg);
    check('story absent from the cache → still active', /\b1 tasks remaining/.test(out?.reason || '')
        && /S1-003/.test(out?.reason || ''));
}

// ------------------------------------------------- gaps found by check:vacuity
//
// Every case below was found by mutating this hook one decision at a time and
// noticing that no assertion changed colour. Each is named with the line whose
// mutant survived.

// line 94 — `if (!fs.existsSync(prdPath))`. Forcing this branch to `false` left
// every assertion green: nothing exercised auto-mode-with-no-prd, which is the
// path that DELETES the auto-active flag. A hook that fails to clean up here
// leaves auto armed in a directory it can never make progress in.
{
    const dir = project({ auto: true });   // auto on, no prd.json at all
    const { r } = run(dir);
    check('no prd.json: removes the auto-active flag', !exists(dir, 'auto-active'));
    check('  and says why', /No prd\.json found/.test(r.stderr || ''));
}

// line 157 — `s.passes === 'deferred'`. Flipping it to `!==` survived: the
// termination was asserted but the COUNT never was, so the number Claude is
// told about could be any value at all.
//
// The fixture needs an UNEQUAL split. SPRINT_DEFERRED is one done and one
// deferred, so `passes === 'deferred'` counts 1 and `passes !== 'deferred'` also
// counts 1 — the mutant produces an identical message and survives. Two deferred
// against one done tells them apart: 2 versus 1.
{
    const TWO_DEFERRED = {
        stories: {
            'S1-001': { title: 'a', passes: true },
            'S1-002': { title: 'b', passes: 'deferred' },
            'S1-003': { title: 'c', passes: 'deferred' },
        },
    };
    const dir = project({ auto: true, prd: TWO_DEFERRED });
    const { r } = run(dir);
    check('deferred stories are counted in the sprint-complete line',
        /Sprint complete \(2 deferred\)/.test(r.stderr || ''));
}

// line 140 — `if (skipped.length > 0)`. Forcing it to `true` survived: no
// assertion read the message that names which stories were set aside. Silently
// skipping work is how a backlog rots without anyone deciding to let it, so the
// naming is the point of the branch.
{
    const dir = project({ auto: true, prd: STALE_PRD });
    const cfg = withAges(dir, { 'S1-002': 200, 'S1-003': 400 });
    const { stderr } = runWithCfg(dir, cfg);
    check('skipped stories are named, not just counted',
        /untouched >30d/.test(stderr) && /S1-002/.test(stderr) && /S1-003/.test(stderr));

    // And the negative case, without which `if (true)` satisfies the assertion
    // above and survives. Asserting only that a message APPEARS never tests the
    // condition guarding it — it tests the message.
    const clean = project({ auto: true, prd: SPRINT_DONE });
    const cleanCfg = withAges(clean, {});
    const { out: cleanOut, stderr: quiet } = runWithCfg(clean, cleanCfg);
    check('  and nothing is reported when no story was skipped',
        cleanOut !== null && !/untouched >30d/.test(quiet));
}

// line 41 — `all[here] || all[cwd]`. Changing `||` to `&&` survived, because no
// test ever reached the fallback: every cache written by withAges is keyed by
// the REAL path, so `all[here]` always hit. The fallback exists for the case the
// comment above it describes — a repo reached through a symlink — and that case
// had no test at all.
{
    const real = project({ auto: true, prd: STALE_PRD });
    const link = path.join(TMP, 'link' + (++n));
    let symlinked = true;
    try { fs.symlinkSync(real, link, 'dir'); } catch { symlinked = false; }

    if (!symlinked) {
        check('symlinked cwd falls back to the un-resolved path (SKIPPED: no symlink support)', true);
    } else {
        // Keyed by the SYMLINK path only, so the realpath lookup must miss.
        const cfg = path.join(TMP, 'cfglink');
        fs.mkdirSync(path.join(cfg, 'autodev'), { recursive: true });
        // BOTH pending stories stale, so nothing is left active. The
        // "untouched >30d" line sits after an early `block()` that fires
        // whenever any active work remains — the first version of this test
        // marked only one story stale, so it blocked on the other and never
        // reached the line it was asserting on. The mechanism was right and the
        // assertion was wrong.
        fs.writeFileSync(path.join(cfg, 'autodev', 'prd-story-ages.json'), JSON.stringify({
            [link]: {
                computedAt: new Date().toISOString(), scanDepth: 120,
                ages: { 'S1-002': 200, 'S1-003': 400 },
            },
        }));
        const { stderr } = runWithCfg(link, cfg);
        check('a cache keyed by the symlink path is still found',
            /untouched >30d/.test(stderr) && /S1-002/.test(stderr));
    }
}

// line 42 — `if (!entry || !entry.ages)`. Changing `||` to `&&` survived: no
// cache entry in any test lacked `ages`, so the guard protecting the `id in
// entry.ages` lookup below was never the thing that returned. Without it that
// lookup throws, and the catch turns a malformed cache into "nothing is stale" —
// which is the safe direction, but only by accident rather than by this guard.
{
    const dir = project({ auto: true, prd: STALE_PRD });
    const cfg = path.join(TMP, 'cfgnoages');
    fs.mkdirSync(path.join(cfg, 'autodev'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'autodev', 'prd-story-ages.json'), JSON.stringify({
        [fs.realpathSync(dir)]: { computedAt: new Date().toISOString(), scanDepth: 120 },
    }));
    const { out, stderr } = runWithCfg(dir, cfg);
    check('a cache entry with no ages skips nothing',
        out?.decision === 'block' && !/untouched >30d/.test(stderr));
}

// ------------------------------------------- the next-story nudge, outside auto
//
// `[measured 2026-09-05]` a dozen fleet sessions drained over three hours with
// actionable stories sitting in prd.json a directory away. Not in auto mode, so
// every stop was approved and nothing said what was next. The nudge rides on
// the approve as a systemMessage: it carries no decision, so it can never
// block, and it is attached ONLY when a story is actionable, so a repo with
// nothing to pull gets exactly the approve it always got.
{
    let d = project({ prd: SPRINT_PENDING });
    let { decision } = run(d);
    check('nudge: no auto + pending story → still approve', decision?.decision === 'approve');
    check('nudge: names the next actionable story', (decision?.systemMessage || '').includes('S1-002'));
    check('nudge: says the word that pulls it', /`auto`/.test(decision?.systemMessage || ''));
    check('nudge: counts how many are actionable', /1 actionable story\b/.test(decision?.systemMessage || ''));
    // F12: systemMessage is operator-only. The nudge is for the model, so it
    // must ALSO ride Stop additionalContext, or no session ever reads it.
    check('nudge: reaches the MODEL via Stop additionalContext', decision?.hookSpecificOutput?.hookEventName === 'Stop'
        && (decision.hookSpecificOutput.additionalContext || '').includes('S1-002'));

    d = project({ prd: SPRINT_DONE });
    ({ decision } = run(d));
    check('nudge: all done → approve with NO systemMessage', decision?.decision === 'approve' && decision.systemMessage === undefined);
    check('nudge: all done → no additionalContext either', decision !== null && decision.hookSpecificOutput === undefined);

    d = project({ prd: { stories: { 'S1-001': { title: 'a', passes: true }, 'S1-002': { title: 'b', passes: 'deferred' } } } });
    ({ decision } = run(d));
    check('nudge: deferred is a decision not to do it, so NO nudge', decision !== null && decision.systemMessage === undefined);

    d = project({ prd: { stories: { 'S1-001': { title: 'a', passes: 'needs-setup' } } } });
    ({ decision } = run(d));
    check('nudge: needs-setup cannot be pulled by an agent, so NO nudge', decision !== null && decision.systemMessage === undefined);

    d = project({ prd: { stories: { 'S1-001': { title: 'a', passes: true }, 'S1-002': { title: 'b', passes: false } } } });
    ({ decision } = run(d));
    check('nudge: a FAILED story is actionable (retry), so it IS nudged', (decision?.systemMessage || '').includes('S1-002'));

    d = project({});
    ({ decision } = run(d));
    check('nudge: no prd.json → approve, silent', decision?.decision === 'approve' && decision.systemMessage === undefined);

    d = project({ prd: '{ not json' });
    ({ decision } = run(d));
    check('nudge: unparseable prd → approve, silent (fails open)', decision?.decision === 'approve' && decision.systemMessage === undefined);

    // The nudge must never be the thing that keeps a session alive: auto mode
    // is the only path that blocks, and it did so before this existed.
    d = project({ auto: true, prd: SPRINT_PENDING });
    ({ decision } = run(d));
    check('nudge: in auto mode the existing BLOCK path still wins', decision?.decision === 'block');
}

// ------------------------------------ F17: one wake per note per session
//
// Stop additionalContext continues the conversation. Sent on every approve,
// the nudge woke the model at every stop: it answered in one line, the turn
// ended, and the hook fired again with the same nudge. `[measured 2026-09-24]`
// about 40 such turns in one session waiting on a background task.
{
    const ctx = (d) => d?.hookSpecificOutput?.additionalContext;
    const dir = project({ prd: SPRINT_PENDING });
    const first = run(dir, { session_id: 'loop' }).decision;
    check('F17: first stop outside auto hands the model the nudge', (ctx(first) || '').includes('S1-002'));
    const second = run(dir, { session_id: 'loop' }).decision;
    check('F17: second stop, same session, still approves', second?.decision === 'approve');
    check('F17: second stop, same session, has NO additionalContext', second !== null && second.hookSpecificOutput === undefined);
    check('F17: the operator still sees it (systemMessage)', (second?.systemMessage || '').includes('S1-002'));
    const third = run(dir, { session_id: 'loop' }).decision;
    check('F17: a third stop stays quiet too', third !== null && third.hookSpecificOutput === undefined);
    check('F17: another session in the same repo gets its own one nudge',
        (ctx(run(dir, { session_id: 'other' }).decision) || '').includes('S1-002'));

    // A ledger that cannot be read sends nothing to the model: a missed nudge
    // costs one line, a missed guard costs a model call per stop. Here the
    // ledger directory is a FILE, so every ledger path under it is unreadable.
    const blockedCfg = path.join(TMP, 'cfg-blocked');
    fs.mkdirSync(path.join(blockedCfg, 'autodev'), { recursive: true });
    fs.writeFileSync(path.join(blockedCfg, 'autodev', 'stop-notes'), 'not a directory');
    const broken = project({ prd: SPRINT_PENDING });
    const b = run(broken, {}, blockedCfg).decision;
    check('F17: unreadable ledger → approve, no additionalContext (fails closed)',
        b?.decision === 'approve' && b.hookSpecificOutput === undefined && (b.systemMessage || '').includes('S1-002'));

    // A repo with no .claude directory yet still gets its one nudge.
    const bare = path.join(TMP, 'bare' + ++n);
    fs.mkdirSync(bare);
    fs.writeFileSync(path.join(bare, 'prd.json'), JSON.stringify(SPRINT_PENDING));
    check('F17: no .claude dir → nudge still reaches the model once', (ctx(run(bare).decision) || '').includes('S1-002'));
    const bareAgain = run(bare).decision;
    check('F17: no .claude dir → and only once', bareAgain !== null && bareAgain.hookSpecificOutput === undefined);
    check('F17: no .claude dir → and none is created', bareAgain !== null && !fs.existsSync(path.join(bare, '.claude')));

    // One session, two repos: the nudge key is the same text in both, so a
    // ledger keyed on the session alone would silence the second repo.
    const repoA = project({ prd: SPRINT_PENDING });
    const repoB = project({ prd: SPRINT_PENDING });
    check('F17: one session, first repo → its nudge', (ctx(run(repoA, { session_id: 'roam' }).decision) || '').includes('S1-002'));
    check('F17: same session, second repo → its own nudge', (ctx(run(repoB, { session_id: 'roam' }).decision) || '').includes('S1-002'));

    // Ledgers are per session, so the first write sweeps week-old ones.
    const sweepCfg = path.join(TMP, 'cfg-sweep');
    const ledgers = path.join(sweepCfg, 'autodev', 'stop-notes');
    fs.mkdirSync(ledgers, { recursive: true });
    const old = path.join(ledgers, 'gone.000000000000.json');
    const recent = path.join(ledgers, 'kept.000000000000.json');
    fs.writeFileSync(old, '[]');
    fs.writeFileSync(recent, '[]');
    const eightDays = new Date(Date.now() - 8 * 86400000);
    fs.utimesSync(old, eightDays, eightDays);
    const swept = project({ prd: SPRINT_PENDING });
    // A ledger from before the move, still sitting in the project tree.
    const legacy = path.join(swept, '.claude', 'stop-notes.sess');
    fs.writeFileSync(legacy, '[]');
    const sweptAnswer = run(swept, {}, sweepCfg).decision;
    check('F17: first write sweeps a week-old ledger', sweptAnswer !== null && !fs.existsSync(old));
    check('F17: and keeps a recent one', sweptAnswer !== null && fs.existsSync(recent));
    check('F17: and removes a pre-move ledger from the project', sweptAnswer !== null && !fs.existsSync(legacy));
}

// ------------------------------------ F18: the ledger never dirties the project
//
// `[measured 2026-09-29]` the ledger was `<cwd>/.claude/stop-notes.<session>`,
// untracked and not ignored. This repo's gate then exited 2 at check:suites,
// which refuses a dirty tree, and the other eleven steps never ran. The hook
// ships installed, so every user repo got the same file.
{
    const cp = require('child_process');
    const git = (dir, ...args) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: dir, encoding: 'utf8' });
    const repo = project({ prd: SPRINT_PENDING });
    const cfg = path.join(TMP, 'cfg-f18');
    let ready = false;
    try {
        git(repo, 'init', '-q');
        git(repo, 'add', 'prd.json');
        git(repo, 'commit', '-q', '-m', 'init');
        ready = git(repo, 'status', '--porcelain') === '';
    } catch { /* ready stays false */ }
    check('F18: control, the fixture repo starts clean', ready);
    const first = run(repo, { session_id: 'f18' }, cfg).decision;
    const second = run(repo, { session_id: 'f18' }, cfg).decision;
    run(repo, { session_id: 'f18-peer' }, cfg);
    // Positive control: the ledger was written somewhere, or the second stop
    // would have handed the model the nudge again.
    check('F18: control, the ledger recorded the note', (first?.hookSpecificOutput?.additionalContext || '').includes('S1-002')
        && second !== null && second.hookSpecificOutput === undefined);
    check('F18: nothing appears under the project .claude/', fs.readdirSync(path.join(repo, '.claude')).length === 0);
    let status = null;
    try { status = git(repo, 'status', '--porcelain', '--untracked-files=all'); } catch { /* stays null */ }
    check('F18: git status --porcelain stays empty', status === '');
    let ledgersHere = [];
    try { ledgersHere = fs.readdirSync(path.join(cfg, 'autodev', 'stop-notes')); } catch { /* stays empty */ }
    check('F18: the ledgers live under the profile, one per session', ledgersHere.length === 2);
}

// The carried-queue note: once per DISTINCT note per session.
{
    const LABEL = 'Write up the session as a lessons entry';
    const transcript = (name, panels) => {
        const recs = [];
        panels.forEach(([labels, picks], i) => {
            recs.push({ message: { content: [{ type: 'tool_use', id: `p${i}`, name: 'AskUserQuestion',
                input: { questions: [{ options: labels.map((l) => ({ label: l })) }] } }] } });
            recs.push({ message: { content: [{ type: 'tool_result', tool_use_id: `p${i}`,
                content: `Your questions have been answered: "Q"="${picks.join(',')}". You can now continue.` }] } });
        });
        const p = path.join(TMP, name);
        fs.writeFileSync(p, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
        return p;
    };
    const twoPanels = [[[LABEL, 'Other'], [LABEL]], [[LABEL, 'Else'], [LABEL]]];
    const t = transcript('carried-a.jsonl', twoPanels);
    const dir = project({ prd: SPRINT_PENDING });
    const ctx = (d) => d?.hookSpecificOutput?.additionalContext || '';
    const a = run(dir, { session_id: 'q', transcript_path: t }).decision;
    check('F17 queue: first stop hands the model the carried item', ctx(a).includes(LABEL));
    check('F17 queue: and the nudge with it', ctx(a).includes('S1-002'));
    const b = run(dir, { session_id: 'q', transcript_path: t }).decision;
    check('F17 queue: same note, same session → no additionalContext', b !== null && b.hookSpecificOutput === undefined);
    check('F17 queue: operator still sees the carried item', (b?.systemMessage || '').includes(LABEL));

    // A later panel changes the finding: that is a new note, sent once, alone.
    const t3 = transcript('carried-b.jsonl', [...twoPanels, [[LABEL, 'More'], [LABEL]]]);
    const c = run(dir, { session_id: 'q', transcript_path: t3 }).decision;
    check('F17 queue: a changed finding reaches the model', /3 panels/.test(ctx(c)));
    check('F17 queue: without re-sending the nudge', c !== null && !ctx(c).includes('S1-002'));
    const cAgain = run(dir, { session_id: 'q', transcript_path: t3 }).decision;
    check('F17 queue: and the changed note is also once', cAgain !== null && cAgain.hookSpecificOutput === undefined);
}

// Dependency graphs with no ready work get one reconciliation turn, then an
// honest bounded stop. Controls use the same graph with one available root.
for (const [label, prd, expected] of [
    ['human dependency', { stories: { H: { passes: 'needs-setup' }, W: { passes: null, blockedBy: ['H'] } } }, /W.*H/],
    ['missing dependency', { stories: { W: { passes: null, blockedBy: ['MISSING'] } } }, /missing.*MISSING/i],
    ['dependency cycle', { stories: { A: { passes: null, blockedBy: ['B'] }, B: { passes: null, blockedBy: ['A'] } } }, /cycle/i],
    ['malformed dependency', { stories: { W: { passes: null, blockedBy: 'wrong' } } }, /blockedBy/],
    ['unknown state', { stories: { W: { passes: 'future' } } }, /unrecognised.*future/i],
    ['empty population', {}, /no stories/i],
]) {
    const dir = project({ auto: true, prd });
    const initial = run(dir).decision;
    check(label + ': one reconciliation turn', initial?.decision === 'block' && expected.test(initial.reason || ''));
    check(label + ': never claims complete', initial !== null && !/Sprint complete/.test(initial.reason || ''));
    const final = run(dir).decision;
    check(label + ': bounded stop retains unresolved explanation', final?.decision === 'approve' && expected.test(final.systemMessage || ''));
    check(label + ': and the model is told too', expected.test(final?.hookSpecificOutput?.additionalContext || ''));
    check(label + ': prd state preserved', initial !== null && final !== null
        && JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, 'prd.json'), 'utf8'))) === JSON.stringify(prd));
}
{
    const prd = { sprints: [
        { stories: { EARLY: { passes: null } } },
        { stories: { LATE: { passes: null, blockedBy: ['EARLY'] } } },
    ] };
    const dir = project({ auto: true, prd });
    const decision = run(dir).decision;
    check('CONTROL: earlier sprint root is next, dependent is not counted ready',
        /1 tasks remaining.*Next: EARLY/.test(decision?.reason || ''));
    // Reconciliation marker must not eat a later finish transition.
    fs.writeFileSync(path.join(dir, '.claude', 'auto-idle-triggered.sess'), 'old reconciliation');
    run(dir);
    check('ready work resets the prior idle marker', !exists(dir, 'auto-idle-triggered'));
}
{
    const stories = Object.fromEntries(Array.from({ length: 100 }, (_, i) =>
        ['BLOCKED-' + i, { passes: 'needs-setup', blockedReason: 'external requirement '.repeat(1000) }]));
    const dir = project({ auto: true, prd: { stories } });
    const { decision, r } = run(dir);
    check('large blocked population keeps valid bounded hook JSON with the population',
        decision?.decision === 'block' && /100 unresolved/.test(decision.reason)
        && /88 more/.test(decision.reason) && Buffer.byteLength(r.stdout) < 6000);
}

// ------------------------------------------- F16: the flag belongs to a session
//
// The flag was keyed on the directory, so two sessions in one checkout shared
// it: a peer that never ran `auto` was held at every Stop by the other's
// sprint, and a peer's auto-exit ended the other's sprint.
{
    const dir = project({ auto: true, prd: SPRINT_PENDING });
    const a = run(dir, { session_id: 'sess-a' }).decision;
    check('F16: the session whose Stop sees the flag first owns it (blocks)', a?.decision === 'block');
    check('F16: it is stored under that session key', fs.existsSync(path.join(dir, '.claude', 'auto-active.sess-a')));
    const b = run(dir, { session_id: 'sess-b' }).decision;
    check('F16: a PEER in the same directory is not held by it (approves)', b?.decision === 'approve');
    check('F16: and the owner is still held on its next Stop', run(dir, { session_id: 'sess-a' }).decision?.decision === 'block');

    // A peer's exit signal ends the PEER's auto, never the owner's.
    fs.writeFileSync(path.join(dir, '.claude', 'auto-exit.sess-b'), '');
    const peerExit = run(dir, { session_id: 'sess-b' }).decision;
    check('F16: a peer\'s auto-exit leaves the owner\'s flag alone',
        peerExit !== null && fs.existsSync(path.join(dir, '.claude', 'auto-active.sess-a')));
    check('F16: and the owner keeps blocking', run(dir, { session_id: 'sess-a' }).decision?.decision === 'block');
}

// ------------------------------------------- L1: latency on a large transcript
//
// `[measured 2026-10-25]` this hook read the whole transcript into one string
// and JSON-parsed every line on every Stop: 1.13 s on a 368 MB transcript, the
// largest of 4,618 on the machine, and it hit its 5 s timeout 4 times in 715
// runs. The scan now finds panel lines with Buffer.indexOf and resumes from a
// per-transcript state, so an unchanged 64 MB transcript must cost about what
// an empty one does. A wall-clock bound is only evidence if something slow
// fails it, so the same bound is run against a PLANTED copy of the old full
// parse, derived from this tree, and that copy must fail it.
{
    const LAT_MB = 64;
    const LAT_BUDGET_MS = 120;
    const panelRows = (i, labels, picks) => [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_panel' + i, name: 'AskUserQuestion', input: { questions: [{ options: labels.map((l) => ({ label: l })) }] } }] } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_panel' + i, content: 'Your questions have been answered: "Q"="' + picks.join(',') + '". You can now continue.' }] } }),
    ];
    // Filler shaped like real rows (many keys, nested arrays), because parse
    // cost per byte is what the old path spent and a long flat string is cheap.
    const writeTranscript = (file, mb) => {
        const fd = fs.openSync(file, 'w');
        fs.writeSync(fd, panelRows(1, ['Ship the fix', 'Stop here'], ['Ship the fix']).join('\n') + '\n');
        const target = mb * 1024 * 1024;
        let written = 0;
        let lines = [];
        for (let n = 0; written < target; n++) {
            const a = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_f' + n, name: 'Bash', input: { command: 'echo ' + n } }] } });
            const u = JSON.stringify({ parentUuid: 'p' + n, isSidechain: false, type: 'user', uuid: 'u' + n, timestamp: '2026-10-25T00:00:00.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_f' + n, content: Array.from({ length: 24 }, (_, k) => ({ type: 'text', text: 'line ' + k, n: k, ok: true })) }] }, toolUseResult: { stdout: 'ab', stderr: '', interrupted: false, rows: Array.from({ length: 12 }, (_, k) => [k, k * 2, 'c' + k]) } });
            lines.push(a, u);
            written += a.length + u.length + 2;
            if (lines.length >= 2000) { fs.writeSync(fd, lines.join('\n') + '\n'); lines = []; }
        }
        if (lines.length) fs.writeSync(fd, lines.join('\n') + '\n');
        fs.writeSync(fd, panelRows(2, ['Ship the fix', 'Something else'], ['Ship the fix']).join('\n') + '\n');
        fs.closeSync(fd);
    };
    const big = path.join(TMP, 'lat-big.jsonl');
    const small = path.join(TMP, 'lat-small.jsonl');
    writeTranscript(big, LAT_MB);
    writeTranscript(small, 0);
    const dir = project();
    const latCfg = path.join(TMP, 'lat-cfg');

    const timed = (hook, t) => {
        const t0 = process.hrtime.bigint();
        const r = sb.runVerdict(process.execPath, [hook], {
            input: JSON.stringify({ session_id: 'lat', cwd: dir, hook_event_name: 'Stop', transcript_path: t }),
            encoding: 'utf8', cwd: dir, env: hookEnv(latCfg),
        });
        let decision = null;
        try { decision = JSON.parse(r.stdout); } catch { /* stays null */ }
        return { ms: Number(process.hrtime.bigint() - t0) / 1e6, decision };
    };
    const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
    // Big and small interleaved, so a load spike lands on both sides. One
    // re-measure on a miss: a spike is not a regression, a second miss is.
    const extraMs = (hook) => {
        const once = () => {
            const b = [], s = [];
            for (let i = 0; i < 5; i++) { b.push(timed(hook, big).ms); s.push(timed(hook, small).ms); }
            return median(b) - median(s);
        };
        const first = once();
        return first < LAT_BUDGET_MS ? first : Math.min(first, once());
    };

    const carried = (d) => /\[queue\] 1 selected item\(s\) were offered again.*"Ship the fix" \(2 panels\)/.test(d?.systemMessage || '');
    const cold = timed(HOOK, big);
    check('L1: a 64 MB transcript still yields the carried item on a full scan', cold.decision?.decision === 'approve' && carried(cold.decision));
    const warm = timed(HOOK, big);
    check('L1: and the same answer from the resumed state', warm.decision?.decision === 'approve' && carried(warm.decision));
    const extra = extraMs(HOOK);
    check(`L1: an unchanged 64 MB transcript costs < ${LAT_BUDGET_MS} ms over an empty one (${Math.round(extra)} ms)`, extra < LAT_BUDGET_MS);

    // Growth after the state was saved: the appended panel is read, and the
    // count moves from 2 to 3.
    fs.appendFileSync(big, panelRows(3, ['Ship the fix', 'Later'], ['Ship the fix']).join('\n') + '\n');
    const grown = timed(HOOK, big);
    check('L1: a panel appended after the state was saved is read on the next Stop',
        /"Ship the fix" \(3 panels\)/.test(grown.decision?.systemMessage || ''));

    // The plant: this tree, with the scanner replaced by a parse of every line
    // and the hook's state dropped. Anchors are asserted, so a renamed function
    // fails here rather than leaving a plant that changed nothing.
    const plant = path.join(TMP, 'lat-plant');
    fs.cpSync(path.join(PLUGIN_ROOT, 'hooks'), path.join(plant, 'hooks'), { recursive: true });
    fs.cpSync(path.join(PLUGIN_ROOT, 'scripts'), path.join(plant, 'scripts'), { recursive: true });
    const qFile = path.join(plant, 'scripts', 'check-queue-drained.js');
    const qAnchor = 'function scanBuffer(buf, panels, byId) {';
    const qSrc = fs.readFileSync(qFile, 'utf8');
    const hFile = path.join(plant, 'hooks', 'stop-auto-check.js');
    const hAnchor = 'analyse(transcript, { stateFile: stateFileFor(transcript) })';
    const hSrc = fs.readFileSync(hFile, 'utf8');
    const anchored = qSrc.includes(qAnchor) && hSrc.includes(hAnchor);
    check('L1: the planted slow path found both anchors in this tree', anchored);
    if (anchored) {
        fs.writeFileSync(qFile, qSrc.replace(qAnchor, qAnchor
            + "\n    for (const l of buf.toString('utf8').split('\\n')) { try { addRecord(JSON.parse(l), panels, byId); } catch { /* planted */ } }\n    return;"));
        fs.writeFileSync(hFile, hSrc.replace(hAnchor, 'analyse(transcript)'));
        const planted = timed(hFile, big);
        check('L1: the plant still answers correctly (it is slow, not wrong)', /"Ship the fix" \(3 panels\)/.test(planted.decision?.systemMessage || ''));
        const plantExtra = extraMs(hFile);
        check(`L1: the planted full parse FAILS the same bound (${Math.round(plantExtra)} ms >= ${LAT_BUDGET_MS} ms)`, plantExtra >= LAT_BUDGET_MS);
    }
    for (const f of [big, small]) { try { fs.unlinkSync(f); } catch { /* best effort */ } }
}

// ------------------------------- NP: the no-progress release on stop_hook_active
//
// `[measured 2026-12-18]` a session in auto edited six files, moved no story,
// and this hook blocked it nine times running until the harness cap ended the
// turn. The hook now counts stops that arrive with stop_hook_active set while
// the story `passes` fingerprint and the git HEAD are unchanged. Stop 1 is a
// fresh block, stops 2 and 3 are the first and second no-progress stops and
// still block, and stop 4, the THIRD no-progress stop, approves. Three blocks
// in a row at most, as scripts/mission-queue.js does.
{
    const cp = require('child_process');
    const git = (dir, ...args) => cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid',
        '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: dir, encoding: 'utf8' });
    const THREE = () => ({ stories: {
        'NP-1': { title: 'a', passes: null },
        'NP-2': { title: 'b', passes: null },
        'NP-3': { title: 'c', passes: null },
    } });
    const RELEASE = /No progress across 3 blocked stops/;
    const stop = (dir, cfg, sid, active) => {
        const { r, decision } = run(dir, { session_id: sid, stop_hook_active: active }, cfg);
        return { kind: decision ? decision.decision : 'none', stderr: r.stderr || '', stdout: r.stdout || '' };
    };
    const kinds = (xs) => xs.map((x) => x.kind).join(',');

    // NP1: the third no-progress stop approves, and says why on one line.
    {
        const dir = project({ auto: true, prd: THREE() });
        const cfg = path.join(TMP, 'cfg-np1');
        const seq = [stop(dir, cfg, 'np1', false), stop(dir, cfg, 'np1', true), stop(dir, cfg, 'np1', true), stop(dir, cfg, 'np1', true)];
        check('NP1: fresh, then two no-progress stops block: ' + kinds(seq.slice(0, 3)), kinds(seq.slice(0, 3)) === 'block,block,block');
        check('NP1: the third no-progress stop approves', seq[3].kind === 'approve');
        const lines = seq[3].stderr.split('\n').filter(Boolean);
        check('NP1: the release writes exactly one stderr line, naming the reason',
            seq[3].kind !== 'none' && lines.length === 1 && RELEASE.test(lines[0]));
        check('NP1: the release leaves auto on', exists(dir, 'auto-active'));
        let files = [];
        try { files = fs.readdirSync(path.join(cfg, 'autodev', 'stop-notes')); } catch { /* stays empty */ }
        check('NP1: the count lives in the profile, keyed by session', files.some((f) => /^np1\..*\.noprogress\.json$/.test(f)));
        check('NP1: and nothing of it lands in the project .claude/',
            !fs.readdirSync(path.join(dir, '.claude')).some((f) => f.includes('noprogress')));
    }

    // NP2: progress resets the count, both kinds of it.
    {
        const dir = project({ auto: true, prd: THREE() });
        const cfg = path.join(TMP, 'cfg-np2');
        const before = [stop(dir, cfg, 'np2', false), stop(dir, cfg, 'np2', true), stop(dir, cfg, 'np2', true)];
        const prd = THREE();
        prd.stories['NP-1'].passes = true;
        fs.writeFileSync(path.join(dir, 'prd.json'), JSON.stringify(prd));
        const after = [stop(dir, cfg, 'np2', true), stop(dir, cfg, 'np2', true), stop(dir, cfg, 'np2', true), stop(dir, cfg, 'np2', true)];
        check('NP2: control, three blocks before the story moved: ' + kinds(before), kinds(before) === 'block,block,block');
        check('NP2: a passes change resets the count: the stop that would have released blocks, '
            + 'and the release comes three no-progress stops later: ' + kinds(after), kinds(after) === 'block,block,block,approve');

        const repo = project({ auto: true, prd: THREE() });
        const rcfg = path.join(TMP, 'cfg-np2-head');
        let ready = false;
        try {
            git(repo, 'init', '-q');
            git(repo, 'add', 'prd.json');
            git(repo, 'commit', '-q', '-m', 'init');
            ready = true;
        } catch { /* ready stays false */ }
        check('NP2: control, the HEAD fixture is a repo', ready && git(repo, 'rev-parse', '--show-toplevel').trim() !== '');
        const h1 = [stop(repo, rcfg, 'np2h', false), stop(repo, rcfg, 'np2h', true), stop(repo, rcfg, 'np2h', true)];
        try { git(repo, 'commit', '-q', '--allow-empty', '-m', 'work'); } catch { /* the check below fails */ }
        const h2 = [stop(repo, rcfg, 'np2h', true), stop(repo, rcfg, 'np2h', true), stop(repo, rcfg, 'np2h', true), stop(repo, rcfg, 'np2h', true)];
        check('NP2: a new commit resets the count too: ' + kinds(h1) + ' | ' + kinds(h2),
            kinds(h1) === 'block,block,block' && kinds(h2) === 'block,block,block,approve');
    }

    // NP3: another session in the same project keeps its own count.
    {
        const dir = project({ auto: true, prd: THREE() });
        const cfg = path.join(TMP, 'cfg-np3');
        const a = [stop(dir, cfg, 'npA', false), stop(dir, cfg, 'npA', true), stop(dir, cfg, 'npA', true)];
        // Session B's own flag: the plain one was claimed by A on its first stop.
        fs.writeFileSync(path.join(dir, '.claude', 'auto-active.npB'), '');
        const b = stop(dir, cfg, 'npB', true);
        const aRelease = stop(dir, cfg, 'npA', true);
        check('NP3: control, session A blocked three times: ' + kinds(a), kinds(a) === 'block,block,block');
        check('NP3: session B, same project and fingerprint, blocks on its first no-progress-shaped stop', b.kind === 'block' && !RELEASE.test(b.stderr));
        check('NP3: and B did not reset A: A still releases on its next stop', aRelease.kind === 'approve' && RELEASE.test(aRelease.stderr));
    }

    // NP4: without stop_hook_active the hook never releases early.
    {
        const dir = project({ auto: true, prd: THREE() });
        const cfg = path.join(TMP, 'cfg-np4');
        const seq = [];
        for (let i = 0; i < 6; i++) seq.push(stop(dir, cfg, 'np4', false));
        check('NP4: six stops without stop_hook_active all block: ' + kinds(seq), kinds(seq) === 'block,block,block,block,block,block');
        const mid = [stop(dir, cfg, 'np4', true), stop(dir, cfg, 'np4', true), stop(dir, cfg, 'np4', false), stop(dir, cfg, 'np4', true)];
        check('NP4: a stop without it restarts the count: ' + kinds(mid), kinds(mid) === 'block,block,block,block');
    }

    // NP5: a block that does not release says exactly what it said before.
    {
        const dir = project({ auto: true, prd: THREE() });
        const cfg = path.join(TMP, 'cfg-np5');
        const fresh = stop(dir, cfg, 'np5', false);
        const repeat = stop(dir, cfg, 'np5', true);
        check('NP5: a counted no-progress block adds nothing to stderr or stdout',
            fresh.kind === 'block' && repeat.kind === 'block' && repeat.stderr === fresh.stderr && repeat.stdout === fresh.stdout);
    }
}

// ---------------------------------------------------------------- report

let pass = 0, fail = 0, skipped = 0;
for (const [label, ok, lost] of cases) {
    if (lost) {
        skipped++;
        console.log('SKIP  ' + label + '  (not graded: ' + lost + ')');
        continue;
    }
    console.log((ok ? 'PASS' : 'FAIL') + '  ' + label);
    ok ? pass++ : fail++;
}
const lost = sb.lostVerdict();
console.log(`\n${sb.tally(pass, fail, lost ? 1 : 0)}`);
if (lost) console.log(`INDETERMINATE: ${lost}. The ${skipped} cases after it were not graded.`);

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}

process.exitCode = sb.exitCode(fail, lost ? 1 : 0);
