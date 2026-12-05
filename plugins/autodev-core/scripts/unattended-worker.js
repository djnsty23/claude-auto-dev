#!/usr/bin/env node
'use strict';
/**
 * unattended-worker.js - start a worker session with no click, through an ad-hoc
 * scheduled task, without letting it work in a shared checkout.
 *
 * WHY. A desktop chip needs a person to click it, so it cannot start work while
 * nobody is watching. `create_scheduled_task` with no schedule, followed by
 * `run_scheduled_task`, starts a new session within seconds and asks nobody.
 * `[measured 2026-09-14]` two properties of that run make it dangerous to use
 * by hand:
 *
 *   1. The run opens in the creating session's ORIGIN checkout: the main tree
 *      of the coordinator's repo, on its default branch, where other sessions
 *      commit. A brief that forgets to make its own worktree edits that tree.
 *   2. Deleting the task ARCHIVES its run session. Delete it while the worker
 *      is still going and its transcript leaves the default session list, so
 *      the result is effectively lost. Never delete it and the task list fills
 *      with one-off runs.
 *
 * WHAT IT DOES. The MCP calls stay with the coordinator, because a Node script
 * cannot make them. This script owns what the calls get wrong:
 *
 *   brief   checks the target repo, the slug, the base ref, and that neither the
 *           worktree path, the local branch, the origin branch nor an active
 *           ledger record already claims the slug. It then composes the task
 *           prompt with STEP 0 first: fetch, `git worktree add`, cd, and an
 *           assertion that the session is inside that worktree, then the
 *           per-command `cd` prefix every later command starts with. The brief
 *           body follows, then a return instruction. Output: the arguments for
 *           `create_scheduled_task`. Records the task as `composed`.
 *   record  after `run_scheduled_task`, stores the run's session id (`started`).
 *   settle  decides whether `delete_scheduled_task` is safe: never while the run
 *           is `running`, and never before the coordinator has read the result.
 *   deleted records that the task was deleted (`deleted`).
 *   retire  closes a record that never ran (`retired`). Only a `composed` record
 *           qualifies: `settle` refuses one and `deleted` needs `settled`, so
 *           without this a task composed and then never run kept its slug and
 *           task id claimed for ever. [measured 2026-09-16] a real record sat
 *           `composed` after the coordinator chose not to run it. A started
 *           record has a session behind it and must go through settle.
 *   status  prints every ledger record, how many were read, and how many of
 *           the records that ran carry the version they ran on.
 *
 * VERSION. `brief`, `record` and `settle` each stamp the plugin version of the
 * code that ran them, read the way headless-worker.js reads it, plus `dev` when
 * that code sits outside a plugin cache. [measured 2026-09-28] 50 of 50 records
 * carried no version, so nobody could tell which release a worker ran.
 *
 * THE QUEUE (the headless channel). `[measured 2026-09-28]` nothing unattended
 * can drive the scheduled-task path: a headless `claude -p` has no
 * scheduled-tasks tools, and an unattended scheduled run is refused
 * `run_scheduled_task`. So work that must start while nobody watches is queued
 * here and started as a headless worker through headless-worker.js, by whatever
 * cron runs `launch` (brain-judge.js, from the Brain clock).
 *
 *   enqueue records a brief as `queued`: the slug (at most 24 characters, since
 *           it becomes the headless code), a copy of the brief under the task's
 *           scratch directory, the launch options and any `--after` tasks.
 *   ready   lists which queued tasks may start now (planStarts): every
 *           dependency finished, succeeded and was accepted by a verdict, and
 *           the concurrency and per-hour caps leave a slot.
 *   launch  runs the brief checks again, composes the same STEP 0 prompt, and
 *           calls `headless-worker.js start` with a pointer prompt, because the
 *           prompt travels in argv. Success is `started` on channel headless.
 *           A refusal leaves the record queued with lastLaunchError.
 *   verdict records accept, follow-up or escalate for a finished task. A judge
 *           verdict never replaces an existing one; the Brain's or the operator's does.
 *   settle  on a headless record ends in `closed`: no scheduled task exists, so
 *           there is nothing for `deleted` to record. --run-status unknown
 *           closes a run whose supervision was lost: never success, never a
 *           verdict on the task.
 *   hold    parks a started headless record whose run was refused its login.
 *           The attempt moves to `attempts[]` with outcome auth-refused, and the
 *           record waits in `held`: not failed, not queued, not retried.
 *   release moves a held record back to queued once the login works again.
 *           worker-reconcile.js calls it only when brain-judge authHold clears.
 *   defer   returns a started headless record to queued when the capacity gate
 *           turned its launch away (CAPACITY_DEFERRED), so claude never ran.
 *           The attempt moves to `attempts[]` with outcome capacity-deferred,
 *           and `deferred.retryAfter` holds it back for a backoff (15 minutes,
 *           doubling per deferral, at most 4 hours). Not failed, not held.
 *   requeue repairs a record closed before `defer` existed: a closed headless
 *           record whose run settled `deferred`, or `unreported` with a
 *           CAPACITY_DEFERRED blocker or log line, so claude never started. It
 *           moves the attempt, its run status and its verdict into `attempts[]`
 *           and returns the record to queued, ready at once. Any other record is
 *           refused: a run that did start has a worktree and a result to read.
 *           `--unreported` also takes a run that started and left no report, but
 *           only when it left nothing: a live process, commits past the base or
 *           any branch of its slug refuse, because launch would claim that slug.
 *   salvage closes a run that settled unreported though its work is done: its
 *           branch is pushed, its worktree is clean and its report ends in
 *           `RESULT <slug> done`. The record keeps its task id and attempt, and
 *           runs succeeded with no verdict, so nothing is run twice and the
 *           coordinator still has to accept it.
 *
 * START SWITCH. `launch` reads brain-judge/switch.json beside its ledger, whoever
 * calls it, so the board-requests routine obeys what the clock obeys. Anything but
 * live refuses with start-not-live before it fetches or writes. An unreadable file
 * counts as off. No switch file means nothing to obey, which keeps a private
 * --ledger working. `--start-override "<reason>"` starts one task and stores why.
 *
 * DEPENDANTS. A queued task whose dependency is held, failed, retired or not
 * accepted is `blocked` in ready and status, with the reason, so a chain behind
 * a stalled stage says why it is not moving. A dependency that is queued or
 * deferred keeps it `pending`, naming the retry time.
 *
 * PINS. `brief` and `enqueue` take `--pin <path>[,<path>...]`, repo-relative
 * acceptance tests the worker must not change. The record stores each path with
 * its blob sha at the base (`pins`, `pinBase`), `launch` re-reads them at the
 * base the worker starts from, and the prompt names them. `verdict --decision
 * accept` then compares those blobs against the result head: `--head <sha>` when
 * given, else the local branch and its origin copy. Any pin edited or deleted
 * refuses with pin-changed; no head to read refuses with pin-unchecked, never a
 * pass. `--allow-pin-change "<reason>"` overrides and the reason is stored on
 * the verdict beside the pinCheck it overrode. follow-up and escalate are never
 * refused. brain-judge.js writes through this command, so a judge accept meets
 * the same check.
 *
 * RECEIPTS. `verdict --decision accept` also needs a receipt from
 * acceptance-receipt.js for the record's current attempt (`attemptId`, set by
 * launch and record) and current result tree, verified from the brief whose hash
 * brief or enqueue bound. See gateReceipt.
 *
 * WHAT IT IS NOT. Only `launch` starts anything. It deletes nothing and
 * verifies no result. A `started` record means a session id or a supervisor
 * pid was returned, not that step 0 passed.
 *
 * Usage:
 *   node unattended-worker.js brief --repo <dir> --slug <topic> --brief-file <md> --return <address>
 *        [--pin <path>[,<path>]] [--report <file>]   (default ~/.claude/autodev/reports/<task id>/REPORT.md)
 *        [--base origin/main] [--task-id <id>] [--title <text>] [--ledger <file>]
 *   node unattended-worker.js record --task-id <id> --session <local_uuid> [--ledger <file>]
 *   node unattended-worker.js settle --task-id <id> --run-status running|succeeded|failed|unknown [--report-read] [--reason <text>] [--ledger <file>]
 *   node unattended-worker.js deleted --task-id <id> [--ledger <file>]
 *   node unattended-worker.js retire --task-id <id> [--reason <text>] [--ledger <file>]
 *   node unattended-worker.js hold --task-id <id> --reason <text> [--ledger <file>]
 *   node unattended-worker.js release --task-id <id> --reason <text> [--ledger <file>]
 *   node unattended-worker.js status [--task-id <id>] [--ledger <file>]
 *   node unattended-worker.js enqueue --repo <dir> --slug <topic> --brief-file <md> --return <address>
 *        [--after <task id>[,<task id>]] [--pin <path>[,<path>]] [--base origin/main] [--task-id <id>] [--title <text>]
 *        [--model <id>] [--effort <level>] [--permission-mode <mode>] [--config-dir <dir>] [--phase build|verify|review] [--ledger <file>]
 *   node unattended-worker.js ready [--max-concurrent 2] [--max-per-hour 2] [--ledger <file>]
 *   node unattended-worker.js launch --task-id <id> [--model <id>] [--effort <level>] [--dry-run] [--start-override <reason>] [--headless-worker <file>] [--claude-bin <path>] [--dev] [--ledger <file>]
 *   node unattended-worker.js requeue --task-id <id> --reason <text> [--unreported] [--ledger <file>]
 *   node unattended-worker.js salvage --task-id <id> --reason <text> [--ledger <file>]
 *   node unattended-worker.js verdict --task-id <id> --decision accept|follow-up|escalate --reason <text> [--by judge|brain|operator]
 *        [--head <sha>] [--allow-pin-change <reason>] [--accept-without-receipt <reason>] [--ledger <file>]
 * Output: {"ok":true,"value":{...}} exit 0; {"ok":false,"error":{"code","message"}} exit 1.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const claudePaths = require('./claude-paths.js');
const acceptance = require('./acceptance-receipt.js');
const authority = require('./worker-authority.js');
const paidKeys = require('./paid-key-guard.js');
const phaseTag = require('./phase-tag.js');
const { scriptPlacement, readLedger: readHeadlessLedger, namedTools, defaultOutbox, workerPaths } = require('./headless-worker.js');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

// STEP 0 links the new worktree's node_modules to the main checkout's. The path
// is this install's own copy, so the prompt names a script that exists.
const SHARED_INSTALL = path.join(__dirname, 'shared-install.js');

const USAGE = [
    'Usage: node unattended-worker.js brief --repo <dir> --slug <topic> --brief-file <md> --return <address> [--pin <path>[,<path>]] [--report <file>] [--base origin/main] [--task-id <id>] [--title <text>] [--ledger <file>]',
    '       node unattended-worker.js record --task-id <id> --session <local_uuid> [--ledger <file>]',
    '       node unattended-worker.js settle --task-id <id> --run-status running|succeeded|failed|unknown [--report-read] [--reason <text>] [--ledger <file>]',
    '       node unattended-worker.js deleted --task-id <id> [--ledger <file>]',
    '       node unattended-worker.js retire --task-id <id> [--reason <text>] [--ledger <file>]',
    '       node unattended-worker.js hold --task-id <id> --reason <text> [--ledger <file>]',
    '       node unattended-worker.js release --task-id <id> --reason <text> [--ledger <file>]',
    '       node unattended-worker.js defer --task-id <id> --reason <text> [--ledger <file>]',
    '       node unattended-worker.js requeue --task-id <id> --reason <text> [--unreported] [--ledger <file>]',
    '       node unattended-worker.js salvage --task-id <id> --reason <text> [--ledger <file>]',
    '       node unattended-worker.js status [--task-id <id>] [--ledger <file>]',
    'brief: refuse a slug already claimed (worktree path, local branch, origin branch, active ledger record),',
    '       then print create_scheduled_task arguments whose prompt opens with git worktree add.',
    'settle: delete_scheduled_task archives the run session, so it is safe only once the run has ended',
    '       AND its result was read (--report-read).',
    '       node unattended-worker.js enqueue --repo <dir> --slug <topic> --brief-file <md> --return <address> [--after <id>[,<id>]] [--pin <path>[,<path>]]',
    '            [--base origin/main] [--task-id <id>] [--title <text>] [--model <id>] [--effort <level>] [--permission-mode <mode>] [--config-dir <dir>]',
    '            [--without-criteria <reason>] [--phase build|verify|review] [--ledger <file>]',
    '        --phase is stored with the launch options and passed to headless-worker.js start --phase. Any other value',
    '        is refused. A task queued without it runs untagged (phase-tag.js).',
    '       node unattended-worker.js ready [--max-concurrent 2] [--max-per-hour 2] [--ledger <file>]',
    '       node unattended-worker.js launch --task-id <id> [--model <id>] [--effort <level>] [--dry-run] [--start-override <reason>] [--headless-worker <file>] [--claude-bin <path>] [--dev] [--ledger <file>]',
    '       node unattended-worker.js verdict --task-id <id> --decision accept|follow-up|escalate --reason <text> [--by judge|brain|operator]',
    '            [--head <sha>] [--allow-pin-change <reason>] [--ledger <file>]',
    'retire: close a composed, queued or held record whose task never ran, freeing its slug and task id.',
    'hold: a started headless run was refused its login. The attempt is kept in attempts[] and the record waits in held,',
    '      counted as neither a failure nor a launch refusal. release returns it to queued once the login works.',
    'defer: a started headless run was turned away by the capacity gate before claude started. The attempt is kept in',
    '      attempts[] and the record returns to queued, ready again after a backoff of 15 minutes doubling to 4 hours.',
    'requeue: return a closed headless record whose run the capacity gate turned away (settled deferred, or unreported',
    '      with a CAPACITY_DEFERRED blocker or worker.log) to queued. Its run status and verdict move to attempts[].',
    '      --unreported also takes a run that ran and left no report. Both refuse a live process (live-process), commits',
    '      past the base (unmerged-branch: salvage those) and any branch or worktree the slug still claims (branch-exists).',
    'salvage: a closed headless run that left its work on a pushed branch but no report. Once its REPORT.md ends in',
    '      RESULT <slug> done, the record reads succeeded with no verdict, its old close moves to attempts[], and the task',
    '      id stays, so --after dependants still resolve. It never starts anything. A verdict comes next.',
    'settle --run-status unknown: the run lost its supervisor (a reboot, a killed supervisor). It never reads as success.',
    'enqueue: queue a brief for the headless channel. The slug is at most 24 characters: it becomes the headless code.',
    'ready: queued tasks whose dependencies were accepted, within the concurrency and per-hour caps.',
    'launch: the only command that starts anything. It re-runs the brief checks and calls headless-worker.js start.',
    '        It refuses (start-not-live) while brain-judge.js switch beside the ledger says start dry or off, whoever calls it.',
    '        --start-override "<reason>" starts one task anyway and stores the reason. With no switch file there is nothing to obey.',
    '        --model and --effort override the values enqueue stored, and the record keeps what ran. With neither,',
    '        a task queued without --model runs on the CLI default model.',
    'Every command refuses a flag it does not read, so a flag never goes silently unused.',
    'verdict: a judge verdict never replaces an existing one; --by brain or operator does.',
    '--pin: repo-relative acceptance tests stored with their blob at the base. accept is refused (pin-changed) when one',
    '       differs or is gone at the result head (--head, else the branch locally or on origin), and refused',
    '       (pin-unchecked) when no head can be read. --allow-pin-change "<reason>" overrides and stores the reason.',
    '       follow-up and escalate are never refused.',
    'brief and enqueue refuse a brief with no "Acceptance criteria" section acceptance-receipt.js can parse: each',
    '       criterion a bullet with an id (- AC1: ...) and an indented check: line, optionally expect:. --without-criteria',
    '       "<reason>" queues it anyway and stores the reason. Its accept then needs --accept-without-receipt.',
    '--accept-without-receipt "<reason>": accept needs a receipt acceptance-receipt.js verified for this attempt and result tree,',
    '       and is refused with the gate reason otherwise. Brain and operator may override with a stored reason, a judge may not.',
    'The scheduled-task path starts nothing and deletes nothing: the coordinator makes those MCP calls.',
    `Default ledger: ${path.join('~', '.claude', 'autodev', 'unattended-workers.json')}`,
].join('\n') + '\n';

const ACTIVE = ['queued', 'composed', 'started', 'settled', 'held'];
// A record that ran and ended: the states a verdict and a dependency can read.
const FINISHED = ['settled', 'closed', 'deleted'];
// unknown: the run's supervision was lost, so how it ended cannot be read. Never success.
const RUN_STATUSES = ['running', 'succeeded', 'failed', 'unknown'];
const DECISIONS = ['accept', 'follow-up', 'escalate'];
const VERDICT_BY = ['judge', 'brain', 'operator'];
const SLUG = /^[a-z0-9][a-z0-9-]{1,48}$/;
// headless-worker.js CODE_RE caps a code at 24 characters, and the slug is the code.
const HEADLESS_SLUG_MAX = 24;
const SESSION = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOUR_MS = 60 * 60 * 1000;
const LAUNCH_TIMEOUT_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 30 * 1000;
// launch holds the lock across an ls-remote and the supervisor start, up to about
// 95 s. A stale threshold under that let a second writer take a live lock over, and
// launch then wrote its older copy of the ledger on top.
const LOCK_STALE_MS = 5 * 60 * 1000;
// A suite sets AUTODEV_LEDGER_LOCK_WAIT_MS to see a refusal without waiting the full ten seconds.
const LOCK_WAIT_MS = Number(process.env.AUTODEV_LEDGER_LOCK_WAIT_MS) || 10 * 1000;
// A queued task whose launch was refused this many times stays queued for a person.
const MAX_LAUNCH_ATTEMPTS = 3;
// A capacity deferral waits this long before its next launch, doubling per deferral up to the cap.
const DEFER_BASE_MS = 15 * 60 * 1000;
const DEFER_MAX_MS = 4 * HOUR_MS;
// Refusals a later tick can clear with no person. They are logged, never counted.
// paid-key-refused is not one: only a person can clear a key from the env, so it counts toward MAX_LAUNCH_ATTEMPTS.
// usage-limit-hold: the account was at its limit, which says nothing about this task, so it stays queued with no attempt counted.
const TRANSIENT_LAUNCH_CODES = ['fetch-failed', 'origin-unreadable', 'git-unavailable', 'ledger-locked', 'usage-limit-hold'];

function fault(code, message) { const e = new Error(message || code); e.publicCode = code; throw e; }

function parseArgs(argv) {
    const out = { _: [] };
    const flags = ['help', 'report-read', 'dry-run', 'dev', 'unreported'];
    const known = ['_', ...flags, 'repo', 'slug', 'brief-file', 'return', 'report', 'base', 'task-id', 'title', 'ledger', 'session', 'run-status', 'reason',
        'after', 'model', 'effort', 'permission-mode', 'config-dir', 'headless-worker', 'claude-bin', 'decision', 'by', 'max-concurrent', 'max-per-hour',
        'pin', 'allow-pin-change', 'head', 'accept-without-receipt', 'without-criteria', 'deferred-accept', 'deferred-reason', 'start-override', 'phase'];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h' || a === 'help') { out.help = true; continue; }
        if (!a.startsWith('--')) { out._.push(a); continue; }
        const eq = a.indexOf('=');
        const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
        if (!known.includes(key)) fault('usage', `unknown flag --${key}`);
        if (Object.prototype.hasOwnProperty.call(out, key)) fault('usage', `--${key} given twice`);
        if (flags.includes(key)) { out[key] = true; continue; }
        const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
        if (value === undefined || value === '') fault('usage', `--${key} needs a value`);
        out[key] = value;
    }
    return out;
}

// Forward slashes on every host: git and Git Bash accept them on Windows, and a
// backslash inside a prompt is read as an escape by the shell that runs it.
const slashes = (p) => p.replace(/\\/g, '/');
const sameDir = (a, b) => {
    const norm = (p) => slashes(path.resolve(p)).replace(/\/+$/, '');
    return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

function git(repo, args, timeoutMs) {
    // windowsHide: under a detached (console-less) parent such as the reconcile verify child, an
    // unhidden console program gets a new VISIBLE console window on Windows.
    // A trusted git (trusted-git.js), never `git` by bare name: on Windows that is
    // looked up in the current directory first, which a hook can inherit from an
    // untrusted session folder. trustRepo: this is the fleet's own repository.
    const r = require('./trusted-git.js').spawnGit(repo, args, { encoding: 'utf8', timeout: timeoutMs, trustRepo: true });
    // A timed-out git is a failed step the caller reports, not a missing git.
    if (r.error && r.error.code === 'ETIMEDOUT') return { status: null, stdout: '', stderr: `timed out after ${timeoutMs} ms` };
    if (r.error) fault('git-unavailable', r.error.message);
    return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function defaultLedger() { return path.join(claudePaths.configDir(), 'autodev', 'unattended-workers.json'); }

function readLedger(file) {
    if (!fs.existsSync(file)) return { version: 1, records: [] };
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { fault('ledger-unreadable', `${file}: ${e.message}`); }
    if (!parsed || !Array.isArray(parsed.records)) fault('ledger-unreadable', `${file}: no records array`);
    return parsed;
}

function writeLedger(file, ledger) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    require('./ledger-temp-sweep.js').sweepLedgerTemps(file);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(ledger, null, 2) + '\n');
    fs.renameSync(temp, file);
}

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/**
 * Every write holds `<ledger>.lock`. Before the queue, one coordinator wrote this
 * ledger by hand. Now the Brain clock's launch and a Brain turn's enqueue can land
 * in the same second, and a read-modify-write without a lock loses one of them.
 * A lock older than LOCK_STALE_MS is a dead writer's, and is taken over.
 */
function withLock(ledgerFile, fn) {
    const lock = `${ledgerFile}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    const token = crypto.randomUUID();
    for (;;) {
        try {
            fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token }), { flag: 'wx' });
            break;
        } catch (e) {
            if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) fault('ledger-locked', `${lock}: ${e.code || e.message}`);
            if (Date.now() > deadline) fault('ledger-locked', `${lock} is held by another writer, try again`);
            let age = null;
            if (e.code === 'EEXIST') {
                try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { age = null; }
            }
            if (age !== null && age > LOCK_STALE_MS) { try { fs.unlinkSync(lock); } catch { /* another writer took it over first */ } continue; }
            sleepMs(50);
        }
    }
    try { return fn(); } finally {
        // Release only our own lock: one taken over as stale belongs to its new writer.
        try { if (JSON.parse(fs.readFileSync(lock, 'utf8')).token === token) fs.unlinkSync(lock); } catch { /* gone or not ours */ }
    }
}

function findRecord(ledger, taskId) {
    const rec = ledger.records.find((r) => r.taskId === taskId);
    if (!rec) fault('unknown-task', `no ledger record for task ${taskId}`);
    return rec;
}

/**
 * The prompt a scheduled run receives. STEP 0 comes first because the run opens
 * in a shared checkout, and every later instruction assumes the worktree exists.
 *
 * The `cd` in STEP 0 holds for that one shell call and no longer. The host
 * resets the Bash working directory to the checkout the session opened in
 * between calls ([measured 2026-09-16] "Shell cwd was reset" four times in one
 * unattended run), so a worker that trusted STEP 0 ran its next `git commit` in
 * the shared main tree. Hence the per-command prefix below: every later command
 * starts with `cd "<worktree>" && `, and the worker re-reads the toplevel in the
 * same command before a commit, push or merge.
 */
function composePrompt({ repo, worktree, branch, base, taskId, returnTo, report, slug, body, scratch, channel, pins }) {
    const r = slashes(repo), w = slashes(worktree);
    const rep = slashes(report || path.join(scratch || os.tmpdir(), 'REPORT.md'));
    const code = slug || taskId;
    return [
        'STEP 0. Do this before anything else. This session opened in a checkout other sessions share.',
        '```bash',
        `git -C "${r}" fetch origin`,
        `git -C "${r}" worktree add "${w}" -b "${branch}" ${base}`,
        `cd "${w}"`,
        `test "$(git rev-parse --show-toplevel)" = "${w}" || { echo "STEP 0 FAILED: not inside ${w}"; exit 1; }`,
        `node "${slashes(SHARED_INSTALL)}" link "${w}" || true`,
        '```',
        `Work ONLY inside ${w}, on branch ${branch}. Do not edit, commit, check out or stash in the checkout this session opened in.`,
        'The `link` line gives the worktree the main checkout\'s node_modules as hardlinks when the lockfiles match, in seconds and with no extra disk. Where it prints `run: ... npm ci`, that directory needs its own install: run exactly that before building. Before any install of your own in a shared tree, run the `unshare` command the install guard names.',
        `Every later shell command starts with \`cd "${w}" && \`: the shell's working directory is reset to the checkout this session opened in between commands, so a bare command after STEP 0 runs in the shared checkout. Before any commit, push or merge, print \`git rev-parse --show-toplevel\` in the same command and check it says ${w}.`,
        `If STEP 0 fails, do no other work: write the failing command and its output to ${rep}, then stop. An unattended run cannot use SendMessage.`,
        `Any further worktree goes at ${r}/.claude/worktrees/<name>, never beside the repo.${scratch ? ` Logs, diffs, exit files and other scratch output go under ${slashes(scratch)}, never in the directory that holds the checkouts.` : ''}`,
        ...(pins && pins.length ? [`PINNED ACCEPTANCE TESTS: ${pins.map((p) => p.path).join(', ')}. Do not edit, rename or delete them: an accept verdict is refused when any of them differs on ${branch} from ${base}. If one is wrong, say so in the report instead of changing it.`] : []),
        '',
        body.trim(),
        '',
        `WHEN DONE OR BLOCKED, write one report to ${rep} for ${returnTo}: the commits, each verification command with what it printed, and what remains. Its LAST line is exactly \`RESULT ${code} done|stopped|failed: <one line>\`. An unattended run cannot use SendMessage, so the file is the only return channel.`,
        // [measured 2026-09-26] a worker ended its turn on a question. Nobody
        // watches an unattended session, so it sat idle with no RESULT line
        // and read as still running until a coordinator opened it by hand.
        `Never end your turn with a question: nobody is watching this session to answer it. When you need a decision, write the report with its last line \`RESULT ${code} stopped: <the question and the options>\`, then end.`,
        // A headless run has no scheduled task behind it, so the line would name one that does not exist.
        ...(channel === 'headless' ? [] : [`Do not delete scheduled task ${taskId}. Deleting it archives this session; the coordinator deletes it after reading your report.`]),
        '',
    ].join('\n');
}

/** Whether delete_scheduled_task is safe for a record, given the run's status. */
function decideSettle(record, runStatus, reportRead) {
    if (!RUN_STATUSES.includes(runStatus)) fault('usage', `--run-status must be one of ${RUN_STATUSES.join(', ')}`);
    if (record.state === 'composed') return { deleteSafe: false, reason: 'no run recorded: run_scheduled_task, then record its session id' };
    if (record.state === 'queued') return { deleteSafe: false, reason: 'queued and never launched: there is no run to settle' };
    if (record.state === 'deleted') return { deleteSafe: false, reason: 'already deleted' };
    if (record.state === 'closed') return { deleteSafe: false, reason: 'already closed' };
    if (record.state === 'retired') return { deleteSafe: false, reason: 'retired before it ran: there is no run to settle' };
    if (record.state === 'held') return { deleteSafe: false, reason: 'held after a refused login: its attempt is recorded, and release returns it to queued' };
    if (runStatus === 'running') return { deleteSafe: false, reason: 'the run is still going, and deleting the task archives its session' };
    if (!reportRead) return { deleteSafe: false, reason: `the run ${runStatus} but its result was not read: read list_events for ${record.sessionId}, then pass --report-read` };
    return { deleteSafe: true, reason: `the run ${runStatus} and its result was read` };
}

function resolveRepo(raw) {
    let repo;
    try { repo = fs.realpathSync.native(raw); } catch { fault('not-a-repo', `${raw} does not exist`); }
    const top = git(repo, ['rev-parse', '--show-toplevel']);
    if (top.status !== 0 || !sameDir(top.stdout, repo)) fault('not-a-repo', `${repo} is not the top of a git work tree`);
    return repo;
}

function checkBase(base) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(base)) fault('bad-base', `base ${base} is not a plain ref name`);
    return base;
}

function readBrief(file) {
    const body = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : fault('brief-missing', `${file} does not exist`);
    if (!body.trim()) fault('brief-empty', `${file} is empty`);
    return body;
}

// `[measured 2026-10-30]` the judge accepted 4 of 62 results, and the acceptance
// gate refused all 4 with no-criteria: briefs carried a "## Acceptance" section
// in prose, which the receipt parser does not read. A brief is now checked where
// it is written, so a worker never starts on work nothing can verify.
const CRITERIA_SHAPE = 'a section headed "Acceptance criteria" whose criteria are bullets with an id (- AC1: ...), each with an indented check: line';

/**
 * The acceptance contract a brief carries: { criteria } when acceptance-receipt.js
 * parses one, { criteria: 0, criteriaWaived } with --without-criteria, else a refusal.
 */
function briefContract(body, waiver) {
    let parsed;
    try { parsed = acceptance.parseCriteria(body); } catch (e) { fault(e.publicCode || 'bad-criteria', e.message); }
    const { criteria } = parsed;
    const bare = criteria.filter((c) => !c.check);
    if (bare.length) fault('criterion-without-check', `criterion ${bare.map((c) => c.id).join(', ')} has no check: line; the brief needs ${CRITERIA_SHAPE}`);
    if (criteria.length) {
        if (waiver !== undefined) fault('usage', `--without-criteria contradicts the brief's ${criteria.length} acceptance criteria`);
        return { criteria: criteria.length };
    }
    if (waiver === undefined) {
        const near = /^\s{0,3}#{1,6}\s*acceptance\b/im.test(body) ? ' Its acceptance heading is not "Acceptance criteria", so the parser reads nothing under it.' : '';
        fault('no-criteria', `the brief names no acceptance criteria the receipt gate can verify. It needs ${CRITERIA_SHAPE}.${near} `
            + 'Pass --without-criteria "<reason>" to queue it anyway: its accept then needs --accept-without-receipt.');
    }
    if (!String(waiver).trim()) fault('usage', '--without-criteria needs a reason');
    return { criteria: 0, criteriaWaived: String(waiver).trim() };
}

/**
 * PINNED ACCEPTANCE TESTS. A brief names the test files that decide whether the
 * work is done, and the record keeps each one's blob sha at the base. A worker
 * that edits the test to get green still reports green, and a judge reading the
 * report accepts it, so `verdict --decision accept` compares those blobs against
 * the worker's result head and refuses on any difference or deletion.
 */
function resolvePins(raw, repo, base) {
    if (raw === undefined) return {};
    const paths = String(raw).split(',').map((s) => slashes(s.trim())).filter(Boolean);
    if (!paths.length) fault('bad-pin', '--pin needs at least one repo-relative path');
    const baseSha = git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
    if (baseSha.status !== 0) fault('base-unresolved', `${base} does not resolve in ${repo}, so the pinned tests cannot be read there; fetch first`);
    const pins = [];
    for (const p of [...new Set(paths)]) {
        if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.split('/').some((seg) => seg === '..' || seg === '.')) {
            fault('bad-pin', `pin ${p} must be a plain repo-relative path`);
        }
        const blob = git(repo, ['rev-parse', '--verify', '--quiet', `${baseSha.stdout}:${p}`]);
        const type = blob.status === 0 ? git(repo, ['cat-file', '-t', blob.stdout]).stdout : '';
        if (type !== 'blob') fault('pin-missing', `pin ${p} is not a file at ${base} (${baseSha.stdout.slice(0, 12)})`);
        pins.push({ path: p, blob: blob.stdout });
    }
    return { pins, pinBase: baseSha.stdout };
}

/**
 * The commits that can stand for the worker's result: a --head the caller names,
 * else the local branch and its origin copy. The branch can be gone locally and
 * still pushed, so an origin branch git has not fetched yet is fetched once.
 */
function resultHeads(rec, explicit) {
    const commit = (ref) => { const r = git(rec.repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return r.status === 0 ? r.stdout : null; };
    if (explicit) {
        const sha = commit(explicit);
        if (!sha) fault('bad-head', `--head ${explicit} is not a commit in ${rec.repo}`);
        return [{ sha, source: 'flag' }];
    }
    const local = () => [
        { sha: commit(`refs/heads/${rec.branch}`), source: 'local branch' },
        { sha: commit(`refs/remotes/origin/${rec.branch}`), source: 'origin branch' },
    ].filter((h) => h.sha);
    let heads = local();
    if (!heads.length) {
        git(rec.repo, ['fetch', '--quiet', 'origin', `+refs/heads/${rec.branch}:refs/remotes/origin/${rec.branch}`], FETCH_TIMEOUT_MS);
        heads = local();
    }
    return heads;
}

/** unchanged, changed (with each path and why) or unchecked (no head to read). */
function checkPins(rec, explicitHead) {
    const pins = rec.pins || [];
    let heads;
    try { heads = resultHeads(rec, explicitHead); } catch (e) { if (e.publicCode === 'bad-head') throw e; heads = []; }
    if (!heads.length) {
        return { state: 'unchecked', base: rec.pinBase || null, head: null, headSource: null, changed: [],
            why: `could not check the pinned tests: no result head for ${rec.branch} locally or on origin` };
    }
    const changed = [];
    for (const h of heads) {
        for (const p of pins) {
            const now = git(rec.repo, ['rev-parse', '--verify', '--quiet', `${h.sha}:${p.path}`]);
            const blob = now.status === 0 ? now.stdout : null;
            if (blob !== p.blob && !changed.some((c) => c.path === p.path)) changed.push({ path: p.path, head: h.sha, how: blob ? 'edited' : 'deleted' });
        }
    }
    return { state: changed.length ? 'changed' : 'unchanged', base: rec.pinBase || null, head: heads[0].sha, headSource: heads[0].source,
        heads: heads.map((h) => ({ sha: h.sha, source: h.source })), checked: pins.length, changed };
}

/**
 * Run before an accept is written. follow-up and escalate never reach it. Returns
 * what to store on the verdict, or faults pin-changed / pin-unchecked unless the
 * caller gave --allow-pin-change with a reason.
 */
function gatePins(rec, { decision, allow, head }) {
    if (allow !== undefined && decision !== 'accept') fault('usage', '--allow-pin-change applies only to --decision accept');
    if (decision !== 'accept' || !Array.isArray(rec.pins) || !rec.pins.length) return null;
    const pc = checkPins(rec, head);
    if (pc.state === 'unchanged' || allow !== undefined) return { pinCheck: pc, ...(allow !== undefined ? { allowPinChange: String(allow).slice(0, 2000) } : {}) };
    const override = 'pass --allow-pin-change "<reason>" to accept anyway';
    if (pc.state === 'unchecked') fault('pin-unchecked', `${pc.why}; name it with --head <sha> or ${override}`);
    const list = pc.changed.map((c) => `${c.path} (${c.how})`).join(', ');
    fault('pin-changed', `pinned test(s) changed between base ${String(pc.base).slice(0, 12)} and head ${pc.changed[0].head.slice(0, 12)}: ${list}; ${override}`);
}

/**
 * ACCEPTANCE RECEIPTS. An accept is recorded only on a receipt acceptance-receipt.js
 * verified for this attempt and this result tree, from the brief the ledger bound.
 * The worker's report, however it reads, is never that evidence. A refusal faults
 * with the gate's named reason (acceptance.REFUSALS). The Brain or the operator can
 * override with --accept-without-receipt "<reason>", stored beside the refusal it
 * overrode. A judge cannot: its accept reads only the worker's text.
 */
function gateReceipt(rec, { decision, by, allow, head }) {
    if (allow !== undefined && decision !== 'accept') fault('usage', '--accept-without-receipt applies only to --decision accept');
    if (allow !== undefined && by === 'judge') fault('usage', '--accept-without-receipt is refused for --by judge: a judge accept needs a verified receipt');
    if (decision !== 'accept') return null;
    const g = acceptance.gate(rec, { head });
    if (g.ok) return { receipt: g.receipt };
    if (allow !== undefined) return { receiptCheck: { code: g.code, why: g.why }, acceptWithoutReceipt: String(allow).slice(0, 2000) };
    fault(g.code, `${g.why}; run acceptance-receipt.js verify --task-id ${rec.taskId}${by === 'judge' ? '' : ', or pass --accept-without-receipt "<reason>"'}`);
}

/**
 * Nothing already claims the slug: not the worktree path, the local branch, the
 * origin branch, nor another active ledger record. `self` is the task being
 * launched, whose own queued record is not a claim against itself.
 */
function checkUnclaimed(repo, slug, taskId, ledger, self = null) {
    const branch = `claude/${slug}`;
    const worktree = path.join(repo, '.claude', 'worktrees', slug);
    if (fs.existsSync(worktree)) fault('worktree-exists', `${worktree} already exists`);
    if (git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0) fault('branch-exists', `local branch ${branch} already exists`);
    // Exit 2 is the only answer that means absent. Anything else, including an
    // unreachable origin, is treated as a claim, because a guessed "free" is the
    // expensive mistake: two sessions pushing one branch.
    const remote = git(repo, ['ls-remote', '--exit-code', '--heads', 'origin', branch], FETCH_TIMEOUT_MS);
    if (remote.status === 0) fault('remote-branch-exists', `origin already has ${branch}`);
    if (remote.status !== 2) fault('origin-unreadable', `ls-remote origin exited ${remote.status}: ${remote.stderr}`);
    checkLedgerFree(ledger, repo, slug, taskId, self);
    return { branch, worktree };
}

function checkLedgerFree(ledger, repo, slug, taskId, self = null) {
    const active = ledger.records.filter((r) => ACTIVE.includes(r.state) && r.taskId !== self);
    if (active.some((r) => r.taskId === taskId)) fault('task-id-in-use', `task ${taskId} has an active ledger record`);
    if (active.some((r) => sameDir(r.repo, repo) && r.slug === slug)) fault('ledger-collision', `slug ${slug} is active for ${repo}`);
}

function scratchFor(taskId) { return path.join(claudePaths.configDir(), 'autodev', 'reports', taskId); }

function brief(opts) {
    for (const k of ['repo', 'slug', 'brief-file', 'return']) if (!opts[k]) fault('usage', `--${k} is required for brief`);
    if (!SLUG.test(opts.slug)) fault('bad-slug', `slug must match ${SLUG}`);
    const taskId = opts['task-id'] || `worker-${opts.slug}`;
    if (!SLUG.test(taskId)) fault('bad-task-id', `task id must match ${SLUG}`);
    const base = checkBase(opts.base || 'origin/main');
    const repo = resolveRepo(opts.repo);
    if (git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).status !== 0) fault('base-unresolved', `${base} does not resolve in ${repo}; fetch first`);
    const body = readBrief(opts['brief-file']);
    const contract = briefContract(body, opts['without-criteria']);
    const pinned = resolvePins(opts.pin, repo, base);

    const ledgerFile = opts.ledger || defaultLedger();
    return withLock(ledgerFile, () => {
        const ledger = readLedger(ledgerFile);
        const { branch, worktree } = checkUnclaimed(repo, opts.slug, taskId, ledger);
        const returnTo = opts.return;
        // [measured 2026-09-22] a worker told only "a new worktree" and `> f.log`
        // put both in the directory holding the checkouts. Name the scratch home.
        const scratch = scratchFor(taskId);
        const report = opts.report ? path.resolve(opts.report) : path.join(scratch, 'REPORT.md');
        const prompt = composePrompt({ repo, worktree, branch, base, taskId, returnTo, report, slug: opts.slug, body, scratch, pins: pinned.pins });
        // The acceptance gate reads the criteria from this copy and checks it against the hash.
        fs.mkdirSync(scratch, { recursive: true });
        const briefFile = path.join(scratch, 'BRIEF.md');
        fs.writeFileSync(briefFile, body);
        const record = {
            taskId, repo, slug: opts.slug, branch, worktree, base, returnTo, report, state: 'composed', ...pinned, ...contract,
            briefFile, briefSha256: crypto.createHash('sha256').update(body).digest('hex'),
            composedAt: new Date().toISOString(), ...stamp('composed'),
            promptSha256: crypto.createHash('sha256').update(prompt).digest('hex'),
        };
        ledger.records = ledger.records.filter((r) => r.taskId !== taskId).concat(record);
        writeLedger(ledgerFile, ledger);
        return {
            ledger: ledgerFile,
            record,
            createScheduledTask: { taskId, title: opts.title || `Worker: ${opts.slug}`, description: `Unattended worker for ${opts.slug} (one-off run)`, prompt },
            next: ['create_scheduled_task with createScheduledTask (no cronExpression, no fireAt)', `run_scheduled_task ${taskId}`, `record --task-id ${taskId} --session <returned id>`],
        };
    });
}

/**
 * Queue a brief for the headless channel. The target checks that cannot go
 * stale (repo, slug, base spelling, brief, dependencies, ledger claims) run now;
 * the ones that can (base resolves, worktree, branches) run again at launch.
 */
/** --phase is one of phase-tag.js PHASES, or the enqueue is refused. */
function requirePhase(v) {
    if (!phaseTag.valid(v)) fault('bad-phase', `--phase must be one of ${phaseTag.PHASES.join('|')}, not ${JSON.stringify(v)}`);
    return v;
}

function enqueue(opts) {
    for (const k of ['repo', 'slug', 'brief-file', 'return']) if (!opts[k]) fault('usage', `--${k} is required for enqueue`);
    authority.launchMode(opts['permission-mode']);
    if (!SLUG.test(opts.slug) || opts.slug.length > HEADLESS_SLUG_MAX) {
        fault('bad-slug', `slug must match ${SLUG} and be at most ${HEADLESS_SLUG_MAX} characters, because it becomes the headless worker code`);
    }
    const taskId = opts['task-id'] || `worker-${opts.slug}`;
    if (!SLUG.test(taskId)) fault('bad-task-id', `task id must match ${SLUG}`);
    const base = checkBase(opts.base || 'origin/main');
    const repo = resolveRepo(opts.repo);
    const body = readBrief(opts['brief-file']);
    const contract = briefContract(body, opts['without-criteria']);
    // Read now so a bad pin is refused at enqueue, and again at launch against the base the worker starts from.
    const pinned = resolvePins(opts.pin, repo, base);
    const after = opts.after ? opts.after.split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (after.includes(taskId)) fault('bad-dependency', `task ${taskId} cannot wait on itself`);
    const launchOpts = {
        model: opts.model || null,
        effort: opts.effort || null,
        // A worker never launches with bypassPermissions: worker-authority.js refuses it, here at enqueue and again at start.
        permissionMode: authority.launchMode(opts['permission-mode']),
        configDir: opts['config-dir'] || null,
        // An explicit phase or none. An invalid one is refused here, never queued as build.
        phase: opts.phase === undefined ? null : requirePhase(opts.phase),
    };
    const ledgerFile = opts.ledger || defaultLedger();
    return withLock(ledgerFile, () => {
        const ledger = readLedger(ledgerFile);
        for (const dep of after) if (!ledger.records.some((r) => r.taskId === dep)) fault('unknown-dependency', `--after names ${dep}, which has no ledger record`);
        checkLedgerFree(ledger, repo, opts.slug, taskId);
        const scratch = scratchFor(taskId);
        fs.mkdirSync(scratch, { recursive: true });
        const briefFile = path.join(scratch, 'BRIEF.md');
        fs.writeFileSync(briefFile, body);
        const record = {
            taskId, repo, slug: opts.slug, branch: `claude/${opts.slug}`, worktree: path.join(repo, '.claude', 'worktrees', opts.slug), base,
            returnTo: opts.return, report: path.join(scratch, 'REPORT.md'), state: 'queued', channel: 'headless',
            title: opts.title || `Worker: ${opts.slug}`, queuedAt: new Date().toISOString(), after, briefFile,
            briefSha256: crypto.createHash('sha256').update(body).digest('hex'), launch: launchOpts, ...pinned, ...contract,
        };
        ledger.records = ledger.records.filter((r) => r.taskId !== taskId).concat(record);
        writeLedger(ledgerFile, ledger);
        return { ledger: ledgerFile, record };
    });
}

/**
 * Where a dependency stands: `ok` once it finished, succeeded and was accepted;
 * `pending` while that can still happen with no person; `blocked` when only a
 * person can move it (it failed, was retired, or its verdict was not accept).
 */
function dependencyState(dep) {
    if (!dep) return { state: 'blocked', reason: 'no ledger record' };
    if (dep.state === 'retired') return { state: 'blocked', reason: `${dep.taskId} was retired` };
    // A held run waits on a person or a login, so its dependants say so instead of waiting silently.
    if (dep.state === 'held') return { state: 'blocked', reason: `${dep.taskId} is held: ${(dep.held && dep.held.reason) || 'no reason recorded'}` };
    if (dep.state === 'queued' && dep.deferred && dep.deferred.retryAfter) {
        return { state: 'pending', reason: `${dep.taskId} is queued, deferred until ${dep.deferred.retryAfter}` };
    }
    if (!FINISHED.includes(dep.state)) return { state: 'pending', reason: `${dep.taskId} is ${dep.state}` };
    if (dep.runStatus !== 'succeeded') return { state: 'blocked', reason: `${dep.taskId} ${dep.runStatus || 'ended with no run status'}` };
    if (!dep.verdict) return { state: 'pending', reason: `${dep.taskId} awaits a verdict` };
    if (dep.verdict.decision !== 'accept') return { state: 'blocked', reason: `${dep.taskId} verdict ${dep.verdict.decision}` };
    return { state: 'ok', reason: `${dep.taskId} accepted` };
}

/**
 * Which queued tasks may start now. Pure: the ledger's records and the clock in,
 * the plan out, so a suite can drive every branch without a process.
 * Queued tasks go first-in first-out. A started record of either channel holds a
 * concurrency slot, and every launch in the last hour spends one of the hour's.
 */
function planStarts(records, { now = Date.now(), maxConcurrent = 2, maxPerHour = 2 } = {}) {
    const byId = new Map(records.map((r) => [r.taskId, r]));
    const running = records.filter((r) => r.state === 'started').length;
    const launchedLastHour = records.filter((r) => {
        const at = Date.parse(r.launchedAt || '');
        return Number.isFinite(at) && now - at < HOUR_MS && now >= at;
    }).length;
    let slots = Math.max(0, Math.min(maxConcurrent - running, maxPerHour - launchedLastHour));
    const slotsAtStart = slots;
    const ready = []; const pending = []; const blocked = []; const capped = [];
    const queued = records.filter((r) => r.state === 'queued')
        .sort((a, b) => String(a.queuedAt).localeCompare(String(b.queuedAt)));
    for (const rec of queued) {
        const attempts = (rec.lastLaunchError && rec.lastLaunchError.attempts) || 0;
        if (attempts >= MAX_LAUNCH_ATTEMPTS) { blocked.push({ taskId: rec.taskId, reason: `launch refused ${attempts} times, last: ${rec.lastLaunchError.code}` }); continue; }
        const retryAt = rec.deferred ? Date.parse(rec.deferred.retryAfter || '') : NaN;
        if (Number.isFinite(retryAt) && retryAt > now) {
            pending.push({ taskId: rec.taskId, reason: `deferred until ${rec.deferred.retryAfter}: ${String(rec.deferred.reason || '').slice(0, 200)}` });
            continue;
        }
        const deps = (rec.after || []).map((id) => ({ id, ...dependencyState(byId.get(id)) }));
        const stuck = deps.filter((d) => d.state === 'blocked');
        if (stuck.length) { blocked.push({ taskId: rec.taskId, reason: stuck.map((d) => `${d.id}: ${d.reason}`).join('; ') }); continue; }
        const waiting = deps.filter((d) => d.state === 'pending');
        if (waiting.length) { pending.push({ taskId: rec.taskId, reason: waiting.map((d) => d.reason).join('; ') }); continue; }
        if (slots > 0) { ready.push(rec.taskId); slots--; } else capped.push(rec.taskId);
    }
    return { ready, pending, blocked, capped, running, launchedLastHour, slots: slotsAtStart, maxConcurrent, maxPerHour };
}

function capOpt(opts, key, fallback) {
    if (opts[key] === undefined) return fallback;
    const n = Number(opts[key]);
    if (!Number.isInteger(n) || n < 0) fault('usage', `--${key} must be a whole number`);
    return n;
}

/** The pointer prompt: the composed prompt goes in a file, since headless-worker passes the prompt in argv. */
function pointerPrompt(promptFile) {
    return `Read ${slashes(promptFile)} in full with the Read tool before anything else, then follow it exactly. `
        + 'It is your whole brief, and its STEP 0 comes first.\n';
}

function defaultHeadlessWorker() { return path.join(__dirname, 'headless-worker.js'); }

/** The argv for `headless-worker.js start`, from a queued record and the launch flags. */
function headlessArgs(rec, files, opts) {
    const l = rec.launch || {};
    const args = [opts['headless-worker'] ? path.resolve(opts['headless-worker']) : defaultHeadlessWorker(), 'start',
        '--code', rec.slug, '--prompt-file', files.pointer, '--log', files.log, '--report', rec.report, '--cwd', rec.repo,
        '--permission-mode', l.permissionMode || authority.LAUNCH_MODE];
    if (l.model) args.push('--model', l.model);
    if (l.effort) args.push('--effort', l.effort);
    if (l.configDir) args.push('--config-dir', l.configDir);
    // A record queued before --phase existed, or with an unknown value, launches untagged rather than refused.
    if (phaseTag.valid(l.phase)) args.push('--phase', l.phase);
    if (opts['claude-bin']) args.push('--claude-bin', opts['claude-bin']);
    // The worker reads its brief through a pointer, so headless-worker cannot see
    // which tool families the brief names: launch passes them.
    if (files.keepTools && files.keepTools.length) args.push('--keep-tools', files.keepTools.join(','));
    // The unattended attempt is the budget attempt: headless-worker reserves this id, and refuses one it has held before.
    if (files.attemptId) args.push('--attempt-id', files.attemptId);
    // The outbox the prompt names, so the worker and its supervisor agree on where the report is.
    if (files.outbox) args.push('--outbox', files.outbox);
    // An operator starting this one task on purpose has also decided about the usage-limit hold.
    if (opts['start-override'] !== undefined) args.push('--hold-override', String(opts['start-override']));
    if (opts.dev) args.push('--dev');
    if (opts['dry-run']) args.push('--dry-run');
    return args;
}

function parseHeadless(r) {
    if (r.error) return { ok: false, code: r.error.code === 'ETIMEDOUT' ? 'headless-timeout' : 'headless-spawn', message: r.error.message };
    let doc = null;
    try { doc = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop()); } catch { doc = null; }
    if (!doc || typeof doc.ok !== 'boolean') return { ok: false, code: 'headless-unparseable', message: `exit ${r.status}: ${String(r.stdout || r.stderr).slice(0, 300)}` };
    if (!doc.ok) return { ok: false, code: String((doc.error && doc.error.code) || 'unknown'), message: String((doc.error && doc.error.message) || '') };
    return { ok: true, value: doc.value };
}

/**
 * A start that timed out can still have spawned its supervisor. If the headless
 * ledger holds a run of this code begun after the spawn, the task started: record
 * it, or the next ticks refuse on code-active and nothing ever closes the run.
 */
function recoverTimedOutStart(code, spawnedAt, file = path.join(claudePaths.configDir(), 'autodev', 'headless-workers.json')) {
    let records;
    try { records = readHeadlessLedger(file).records; } catch { return null; }
    const run = records.filter((h) => h.code === code && Date.parse(h.startedAt || '') >= spawnedAt - 5000).pop();
    return run ? { ok: true, value: { supervisorPid: run.pid || null, ledger: file, record: run, recovered: true } } : null;
}

/**
 * Start one queued task as a headless worker. The brief checks run again,
 * because a worktree, branch or origin branch can have appeared since enqueue.
 * A refusal anywhere leaves the record queued with lastLaunchError and an
 * attempt count, and is rethrown so the caller sees exit 1.
 */
/**
 * The start mode of the brain-judge switch beside this ledger, or null when none
 * was ever written. brain-judge.js owns the file. The gate lives here, in the one
 * command that starts anything, because a routine that called launch directly
 * ran a real attempt while the switch said dry. An unreadable file reads off.
 */
function startSwitchOf(ledgerFile) {
    const file = path.join(path.dirname(ledgerFile), 'brain-judge', 'switch.json');
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : 'off'; }
    try { const raw = JSON.parse(text); return raw && ['off', 'dry', 'live'].includes(raw.start) ? raw.start : 'off'; } catch { return 'off'; }
}

function launch(opts) {
    if (!opts['task-id']) fault('usage', '--task-id is required');
    const ledgerFile = opts.ledger || defaultLedger();
    const dry = opts['dry-run'] === true;
    const first = readLedger(ledgerFile);
    const pre = findRecord(first, opts['task-id']);
    if (pre.state !== 'queued') fault('bad-state', `task ${pre.taskId} is ${pre.state}, not queued`);
    const startMode = startSwitchOf(ledgerFile);
    if (!dry && startMode !== null && startMode !== 'live' && opts['start-override'] === undefined) {
        fault('start-not-live', `the start switch says ${startMode}, so nothing starts. brain-judge.js switch --start live opens it; --start-override "<reason>" starts this one task`);
    }
    const fetched = git(pre.repo, ['fetch', '--quiet', 'origin'], FETCH_TIMEOUT_MS);
    return withLock(ledgerFile, () => {
        const ledger = readLedger(ledgerFile);
        const rec = findRecord(ledger, opts['task-id']);
        const refuse = (e) => {
            // Only a queued record carries an attempt count: a refusal because the
            // record already moved on must not write onto a record that ran.
            if (!dry && rec.state === 'queued') {
                const code = e.publicCode || 'internal';
                const transient = TRANSIENT_LAUNCH_CODES.includes(code);
                const attempts = ((rec.lastLaunchError && rec.lastLaunchError.attempts) || 0) + (transient ? 0 : 1);
                rec.lastLaunchError = { code, message: e.message, at: new Date().toISOString(), attempts, transient };
                writeLedger(ledgerFile, ledger);
            }
            throw e;
        };
        try {
            if (rec.state !== 'queued') fault('bad-state', `task ${rec.taskId} is ${rec.state}, not queued`);
            // headless-worker refuses a paid key too; checking the env it would build here fails before any worktree, prompt file or child exists.
            try { paidKeys.assertSubscriptionEnv(authority.childEnv(process.env, { kind: 'builder' }).env, { allow: paidKeys.allowedByEnv(process.env) }); } catch (e) { fault('paid-key-refused', e.message); }
            resolveRepo(rec.repo);
            if (fetched.status !== 0) fault('fetch-failed', `git fetch origin exited ${fetched.status}: ${fetched.stderr}`);
            if (git(rec.repo, ['rev-parse', '--verify', '--quiet', `${rec.base}^{commit}`]).status !== 0) fault('base-unresolved', `${rec.base} does not resolve in ${rec.repo}`);
            const { branch, worktree } = checkUnclaimed(rec.repo, rec.slug, rec.taskId, ledger, rec.taskId);
            for (const dep of rec.after || []) {
                const d = dependencyState(ledger.records.find((r) => r.taskId === dep));
                if (d.state !== 'ok') fault('dependency-unmet', `${dep}: ${d.reason}`);
            }
            const body = readBrief(rec.briefFile);
            const scratch = path.dirname(rec.briefFile);
            // [measured 2026-11-05] dontAsk refuses Write and Bash writes under the config dir, and no
            // --add-dir or allow rule lifts it, so a prompt naming the ledger REPORT.md left the
            // clock-smoke-1105 worker with nowhere to report. The worker writes in its outbox, the
            // paths headless-worker's supervisor copies to the ledger, and launch passes that outbox.
            const outbox = path.resolve(defaultOutbox(rec.slug, rec.report));
            const own = workerPaths({ outbox, report: rec.report, code: rec.slug });
            // The base can have moved since enqueue: pin the blobs the worker's worktree will start from.
            const pinned = rec.pins && rec.pins.length ? resolvePins(rec.pins.map((p) => p.path).join(','), rec.repo, rec.base) : {};
            const prompt = composePrompt({ repo: rec.repo, worktree, branch, base: rec.base, taskId: rec.taskId, returnTo: rec.returnTo,
                report: own.report, slug: rec.slug, body, scratch: own.scratch, channel: 'headless', pins: pinned.pins });
            const files = { prompt: path.join(scratch, 'PROMPT.md'), pointer: path.join(scratch, 'POINTER.md'), log: path.join(scratch, 'worker.log'), keepTools: namedTools(prompt), attemptId: crypto.randomUUID(), outbox };
            fs.writeFileSync(files.prompt, prompt);
            fs.writeFileSync(files.pointer, pointerPrompt(files.prompt));
            // --model and --effort on launch override the queued values, and the
            // record keeps what the worker actually ran on.
            const launchOpts = { ...(rec.launch || {}) };
            if (opts.model) launchOpts.model = opts.model;
            if (opts.effort) launchOpts.effort = opts.effort;
            const args = headlessArgs({ ...rec, launch: launchOpts }, files, opts);
            const spawnedAt = Date.now();
            const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: LAUNCH_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            let h = parseHeadless(r);
            if (!h.ok && h.code === 'headless-timeout' && !dry) h = recoverTimedOutStart(rec.slug, spawnedAt) || h;
            if (!h.ok) fault(h.code, `headless-worker start refused: ${h.message}`);
            if (dry) return { ledger: ledgerFile, dryRun: true, taskId: rec.taskId, files, headless: h.value };
            const at = new Date().toISOString();
            Object.assign(rec, pinned, {
                state: 'started', startedAt: at, launchedAt: at, launch: launchOpts, attemptId: files.attemptId,
                promptSha256: crypto.createHash('sha256').update(prompt).digest('hex'),
                headless: { code: rec.slug, pid: h.value.supervisorPid || null, log: files.log, ledger: h.value.ledger || null,
                    startedAt: (h.value.record && h.value.record.startedAt) || null, version: (h.value.record && h.value.record.version) || null,
                    keepTools: files.keepTools || [] },
            });
            if (opts['start-override'] !== undefined) rec.startOverride = { at, reason: String(opts['start-override']).slice(0, 500), switch: startMode };
            delete rec.lastLaunchError;
            delete rec.deferred;
            writeLedger(ledgerFile, ledger);
            return { ledger: ledgerFile, record: rec, files };
        } catch (e) { return refuse(e); }
    });
}

// A copy inside the plugin cache is the install the run session boots on, so
// its manifest names the release. A checkout copy names the checkout's
// version, and `dev` says so.
function stamp(prefix) {
    const placement = scriptPlacement(__filename);
    return { [`${prefix}Version`]: placement.version, [`${prefix}Dev`]: !placement.installed };
}

/** The headless run a closed record points at, or null when its ledger has none. */
function closedRunOf(rec, code) {
    const h = rec.headless || {};
    try {
        return readHeadlessLedger(h.ledger).records.find((r) => r.code === h.code && r.startedAt === h.startedAt) || null;
    } catch (e) { return fault(code, `the headless ledger ${h.ledger || '(none)'} could not be read (${e.publicCode || e.code || e.message})`); }
}

/**
 * How a closed run settled, or null. The headless ledger drops a settled run after
 * seven days, so an older one reads from what reconcile stored on the record, which
 * is exactly `SETTLED: settled <result>`. Any other reason names no result.
 */
function settledResultOf(rec, run) {
    if (run) return run.state === 'settled' ? run.result : null;
    const stored = /^SETTLED: settled ([a-z-]+)$/.exec(rec.settleReason || '');
    return stored ? stored[1] : null;
}

/**
 * The capacity line a run's worker.log ends on, or ''. A run settled before its
 * blocker was recorded keeps the evidence only there. A deferred run never started
 * claude, so its log is a few lines: a real run's transcript is never read for this.
 */
function loggedDeferral(rec, run) {
    const file = (run && run.log) || (rec.headless && rec.headless.log);
    try {
        if (!file || fs.statSync(file).size > 64 * 1024) return '';
        const text = fs.readFileSync(file, 'utf8');
        const line = text.match(/^CAPACITY_DEFERRED=.*$/m);
        return line && /^CLAUDE_EXIT=-1\s*$/m.test(text) ? line[0] : '';
    } catch { return ''; }
}

function livePid(rec, run) {
    const alive = (pid) => {
        if (!Number.isInteger(pid) || pid <= 0) return false;
        try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
    };
    return [run && run.pid, run && run.supervisorPid, rec.headless && rec.headless.pid].find(alive) || null;
}

/**
 * What a closed run left that another attempt would collide with or orphan: its
 * worktree, and its branch locally and on origin with the commits past its base.
 * Only exit 2 from ls-remote means absent, so an unreachable origin refuses.
 */
function runLeftovers(rec) {
    const branch = rec.branch || `claude/${rec.slug}`;
    const worktree = rec.worktree || path.join(rec.repo, '.claude', 'worktrees', rec.slug);
    const local = git(rec.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
    const remote = git(rec.repo, ['ls-remote', '--exit-code', '--heads', 'origin', branch], FETCH_TIMEOUT_MS);
    if (remote.status !== 0 && remote.status !== 2) fault('origin-unreadable', `ls-remote origin exited ${remote.status}: ${remote.stderr}`);
    const localHead = local.status === 0 ? local.stdout : null;
    const remoteHead = remote.status === 0 ? remote.stdout.split(/\s/)[0] : null;
    const head = localHead || remoteHead;
    const base = rec.base || 'origin/main';
    let ahead = 0;
    if (head) {
        const count = git(rec.repo, ['rev-list', '--count', `${base}..${head}`]);
        if (count.status !== 0) fault('branch-unreadable', `cannot count ${branch} past ${base}: ${count.stderr}`);
        ahead = Number(count.stdout);
    }
    return { branch, base, worktree, worktreeExists: fs.existsSync(worktree), localHead, remoteHead, ahead };
}

function mutate(opts, fn) {
    if (!opts['task-id']) fault('usage', '--task-id is required');
    const ledgerFile = opts.ledger || defaultLedger();
    return withLock(ledgerFile, () => {
        const ledger = readLedger(ledgerFile);
        const rec = findRecord(ledger, opts['task-id']);
        const value = fn(rec);
        writeLedger(ledgerFile, ledger);
        return { ledger: ledgerFile, record: rec, ...value };
    });
}

// A judge accept refused only because nobody had run the receipt yet. Reconcile
// can run it, so the judge's follow-up keeps the accept it deferred.
// `[measured 2026-10-30]` reconcile skipped every record with a verdict, so these
// follow-ups stayed open until a person accepted them by hand.
const DEFERRABLE = ['receipt-missing', 'receipt-other-attempt'];

/** The accept a judge follow-up deferred for an unrun receipt, or null. */
function deferredAcceptOf(rec) {
    const v = rec && rec.verdict;
    if (!v || v.by !== 'judge' || v.decision !== 'follow-up' || !v.deferredAccept) return null;
    return DEFERRABLE.includes(v.deferredAccept.gate) ? v.deferredAccept : null;
}

function deferredOpt(opts, by, decision) {
    const gate = opts['deferred-accept'];
    if (gate === undefined && opts['deferred-reason'] === undefined) return null;
    if (by !== 'judge' || decision !== 'follow-up') fault('usage', '--deferred-accept applies only to --by judge --decision follow-up');
    if (!DEFERRABLE.includes(gate)) fault('usage', `--deferred-accept must be one of ${DEFERRABLE.join(', ')}`);
    const reason = String(opts['deferred-reason'] || '').trim();
    if (!reason) fault('usage', '--deferred-accept needs --deferred-reason, the accept the judge would have written');
    return { gate, reason: reason.slice(0, 2000) };
}

/**
 * Record a verdict. A judge never replaces a standing verdict; the Brain or the
 * operator can. The one exception is a judge accept over the judge's own deferred
 * follow-up, which still meets the pin and receipt gates.
 */
function applyVerdict(rec, { decision, reason, by = 'brain', at = new Date().toISOString(), pins = null, deferred = null }) {
    if (!DECISIONS.includes(decision)) fault('usage', `--decision must be one of ${DECISIONS.join(', ')}`);
    if (!VERDICT_BY.includes(by)) fault('usage', `--by must be one of ${VERDICT_BY.join(', ')}`);
    if (!reason || !String(reason).trim()) fault('usage', '--reason is required');
    if (!FINISHED.includes(rec.state)) fault('bad-state', `task ${rec.taskId} is ${rec.state}; a verdict needs a finished run`);
    const reopens = by === 'judge' && decision === 'accept' && deferredAcceptOf(rec);
    if (rec.verdict && by === 'judge' && !reopens) return { applied: false, reason: `a ${rec.verdict.by} verdict (${rec.verdict.decision}) stands, and a judge never replaces one` };
    const previous = rec.verdict || null;
    rec.verdict = { decision, reason: String(reason).slice(0, 2000), by, at, ...(pins || {}), ...(deferred ? { deferredAccept: deferred } : {}),
        ...(reopens ? { supersedes: { decision: previous.decision, at: previous.at, gate: reopens.gate } } : {}) };
    return { applied: true, previous };
}

// The flags each command reads. `[measured 2026-10-08]` launch accepted --model
// and dropped it, so a worker the caller had pinned started on the default.
const COMMAND_FLAGS = {
    brief: ['repo', 'slug', 'brief-file', 'return', 'report', 'pin', 'base', 'task-id', 'title', 'without-criteria', 'ledger'],
    enqueue: ['repo', 'slug', 'brief-file', 'return', 'after', 'pin', 'base', 'task-id', 'title', 'model', 'effort', 'permission-mode', 'config-dir',
        'without-criteria', 'phase', 'ledger'],
    launch: ['task-id', 'model', 'effort', 'dry-run', 'start-override', 'headless-worker', 'claude-bin', 'dev', 'ledger'],
    record: ['task-id', 'session', 'ledger'],
    settle: ['task-id', 'run-status', 'report-read', 'reason', 'ledger'],
    deleted: ['task-id', 'ledger'],
    retire: ['task-id', 'reason', 'ledger'],
    hold: ['task-id', 'reason', 'ledger'],
    release: ['task-id', 'reason', 'ledger'],
    defer: ['task-id', 'reason', 'ledger'],
    requeue: ['task-id', 'reason', 'unreported', 'ledger'],
    salvage: ['task-id', 'reason', 'ledger'],
    verdict: ['task-id', 'decision', 'reason', 'by', 'head', 'allow-pin-change', 'accept-without-receipt', 'deferred-accept', 'deferred-reason', 'ledger'],
    ready: ['max-concurrent', 'max-per-hour', 'ledger'],
    status: ['task-id', 'ledger'],
};

function run(argv) {
    const opts = parseArgs(argv);
    if (opts.help) return { help: true };
    const cmd = opts._[0];
    const reads = COMMAND_FLAGS[cmd];
    const unread = reads ? Object.keys(opts).filter((k) => k !== '_' && !reads.includes(k)) : [];
    if (unread.length) fault('usage', `${cmd} does not read ${unread.map((k) => '--' + k).join(', ')}, so it would go unused`);
    if (cmd === 'brief') return brief(opts);
    if (cmd === 'enqueue') return enqueue(opts);
    if (cmd === 'launch') return launch(opts);
    if (cmd === 'record') {
        if (!opts.session || !SESSION.test(opts.session)) fault('bad-session', '--session must be a local_<uuid> id returned by run_scheduled_task');
        return mutate(opts, (rec) => {
            if (rec.state !== 'composed') fault('bad-state', `task ${rec.taskId} is ${rec.state}, not composed`);
            // `version` and `dev` under the names headless-worker.js records use.
            const { startedVersion: version, startedDev: dev } = stamp('started');
            Object.assign(rec, { state: 'started', sessionId: opts.session, startedAt: new Date().toISOString(), version, dev, attemptId: crypto.randomUUID() });
            return {};
        });
    }
    if (cmd === 'settle') {
        return mutate(opts, (rec) => {
            const decision = decideSettle(rec, opts['run-status'], opts['report-read'] === true);
            if (decision.deleteSafe && rec.channel === 'headless') {
                // No scheduled task stands behind a headless run: settling it is the end.
                Object.assign(rec, { state: 'closed', settledAt: new Date().toISOString(), runStatus: opts['run-status'], ...stamp('settled'), ...(opts.reason ? { settleReason: String(opts.reason).slice(0, 500) } : {}) });
                decision.reason += ', and a headless run has no scheduled task to delete: closed';
            } else if (decision.deleteSafe) {
                Object.assign(rec, { state: 'settled', settledAt: new Date().toISOString(), runStatus: opts['run-status'], ...stamp('settled') });
            }
            return { decision };
        });
    }
    if (cmd === 'deleted') {
        return mutate(opts, (rec) => {
            if (rec.channel === 'headless') fault('bad-state', `task ${rec.taskId} ran headless: there is no scheduled task to delete`);
            if (rec.state !== 'settled') fault('bad-state', `task ${rec.taskId} is ${rec.state}; settle it before deleting`);
            Object.assign(rec, { state: 'deleted', deletedAt: new Date().toISOString() });
            return {};
        });
    }
    if (cmd === 'retire') {
        return mutate(opts, (rec) => {
            if (!['composed', 'queued', 'held'].includes(rec.state)) fault('bad-state', `task ${rec.taskId} is ${rec.state}; retire is only for a record with no run behind it`);
            Object.assign(rec, { state: 'retired', retiredAt: new Date().toISOString(), reason: opts.reason || 'never ran' });
            return {};
        });
    }
    if (cmd === 'hold') {
        if (!opts.reason || !String(opts.reason).trim()) fault('usage', '--reason is required');
        return mutate(opts, (rec) => {
            if (rec.state !== 'started' || rec.channel !== 'headless') fault('bad-state', `task ${rec.taskId} is ${rec.state} on ${rec.channel || 'no'} channel; hold is only for a started headless run`);
            const at = new Date().toISOString();
            // The attempt is history, not a result: the worker never ran, so the
            // task keeps no runStatus and its launch count is untouched.
            rec.attempts = [...(Array.isArray(rec.attempts) ? rec.attempts : []), {
                attemptId: rec.attemptId || null, startedAt: rec.startedAt || null, launchedAt: rec.launchedAt || null,
                headless: rec.headless || null, outcome: 'auth-refused', reason: String(opts.reason).slice(0, 500), at,
            }];
            rec.held = { at, reason: String(opts.reason).slice(0, 500), configDir: (rec.launch && rec.launch.configDir) || null };
            rec.state = 'held';
            delete rec.attemptId; delete rec.startedAt; delete rec.headless;
            return {};
        });
    }
    if (cmd === 'release') {
        if (!opts.reason || !String(opts.reason).trim()) fault('usage', '--reason is required');
        return mutate(opts, (rec) => {
            if (rec.state !== 'held') fault('bad-state', `task ${rec.taskId} is ${rec.state}, not held`);
            rec.released = { at: new Date().toISOString(), reason: String(opts.reason).slice(0, 500), heldAt: rec.held ? rec.held.at : null };
            rec.state = 'queued';
            delete rec.held;
            return {};
        });
    }
    if (cmd === 'defer') {
        if (!opts.reason || !String(opts.reason).trim()) fault('usage', '--reason is required');
        return mutate(opts, (rec) => {
            if (rec.state !== 'started' || rec.channel !== 'headless') fault('bad-state', `task ${rec.taskId} is ${rec.state} on ${rec.channel || 'no'} channel; defer is only for a started headless run`);
            const at = new Date().toISOString();
            const history = Array.isArray(rec.attempts) ? rec.attempts : [];
            // The attempt is history, not a result: claude never started, so the
            // task keeps no runStatus and gets no verdict.
            rec.attempts = [...history, {
                attemptId: rec.attemptId || null, startedAt: rec.startedAt || null, launchedAt: rec.launchedAt || null,
                headless: rec.headless || null, outcome: 'capacity-deferred', reason: String(opts.reason).slice(0, 500), at,
            }];
            const count = rec.attempts.filter((x) => x.outcome === 'capacity-deferred').length;
            const wait = Math.min(DEFER_MAX_MS, DEFER_BASE_MS * 2 ** Math.min(count - 1, 10));
            rec.deferred = { at, reason: String(opts.reason).slice(0, 500), count, retryAfter: new Date(Date.parse(at) + wait).toISOString() };
            rec.state = 'queued';
            delete rec.attemptId; delete rec.startedAt; delete rec.headless;
            return { deferred: rec.deferred };
        });
    }
    if (cmd === 'requeue') {
        if (!opts.reason || !String(opts.reason).trim()) fault('usage', '--reason is required');
        return mutate(opts, (rec) => {
            if (rec.state !== 'closed' || rec.channel !== 'headless') fault('bad-state', `task ${rec.taskId} is ${rec.state} on ${rec.channel || 'no'} channel; requeue is only for a closed headless run`);
            if (rec.runStatus === 'succeeded') fault('bad-state', `task ${rec.taskId} succeeded: there is nothing to retry`);
            const run = closedRunOf(rec, 'not-deferred');
            const recorded = run && run.blocker && typeof run.blocker.text === 'string' ? run.blocker.text : '';
            const result = settledResultOf(rec, run);
            const unreported = result === 'unreported';
            const blocker = /^CAPACITY_DEFERRED=/.test(recorded) ? recorded : ((unreported && loggedDeferral(rec, run)) || recorded);
            const deferred = result === 'deferred' || (unreported && /^CAPACITY_DEFERRED=/.test(blocker));
            if (!deferred && !(unreported && opts.unreported === true)) {
                fault('not-deferred', `task ${rec.taskId}'s run ${result ? `settled ${result}${blocker ? ` (${blocker.slice(0, 120)})` : ''}` : 'names no settled result'}: `
                    + 'only a run the capacity gate turned away before claude started can be requeued, or with --unreported one that ran and left no report');
            }
            const pid = livePid(rec, run);
            if (pid) fault('live-process', `task ${rec.taskId}'s run still has live process ${pid}: stop it before another attempt`);
            const left = runLeftovers(rec);
            if (left.ahead > 0) fault('unmerged-branch', `${left.branch} holds ${left.ahead} commit(s) past ${left.base}: another attempt would orphan them, salvage this task instead`);
            if (left.localHead || left.remoteHead || left.worktreeExists) fault('branch-exists', `${left.branch} or its worktree still exists with nothing past ${left.base}: remove them first, launch refuses a claimed slug`);
            const at = new Date().toISOString();
            rec.attempts = [...(Array.isArray(rec.attempts) ? rec.attempts : []), {
                attemptId: rec.attemptId || null, startedAt: rec.startedAt || null, launchedAt: rec.launchedAt || null, headless: rec.headless || null,
                outcome: deferred ? 'capacity-deferred' : 'unreported', reason: blocker.slice(0, 500), at, requeued: String(opts.reason).slice(0, 500),
                closed: { runStatus: rec.runStatus || null, settledAt: rec.settledAt || null, settleReason: rec.settleReason || null, verdict: rec.verdict || null },
            }];
            rec.state = 'queued';
            rec.requeued = { at, reason: String(opts.reason).slice(0, 500) };
            for (const k of ['attemptId', 'startedAt', 'headless', 'runStatus', 'settledAt', 'settledVersion', 'settledDev', 'settleReason', 'verdict', 'deferred']) delete rec[k];
            return { requeued: rec.requeued };
        });
    }
    if (cmd === 'salvage') {
        if (!opts.reason || !String(opts.reason).trim()) fault('usage', '--reason is required');
        return mutate(opts, (rec) => {
            if (rec.state !== 'closed' || rec.channel !== 'headless') fault('bad-state', `task ${rec.taskId} is ${rec.state} on ${rec.channel || 'no'} channel; salvage is only for a closed headless run`);
            if (rec.runStatus === 'succeeded') fault('bad-state', `task ${rec.taskId} succeeded: there is nothing to salvage`);
            const run = closedRunOf(rec, 'not-salvageable');
            const result = settledResultOf(rec, run);
            if (result !== 'unreported') fault('not-salvageable', `task ${rec.taskId}'s run ${result ? `settled ${result}` : 'names no settled result'}: only an unreported run is salvaged`);
            if (loggedDeferral(rec, run)) fault('not-salvageable', `task ${rec.taskId}'s run was turned away before claude started: requeue it`);
            const pid = livePid(rec, run);
            if (pid) fault('live-process', `task ${rec.taskId}'s run still has live process ${pid}: stop it before salvaging`);
            const left = runLeftovers(rec);
            if (left.ahead < 1) fault('no-commits', `${left.branch} holds nothing past ${left.base}: there is no work to salvage`);
            if (!left.remoteHead) fault('branch-unpushed', `origin has no ${left.branch}: push it first, the next stage bases on it`);
            if (left.localHead && left.localHead !== left.remoteHead) fault('branch-diverged', `${left.branch} is ${left.localHead} locally and ${left.remoteHead} on origin`);
            if (left.worktreeExists) {
                const dirty = git(left.worktree, ['status', '--porcelain']);
                if (dirty.status !== 0 || dirty.stdout) fault('worktree-dirty', `${left.worktree} has uncommitted work: commit or discard it first`);
            }
            let last = '';
            try { last = fs.readFileSync(rec.report, 'utf8').split(/\r?\n/).filter((l) => l.trim()).pop() || ''; } catch { /* no report reads as no result line */ }
            if (!last.startsWith(`RESULT ${rec.slug} done`)) fault('report-missing', `${rec.report} must end in RESULT ${rec.slug} done: <one line>`);
            const at = new Date().toISOString();
            const reason = String(opts.reason).slice(0, 500);
            rec.attempts = [...(Array.isArray(rec.attempts) ? rec.attempts : []), {
                attemptId: rec.attemptId || null, startedAt: rec.startedAt || null, launchedAt: rec.launchedAt || null, headless: rec.headless || null,
                outcome: 'salvaged', reason, at,
                closed: { runStatus: rec.runStatus || null, settledAt: rec.settledAt || null, settleReason: rec.settleReason || null, verdict: rec.verdict || null },
            }];
            Object.assign(rec, { runStatus: 'succeeded', settledAt: at, settleReason: `SALVAGED: ${reason}`, salvaged: { at, reason, head: left.remoteHead }, ...stamp('settled') });
            delete rec.verdict;
            return { salvaged: rec.salvaged };
        });
    }
    if (cmd === 'verdict') {
        return mutate(opts, (rec) => {
            // Shape errors first, so a malformed call never spends a fetch on the pin check.
            if (!DECISIONS.includes(opts.decision)) fault('usage', `--decision must be one of ${DECISIONS.join(', ')}`);
            if (!VERDICT_BY.includes(opts.by || 'brain')) fault('usage', `--by must be one of ${VERDICT_BY.join(', ')}`);
            if (!opts.reason || !String(opts.reason).trim()) fault('usage', '--reason is required');
            if (!FINISHED.includes(rec.state)) fault('bad-state', `task ${rec.taskId} is ${rec.state}; a verdict needs a finished run`);
            const by = opts.by || 'brain';
            const deferred = deferredOpt(opts, by, opts.decision);
            // A judge never replaces a standing verdict, except its own deferred accept, so there is nothing to gate.
            if (rec.verdict && by === 'judge' && !(opts.decision === 'accept' && deferredAcceptOf(rec))) {
                return { verdict: applyVerdict(rec, { decision: opts.decision, reason: opts.reason, by }) };
            }
            const pins = gatePins(rec, { decision: opts.decision, allow: opts['allow-pin-change'], head: opts.head });
            const receipt = gateReceipt(rec, { decision: opts.decision, by, allow: opts['accept-without-receipt'], head: opts.head });
            return { verdict: applyVerdict(rec, { decision: opts.decision, reason: opts.reason, by, pins: { ...(pins || {}), ...(receipt || {}) }, deferred }) };
        });
    }
    if (cmd === 'ready') {
        const ledgerFile = opts.ledger || defaultLedger();
        const ledger = readLedger(ledgerFile);
        const plan = planStarts(ledger.records, { maxConcurrent: capOpt(opts, 'max-concurrent', 2), maxPerHour: capOpt(opts, 'max-per-hour', 2) });
        return { ledger: ledgerFile, startSwitch: startSwitchOf(ledgerFile), ...plan };
    }
    if (cmd === 'status') {
        const ledgerFile = opts.ledger || defaultLedger();
        const ledger = readLedger(ledgerFile);
        const records = opts['task-id'] ? [findRecord(ledger, opts['task-id'])] : ledger.records;
        const counts = {};
        for (const r of ledger.records) counts[r.state] = (counts[r.state] || 0) + 1;
        // Only a record that started can say which release ran it.
        const ran = ledger.records.filter((r) => r.sessionId);
        const versioned = ran.filter((r) => typeof r.version === 'string' && r.version).length;
        // closed reads as finished; how it ended is the run status, counted apart so a failed close is not read as done.
        const closedBy = {};
        for (const r of ledger.records.filter((x) => x.state === 'closed')) closedBy[r.runStatus || 'none'] = (closedBy[r.runStatus || 'none'] || 0) + 1;
        const plan = planStarts(ledger.records);
        return { ledger: ledgerFile, recordsRead: ledger.records.length, counts, closedBy, blocked: plan.blocked, pending: plan.pending,
            ran: ran.length, versioned, unversioned: ran.length - versioned, records };
    }
    fault('usage', cmd ? `unknown command ${cmd}` : 'a command is required');
}

if (require.main === module) {
    try {
        const value = run(process.argv.slice(2));
        if (value.help) process.stdout.write(USAGE);
        else process.stdout.write(JSON.stringify({ ok: true, value }, null, 2) + '\n');
        process.exitCode = 0;
    } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, error: { code: e.publicCode || 'internal', message: e.message } }) + '\n');
        process.exitCode = 1;
    }
}

module.exports = { RUN_STATUSES, ACTIVE, resolvePins, checkPins, gatePins, gateReceipt, briefContract, composePrompt, decideSettle, parseArgs, run, planStarts, dependencyState, applyVerdict, deferredAcceptOf, DEFERRABLE, pointerPrompt, headlessArgs, parseHeadless, recoverTimedOutStart, withLock, FINISHED, DECISIONS, TRANSIENT_LAUNCH_CODES };
