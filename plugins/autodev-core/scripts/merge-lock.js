#!/usr/bin/env node
/**
 * merge-lock.js - merge one GitHub PR under a per-repo lock, only when the
 * merged tree is the tree the gate proved.
 *
 * WHY. The merge bar is one gate per merge, run on the frozen candidate (in
 * this repo gate:fast under the wrapper, with the full gate on each release):
 * the PR branch rebased onto the base branch's current head. That proof holds
 * only while the base does not move, and two sessions merging into one repo
 * move it under each other. So a merge here is serialised per repo, refuses a
 * candidate that is behind its base, merges with `--match-head-commit`, and
 * reads the merged tree back.
 *
 *   node merge-lock.js merge --repo OWNER/NAME --pr N --head SHA --gate-receipt FILE
 *                            --review-receipt FILE [--escalation-receipt FILE]
 *                            [--wait-timeout-ms N]
 *   node merge-lock.js merge --repo OWNER/NAME --pr N --head SHA --fast-lane-receipt FILE
 *                            --review-receipt FILE [--escalation-receipt FILE]
 *                            [--wait-timeout-ms N]
 *   node merge-lock.js merge ... --review-override "<reason, 10+ characters>"
 *                            in place of --review-receipt
 *   node merge-lock.js merge ... --builder-model <id>
 *                            optional, the model that wrote the change (step 6b)
 *   node merge-lock.js merge ... --split-receipt FILE
 *                            in place of --gate-receipt, for a product with a split gate
 *   node merge-lock.js merge ... --gate-receipt FILE --gate-head SHA
 *                            the receipt gated another commit with the same tree
 *   node merge-lock.js status --repo OWNER/NAME
 *   node merge-lock.js --help
 *
 * EVERY merge needs a proof of the tree (a gate or fast-lane receipt) AND a
 * review of it (a review receipt, or a recorded override). A sensitive or
 * risk-class diff also needs an escalation receipt. All three are below.
 *
 * WHAT `merge` DOES, in order:
 *   1. Checks the gate receipt (below), then the review receipt or override.
 *      A missing or failing receipt refuses before any lock is taken.
 *   2. Takes the per-repo lock `<home>/.claude/autodev/locks/merge-<owner>__<name>.lock`
 *      through autodev-core's full-gate-queue.js: an atomic `wx` create, a
 *      first-come ticket queue beside it, and a dead holder's lock moved aside
 *      only on the queue's evidence. The lock's meta line names the holder's
 *      native pid with its creation time and boot, so a reused pid or a lock
 *      from an earlier boot reads correctly, and an answer no probe can give
 *      counts as alive. A lock with no meta line falls back to pid probes,
 *      where BOTH tasklist and ps must fail to find it on Windows, because an
 *      MSYS pid is invisible to tasklist while alive. Line 1 of the lock is
 *      this process's pid, line 2 says repo, PR, head and start time (UTC),
 *      and the last is the queue's meta line. A waiter prints who holds it and
 *      gives up after --wait-timeout-ms.
 *   3. `gh pr view`: refuses unless the PR is OPEN and its head is --head.
 *   4. Reads the base branch head, then `gh api repos/R/compare/<base>...<head>`:
 *      refuses unless behind_by is 0, so the candidate already contains the base.
 *   4b. Classifies GitHub's own file list with fast-lane.js's sensitive
 *      patterns (and the base's autodevFastLane.sensitive). A sensitive path,
 *      a file list that cannot be read, or a base config that cannot be read
 *      all count as sensitive, and then --escalation-receipt is required.
 *   4b2. Without an escalation receipt, or with an override, reads GitHub's own diff for this
 *      compare and runs cheap-review.js's riskClasses on it: a paid call, a
 *      cron, queue or job, a link token or signature, or over 1000 lines. Any
 *      class, or a diff GitHub refuses or that overflows the read, needs --escalation-receipt. A
 *      receipt's risk_classes field is never read, because a receipt is text.
 *   4c. With --review-override, appends one event of kind "review-override" to
 *      the deploy ledger (below). With --sensitive-override, appends one event
 *      of kind "sensitive-override" to the deploy ledger (below). A ledger that
 *      cannot be written refuses the merge.
 *   5. `gh pr merge N --repo R --rebase --match-head-commit <head>`.
 *   6. Reads the PR back until it is MERGED, because gh can fail after GitHub
 *      accepted the merge, and compares the tree of the PR's merge commit with
 *      the tree of --head. A difference exits 1 loudly. The merge stands:
 *      nothing here undoes it. The base branch is read only to report a writer
 *      that moved it after this merge.
 *   6b. Once the merged tree matches, and before the base is read again for the
 *      report, appends one event of kind "merge" through
 *      deploy-ledger.js's appendEvent, which stamps schema and `at`: repo, pr,
 *      head, mergeCommit (the merge commit read back from GitHub), receipt
 *      ("gate", "fast-lane" or "split"), reviewer ("code-reviewer" when an escalation
 *      receipt was given, else "override" or "cheap-review"), reviewerModel and
 *      reviewerVendor (the `model` and `vendor` of that reviewer's receipt, null
 *      when absent or blank, and null under an override alone), builderModel
 *      (--builder-model, else null) and override (true or false), plus gateHead
 *      when --gate-head carried the receipt and sensitiveOverride: true when
 *      --sensitive-override was used. A refused or
 *      unfinished merge writes none. The merge has already happened, so a write
 *      that fails prints `merge-lock: merge event NOT recorded (<code>)` on
 *      stderr and leaves the exit code as the merge set it.
 *   7. Releases the lock in a finally block: to the next queued merger, else by
 *      rename to `.released-HHMM`.
 *
 * THE GATE RECEIPT. Neither tooling/gate-lock.js nor full-gate-queue.js writes
 * a machine-readable pass verdict keyed by commit: the lock records only who
 * ran and where, and is renamed on release. So no receipt format is invented
 * here. --gate-receipt is a captured log of the gate on that tree. Its last
 * closing line decides, and nothing after that line may start another run (a
 * `gate-lock:` or `gate-receipt:` line, or a sha). Two closing lines count:
 *   - `gate-lock: verdict PASS (exit 0)`, which this repo's tooling/gate-lock.js
 *     prints. The full --head sha must appear between it and the closing line
 *     before it. gate-lock prints `gate-lock: head <sha>` first and again just
 *     before its verdict, so the plain log is the receipt:
 *       npm run gate -- --here > receipt.log 2>&1
 *   - `gate-receipt: exit 0`, the wrapper any repo's gate can produce. The
 *     first sha in its run (everything since the `gate-receipt:` line before
 *     it) must be --head, and every gate-lock verdict inside that run must be
 *     PASS, since a red verdict under exit 0 means the exit came from a pipe.
 *     The gate command must be the last command before the echo, never piped:
 *       bash:  { git rev-parse HEAD; node scripts/gate.mjs; echo "gate-receipt: exit $?"; } > receipt.log 2>&1
 *       pwsh:  & { git rev-parse HEAD; node scripts/gate.mjs; "gate-receipt: exit $LASTEXITCODE" } *> receipt.log
 *     In PowerShell the gate must be a native command, which sets
 *     $LASTEXITCODE. Any other `gate-receipt:` line, an empty exit included,
 *     is red.
 * A receipt is text, so a hand-written one passes. It stops an honest mistake
 * (merging an ungated or red head), not a forgery.
 *
 * THE SAME TREE. --gate-head A says the --gate-receipt proves commit A, not
 * --head. It counts when GitHub reports one tree for both commits: the gate
 * read the same files, so running it again proves nothing new. The receipt is
 * then judged for A as it would be for --head, its gate run included. With the
 * lock held, GitHub's tree of A must equal its tree of --head, and GitHub's
 * commit answer must carry commit A itself (not a ref pointing elsewhere), or
 * the merge refuses. A dispatch gate run on --head itself (other than the run
 * already proved green for A) refuses --gate-head, because that run is the
 * nearer verdict and may be red. A `gate-lock` receipt must carry
 * `gate-lock: head A` directly before its PASS line, so a log for another
 * commit that merely mentions A refuses. A `gate:fast` receipt (text or
 * `--json`, checked on the last run only) refuses too: it picks its steps from
 * the diff against the base, so another commit with the same tree can owe other
 * steps. Generic `gate-receipt: exit 0` wrapper logs cannot distinguish a
 * product repo's full gate from a partial command unless the output carries a
 * partial-gate marker. Conversely, a single-run wrapped full gate without
 * gate-lock whose output prints a partial-gate marker is refused under
 * --gate-head (fail closed). Everything else stays bound to --head: the reviews,
 * the base check, the risk classes and the merge. What is not run again: a
 * step that reads history or the base branch.
 *
 * THE GATE RUN. A receipt.log downloaded from a GitHub Actions run is text the
 * code under test could rewrite after its closing line, so it is bound to the
 * run that uploaded it. --gate-run OWNER/NAME#RUN_ID names that run, and the
 * receipt may name it too in a `gate-run: OWNER/NAME#RUN_ID` line inside its
 * last run (the dispatch workflows print it on line 2). Either one makes
 * merge-lock read `gh api repos/OWNER/NAME/actions/runs/RUN_ID` before the
 * lock and refuse unless the run is in --repo, was a workflow_dispatch of
 * .github/workflows/full-gate-dispatch.yml, is completed with conclusion
 * success, and is bound to --head: its head_sha is --head, or it holds an
 * unexpired artifact named gate-receipt-<head>. The flag and the line must
 * agree when both are given, and a receipt line with two different runs
 * refuses. A gh failure is indeterminate (exit 2): no run read, no merge. The
 * line alone is text in the receipt, so the flag, taken from the Actions page
 * or the dispatch, is the guard. With neither, a receipt is judged as before.
 * It is only valid beside --gate-receipt.
 *
 * THE FAST-LANE RECEIPT, in place of --gate-receipt, is the JSON that
 * `fast-lane.js run` writes after lint, typecheck, test and build on a small
 * candidate. Before the lock it must name --head, say eligible, and record
 * every step at exit 0. With the lock held, after the behind_by check, it
 * must also name the tree GitHub holds for --head, and the classifier runs
 * again on GitHub's own base...head file list, with the autodevFastLane
 * config read from package.json at the base. Either disagreeing refuses: the
 * candidate takes the full gate. The receipt's `profile` picks the rule: a
 * "fast" receipt (or one with no profile, written before profiles) meets the
 * size and sensitive-path rule exactly as before. A "preview" receipt, which
 * records typecheck and build, meets the preview rule: every path in GitHub's
 * diff matches autodevFastLane.previewPaths at the base, none is sensitive,
 * and, when the base sets autodevFastLane.previewTest, a green test step ran
 * that script. A base with no or a malformed previewPaths refuses it.
 *
 * THE SPLIT RECEIPT, in place of --gate-receipt, is the JSON that
 * split-gate.js writes after it ran only the part of the full gate that GitHub
 * does not run. It says partial: true, and names what it ran and skipped. It
 * counts only for a product whose package.json at the base has
 * autodevSplitGate, and only when, with the lock held:
 *   - it names --head and the tree GitHub holds for it, and it ran and skipped
 *     exactly the scripts the base names, whose texts add up to the full gate,
 *   - no path in GitHub's diff is sensitive or decides what a gate or a check
 *     runs. An escalation receipt does not change that: a sensitive change
 *     needs the full local gate,
 *   - the check the base names is a required check of the base branch, and its
 *     newest run on exactly --head, by the required app, completed with
 *     success, no run of it is still open, and its job shows the step
 *     "npm run <the skipped part>" at success. A skipped, neutral, cancelled or
 *     stale run is not success, though GitHub's own branch protection takes a
 *     skipped one. A failed read is indeterminate and merges nothing.
 * It never combines with --gate-head: both halves are for one commit.
 *
 * THE REVIEW RECEIPT, --review-receipt FILE, is the JSON that cheap-review.js
 * writes: {schema:1, repo, pr, head, reviewer, model, verdict, reason,
 * findings, acceptance, checked_clean, story, diff_lines, started_at, ms,
 * est_cost}. It is accepted only when schema is 1, repo, pr and head equal the
 * arguments exactly, and verdict is "approve". It is also refused when an
 * acceptance item says met:false or a finding is P0, because an approve that
 * carries either contradicts itself. An `escalate` receipt is accepted only
 * beside a valid --escalation-receipt for the same repo, PR and head, because
 * escalate hands the decision to opus and that receipt is opus's approval. A
 * `request_changes` receipt, an `escalate` receipt alone, a receipt for another
 * head, and a hand-written one that omits a field all refuse before any lock
 * is taken. A receipt is text, so a forged one passes: it stops merging an
 * unreviewed head by mistake, not a forgery. The claims file that
 * `cheap-review.js attack` writes (kind "attack-claims", advisory: true) is
 * refused as a review receipt and as an escalation receipt, whatever verdict
 * it is given: the attacker over-flags fixed code, so its output is advisory.
 *
 * --review-override "<reason>" replaces the review receipt when review cannot
 * run (the reviewer is down, or a person read the diff). It does not clear a
 * sensitive path or a risk class, and a diff over 1000 lines is one. The reason must hold at least 10 characters after whitespace is
 * collapsed. It is written into the lock's meta line, where `status` shows it,
 * and appended to the deploy ledger as one event line, kind "review-override",
 * through deploy-ledger.js's appendEvent: `<config dir>/autodev/deploy-ledger-events.jsonl`,
 * or the file AUTODEV_DEPLOY_EVENTS names. It cannot be combined with
 * --review-receipt.
 *
 * SENSITIVE DIFFS. `--escalation-receipt FILE` is {schema:1, repo, pr, head,
 * reviewer:"code-reviewer", model, verdict:"approve"} where model contains
 * "opus": the code-reviewer agent's printed JSON, saved by its caller. It is
 * required when the diff is sensitive or in a risk class (step 4b2), and
 * checked whenever it is given. A review override does NOT waive it.
 *
 * EXIT. 0 merged and the merged tree matches the proved tree. 1 refused (bad
 * arguments, receipt, PR state, head or base mismatch, GitHub refused the
 * merge) or merged with a different tree. 2 indeterminate: gh could not be run
 * or did not answer, the lock wait timed out or was interrupted, or the PR did
 * not read MERGED within the readback window after gh succeeded or timed out.
 * Exit 2 means look before retrying.
 *
 * NOT CLOSED HERE. GitHub's merge is conditioned on the PR head only. A writer
 * that bypasses this lock (the web UI, a direct push, another machine) can
 * move the base between step 4 and step 5. The readback then reports the tree
 * GitHub produced; only branch protection that requires an up-to-date branch
 * closes that race on the server.
 *
 * gh is spawned with an args array and no shell. AUTODEV_GH_BIN names another
 * binary; a path ending .js, .cjs or .mjs is run with this node, because a .cmd
 * shim is not found without a shell.
 *
 * ENVIRONMENT.
 *   AUTODEV_GH_BIN=PATH                 the gh binary (default gh)
 *   AUTODEV_MERGE_LOCK_POLL_MS=N        a waiter's poll interval (default 3000)
 *   AUTODEV_MERGE_LOCK_READBACK_MS=N    how long to wait for the PR to read MERGED (default 60000)
 *   AUTODEV_DEPLOY_EVENTS=FILE          where review-override and merge events are appended (deploy-ledger.js's events file by default)
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const queue = require(path.join(__dirname, 'full-gate-queue.js'));
const fastLane = require(path.join(__dirname, 'fast-lane.js'));
const cheapReview = require(path.join(__dirname, 'cheap-review.js'));
const splitGate = require(path.join(__dirname, 'split-gate.js'));

const TAG = 'merge-lock:';
const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PASS_LINE = 'gate-lock: verdict PASS (exit 0)';
const VERDICT_RE = /gate-lock: verdict [A-Z]+ \(exit \d+\)/g;
// The wrapper's closing line. Any `gate-receipt:` line closes a run, so an
// empty or odd exit (an unset $LASTEXITCODE, a negative crash code) is red.
const EXIT_PASS = 'gate-receipt: exit 0';
const EXIT_RE = /^gate-receipt:[^\r\n]*/gm;
const SHA_ANY_RE = /\b[0-9a-f]{40}\b/i;
const GATE_RUN_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]{0,19})$/;
const GATE_RUN_LINE_RE = /^gate-run:([^\r\n]*)$/gm;
const GATE_RUN_WORKFLOW = '.github/workflows/full-gate-dispatch.yml';
const WRAPPER_BASH = '{ git rev-parse HEAD; <gate command>; echo "gate-receipt: exit $?"; } > receipt.log 2>&1';
const WRAPPER_PWSH = '& { git rev-parse HEAD; <gate command>; "gate-receipt: exit $LASTEXITCODE" } *> receipt.log';
const STALE_MS = 600000;
const DEFAULT_TIMEOUT_MS = 1800000;
const MIN_OVERRIDE_CHARS = 10;
const MAX_OVERRIDE_CHARS = 300;

/** A refusal or an indeterminate stop, carried to main as one exit code. */
class Stop extends Error {
    constructor(exit, message) { super(message); this.exit = exit; }
}
function sleep(ms) { return new Promise((res) => setTimeout(res, ms)); }
const refuse = (msg) => new Stop(1, msg);
const unsure = (msg) => new Stop(2, msg);

// ---------------------------------------------------------------------------
// Paths.
// ---------------------------------------------------------------------------

/** GitHub names are case-insensitive, so `Owner/Name` and `owner/name` share one lock. */
function lockPathFor(repo, home = os.homedir()) {
    const [owner, name] = repo.toLowerCase().split('/');
    return path.join(home, '.claude', 'autodev', 'locks', `merge-${owner}__${name}.lock`);
}

// ---------------------------------------------------------------------------
// The gate receipt.
// ---------------------------------------------------------------------------

/** Text of a receipt file. PowerShell's `>` writes UTF-16LE with a BOM. */
function readText(file) {
    const buf = fs.readFileSync(file);
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.slice(3).toString('utf8');
    return buf.toString('utf8');
}

/**
 * null when the receipt proves `head`, else why not. `full` also requires the
 * run that proves `head` to hold gate-lock's closing pair, `gate-lock: head
 * <head>` directly followed by its PASS verdict, which only the full gate
 * prints: a wrapped `gate:fast` run merges an autodev PR but cannot publish a
 * release (publish-release.js passes full).
 */
function receiptProblem(file, head, { full = false, text = null } = {}) {
    // Anchored, because a bare PASS could be lent by an earlier run in the log.
    const fullProblem = (run) => (new RegExp(`(?:^|\\n)gate-lock: head ${head}\\r?\\n${PASS_LINE.replace(/[()]/g, '\\$&')}`, 'i').test(run)
        ? null
        : `--gate-receipt ${file}: the run that proves ${head} has no "gate-lock: head ${head}" line directly before "${PASS_LINE}", `
            + 'so it is not the full gate. A gate:fast receipt merges a PR, and a release needs a full one: publish-release.js --ci-run, or `npm run gate -- --here > gate.log 2>&1` on its candidate');
    if (!file) return `no --gate-receipt given. Capture the gate on this tree: ${WRAPPER_BASH}`;
    if (text === null || text === undefined) {
        try { text = readText(file); } catch (e) { return `cannot read --gate-receipt ${file} (${e.code || e.message})`; }
    }
    const lower = text.toLowerCase();
    if (!lower.includes(head)) return `--gate-receipt ${file} does not name head ${head}`;
    const verdicts = [...text.matchAll(VERDICT_RE)].map((m) => ({ kind: 'verdict', index: m.index, raw: m[0], line: m[0] }));
    const exits = [...text.matchAll(EXIT_RE)].map((m) => ({ kind: 'exit', index: m.index, raw: m[0], line: m[0].trim() }));
    const marks = [...verdicts, ...exits].sort((a, b) => a.index - b.index);
    if (!marks.length) {
        return `--gate-receipt ${file} has no "gate-lock: verdict" line and no "gate-receipt:" line, so the gate did not finish in it`;
    }
    const last = marks[marks.length - 1];
    // A log can hold several runs. The last verdict or exit line counts only
    // for the run it ended, and no run may start after it.
    const tail = text.slice(last.index + last.raw.length);
    if (/gate-lock:|gate-receipt:/.test(tail) || SHA_ANY_RE.test(tail)) {
        return `--gate-receipt ${file} goes on after its last verdict: another run started there and did not finish`;
    }
    if (last.kind === 'verdict') {
        if (last.line !== PASS_LINE) return `--gate-receipt ${file} ends with "${last.line}", not "${PASS_LINE}"`;
        // The head must appear after the verdict or exit line before it.
        const prev = marks[marks.length - 2];
        const from = prev ? prev.index + prev.raw.length : 0;
        if (!lower.slice(from, last.index).includes(head)) {
            return `--gate-receipt ${file} names ${head} only outside the run that printed the last PASS, so that PASS proves another head`;
        }
        return full ? fullProblem(text.slice(from, last.index + last.raw.length)) : null;
    }
    // The wrapper format: the run is everything since the exit line before it.
    // A harness gate inside it prints its own verdict first, so that run
    // reaches back past the verdict to the head the wrapper wrote.
    if (last.line !== EXIT_PASS) return `--gate-receipt ${file} ends with "${last.line}", not "${EXIT_PASS}"`;
    const prevExit = exits.filter((m) => m.index < last.index).pop();
    const run = text.slice(prevExit ? prevExit.index + prevExit.raw.length : 0, last.index);
    const first = run.match(SHA_ANY_RE);
    if (!first || first[0].toLowerCase() !== head) {
        return `--gate-receipt ${file}: the run that printed the last "${EXIT_PASS}" starts with ${first ? first[0] : 'no sha'}, `
            + `not ${head}, so that exit proves another head. The wrapper writes the head first: ${WRAPPER_BASH}`;
    }
    const red = [...run.matchAll(VERDICT_RE)].find((m) => m[0] !== PASS_LINE);
    if (red) {
        return `--gate-receipt ${file}: the run that printed "${EXIT_PASS}" also printed "${red[0]}", `
            + 'so the exit is not the gate\'s. A pipe after the gate command reports the pipe\'s status';
    }
    return full ? fullProblem(run) : null;
}

// ---------------------------------------------------------------------------
// The gate run: the GitHub Actions run a downloaded receipt came from.
// ---------------------------------------------------------------------------

/** { repo, id } for OWNER/NAME#RUN_ID, else null. */
function parseGateRun(value) {
    const m = GATE_RUN_RE.exec(String(value == null ? '' : value).trim());
    return m ? { repo: m[1], id: m[2] } : null;
}

const PARTIAL_GATE_RE = /\bgate[:-]fast\b|"deferredSteps"\s*:|THIS IS NOT THE GATE|\b\d+ of \d+ gate steps ran\.\s*\d+ DEFERRED\b/i;
const GATE_LOCK_HEAD_RE = /(?:^|\n)gate-lock: head\b/i;

/**
 * null when the receipt may stand for another commit with the tree of
 * `gateHead`, else why not. Validates the receipt for `gateHead` first so
 * direct callers get the same guarantee as main(). A full gate-lock receipt
 * passes first, because the full gate of a repo that ships gate:fast names it
 * in its own test output. Otherwise, any gate-lock output in the last run must
 * carry gate-lock's head+verdict pair for `gateHead`, and any partial-gate
 * (gate:fast) marker in the last run refuses.
 */
function sameTreeReceiptProblem(file, gateHead, { text = null, forFlag = '--gate-head' } = {}) {
    const head = String(gateHead || '').toLowerCase();
    if (!SHA_RE.test(head)) return `${forFlag === '--gate-head' ? '--gate-head' : '--head'} must be the full 40-character commit sha`;
    if (!file) return `no --gate-receipt given. Capture the gate on this tree: ${WRAPPER_BASH}`;
    if (text === null || text === undefined) {
        try { text = readText(file); } catch (e) { return `cannot read --gate-receipt ${file} (${e.code || e.message})`; }
    }
    const base = receiptProblem(file, head, { text });
    if (base) return base;
    const fullWhy = receiptProblem(file, head, { full: true, text });
    if (fullWhy === null) return null;
    const verdicts = [...text.matchAll(VERDICT_RE)].map((m) => ({ kind: 'verdict', index: m.index, raw: m[0] }));
    const exits = [...text.matchAll(EXIT_RE)].map((m) => ({ kind: 'exit', index: m.index, raw: m[0] }));
    const marks = [...verdicts, ...exits].sort((a, b) => a.index - b.index);
    const last = marks[marks.length - 1];
    if (!last) return `--gate-receipt ${file} has no "gate-lock: verdict" line and no "gate-receipt:" line, so the gate did not finish in it`;
    const prev = last.kind === 'verdict' ? marks[marks.length - 2] : exits.filter((m) => m.index < last.index).pop();
    const from = prev ? prev.index + prev.raw.length : 0;
    const run = text.slice(from, last.kind === 'verdict' ? last.index + last.raw.length : last.index);
    if (last.kind === 'verdict' || new RegExp(VERDICT_RE.source, VERDICT_RE.flags.replace('g', '')).test(run) || GATE_LOCK_HEAD_RE.test(run)) {
        return fullWhy;
    }
    return PARTIAL_GATE_RE.test(run)
        ? (forFlag === '--sensitive-override'
            ? `--gate-receipt ${file} is a partial gate:fast run, which cannot satisfy --sensitive-override (full gate required)`
            : `--gate-receipt ${file} is a gate:fast run, which picks its steps from the diff against the base, so it counts only for ${head} itself, not through --gate-head`)
        : null;
}

/**
 * { run } with the `gate-run:` value of the receipt's last run (null when it
 * has none), else { problem }. The last run starts after the
 * `gate-receipt:` line before the closing one, as receiptProblem reads it.
 */
function receiptGateRun(file, { text = null } = {}) {
    if (text === null || text === undefined) {
        try { text = readText(file); } catch (e) { return { problem: `cannot read --gate-receipt ${file} (${e.code || e.message})` }; }
    }
    const exits = [...text.matchAll(EXIT_RE)];
    const verdicts = [...text.matchAll(VERDICT_RE)];
    const lastMark = Math.max(-1, ...exits.map((m) => m.index), ...verdicts.map((m) => m.index));
    const before = exits.filter((m) => m.index < lastMark).pop();
    const from = before ? before.index + before[0].length : 0;
    const values = new Set();
    for (const m of text.slice(from).matchAll(GATE_RUN_LINE_RE)) {
        const v = m[1].trim();
        if (!parseGateRun(v)) return { problem: `--gate-receipt ${file} has a malformed line "gate-run:${m[1]}", expected gate-run: OWNER/NAME#RUN_ID` };
        values.add(v.toLowerCase());
    }
    if (values.size > 1) return { problem: `--gate-receipt ${file} names ${values.size} different gate runs in its last run: ${[...values].join(', ')}` };
    return { run: values.size ? [...values][0] : null };
}

/**
 * null when no run is named or the named run proves `head`, else a Stop:
 * refuse when the run does not prove it, unsure when gh cannot say.
 * `flag` is --gate-run, `file` the --gate-receipt. When `proved` is given
 * and a named run is proved green for `head`, `proved.runId` is set to it.
 */
function gateRunProblem({ flag, file, repo, head, env = process.env, headFlag = '--head', proved = null, text = null }) {
    head = String(head || '').toLowerCase();
    const fromFile = receiptGateRun(file, { text });
    if (fromFile.problem) return refuse(fromFile.problem);
    let named = null;
    if (flag !== null && flag !== undefined) {
        named = parseGateRun(flag);
        if (!named) return refuse(`--gate-run must be OWNER/NAME#RUN_ID, got "${flag}"`);
        if (fromFile.run && fromFile.run !== `${named.repo}#${named.id}`.toLowerCase()) {
            return refuse(`--gate-run ${flag} disagrees with the receipt's "gate-run: ${fromFile.run}" line`);
        }
    } else if (fromFile.run) {
        named = parseGateRun(fromFile.run);
    }
    if (!named) return dispatchGateFor({ repo, head, env, headFlag });
    const label = `gate run ${named.repo}#${named.id}`;
    if (named.repo.toLowerCase() !== repo.toLowerCase()) return refuse(`${label} is not in --repo ${repo}`);
    let run;
    try {
        run = ghJson(['api', `repos/${named.repo}/actions/runs/${named.id}`], `reading ${label}`, env);
    } catch (e) {
        if (e instanceof Stop) return e;
        throw e;
    }
    const full = String((run && run.repository && run.repository.full_name) || '');
    if (full.toLowerCase() !== repo.toLowerCase()) return refuse(`${label} belongs to "${full || 'no repository'}", not --repo ${repo}`);
    const wf = String((run && run.path) || '').replace(/@.*$/, '');
    if (wf !== GATE_RUN_WORKFLOW) return refuse(`${label} ran workflow "${wf || 'none'}", not ${GATE_RUN_WORKFLOW}`);
    if (run.event !== 'workflow_dispatch') return refuse(`${label} was triggered by "${run.event}", not workflow_dispatch`);
    if (run.status !== 'completed') return refuse(`${label} is ${run.status || 'in an unknown state'}, not completed`);
    if (run.conclusion !== 'success') return refuse(`${label} concluded "${run.conclusion}", not success, so its receipt does not count`);
    if (String(run.head_sha || '').toLowerCase() === head) {
        if (proved) proved.runId = named.id;
        return null;
    }
    // A dispatch runs on its ref's tip and gates the sha it was given, which
    // the workflow names in its artifact.
    let arts;
    try {
        arts = ghJson(['api', `repos/${named.repo}/actions/runs/${named.id}/artifacts?per_page=100`], `reading the artifacts of ${label}`, env);
    } catch (e) {
        if (e instanceof Stop) return e;
        throw e;
    }
    const list = Array.isArray(arts && arts.artifacts) ? arts.artifacts : [];
    // An artifact with no `expired` field is not known to be live.
    if (list.some((a) => a && a.name === `gate-receipt-${head}` && a.expired === false)) {
        if (proved) proved.runId = named.id;
        return null;
    }
    return refuse(`${label} ran on ${run.head_sha || 'no sha'} and holds no unexpired artifact gate-receipt-${head}, so it did not gate ${headFlag} ${head}`);
}

/**
 * null when GitHub holds no dispatch gate for `head`, else a Stop. A receipt
 * that names no run may still be a downloaded Actions receipt with its
 * gate-run line deleted, so whether it is one is read from GitHub, never from
 * the receipt: a dispatch run of the gate workflow on `head`, or a
 * gate-receipt-<head> artifact (a dispatch gates a sha other than its ref's
 * tip, and only its artifact names that sha). Either one means the receipt
 * counts only with --gate-run naming the run, which gateRunProblem checks
 * concluded success. Expired artifacts count too: expiry hides the receipt,
 * not the run.
 */
function dispatchGateFor({ repo, head, env, headFlag = '--head', carryFrom = null, skipRunId = null }) {
    let runs;
    let arts;
    try {
        runs = ghJson(['api', `repos/${repo}/actions/runs?head_sha=${head}&event=workflow_dispatch&per_page=100`],
            `looking for a dispatch gate run on ${head}`, env);
        arts = ghJson(['api', `repos/${repo}/actions/artifacts?name=gate-receipt-${head}&per_page=100`],
            `looking for a gate-receipt-${head} artifact`, env);
    } catch (e) {
        if (e instanceof Stop) return e;
        throw e;
    }
    if (!runs || !Array.isArray(runs.workflow_runs)) {
        return unsure(`looking for a dispatch gate run on ${head}: no workflow_runs list in the answer`);
    }
    if (!arts || !Array.isArray(arts.artifacts)) {
        return unsure(`looking for a gate-receipt-${head} artifact: no artifacts list in the answer`);
    }
    const skip = skipRunId === null || skipRunId === undefined ? null : String(skipRunId);
    const ids = new Set();
    for (const r of runs.workflow_runs) {
        if (r && String(r.path || '').replace(/@.*$/, '') === GATE_RUN_WORKFLOW) {
            const id = String(r.id);
            if (id !== skip) ids.add(id);
        }
    }
    for (const a of arts.artifacts) {
        if (a && a.name === `gate-receipt-${head}`) ids.add(String((a.workflow_run && a.workflow_run.id) || 'unknown'));
    }
    if (!ids.size) return null;
    if (carryFrom) {
        return refuse(`${repo} has a dispatch gate run for --head ${head} (run ${[...ids].join(', ')}), so --gate-head ${carryFrom} cannot stand for it: `
            + `drop --gate-head and use the receipt for ${head} with --gate-run ${repo}#<run id>`);
    }
    return refuse(`${repo} has a dispatch gate run for ${headFlag} ${head} (run ${[...ids].join(', ')}), so this receipt counts only `
        + `as that run's: pass --gate-run ${repo}#<run id> and merge-lock checks the run concluded success`);
}

// ---------------------------------------------------------------------------
// The review receipt, the review override and the escalation receipt.
// ---------------------------------------------------------------------------

/** { receipt } for a JSON object file, else { problem }. readText handles a BOM and UTF-16LE. */
function readJsonReceipt(file, flag) {
    let text;
    try { text = readText(file); } catch (e) { return { problem: `cannot read ${flag} ${file} (${e.code || e.message})` }; }
    let j;
    try { j = JSON.parse(text); } catch (e) { return { problem: `${flag} ${file} is not JSON (${e.message})` }; }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { problem: `${flag} ${file} is not a JSON object` };
    return { receipt: j };
}

/** null when schema, repo, pr and head name the target exactly, else why not. */
function targetProblem(r, flag, file, { repo, pr, head }) {
    // Checked first, whatever else the file holds: an attacker's claims are leads, never an approval.
    if (r.kind === 'attack-claims' || r.advisory === true) {
        return `${flag} ${file} is an advisory claims file from cheap-review.js attack, not a review. It can neither approve nor settle a merge. Run cheap-review.js review for the receipt`;
    }
    if (r.schema !== 1) return `${flag} ${file}: schema is ${JSON.stringify(r.schema)}, not 1`;
    if (r.repo !== repo) return `${flag} ${file} is for repo ${JSON.stringify(r.repo)}, not ${repo}`;
    // cheap-review.js writes the PR number; a digit string is the same number.
    if (!['number', 'string'].includes(typeof r.pr) || String(r.pr) !== String(pr)) {
        return `${flag} ${file} is for PR ${JSON.stringify(r.pr)}, not ${pr}`;
    }
    if (typeof r.head !== 'string' || r.head.toLowerCase() !== head) {
        return `${flag} ${file} reviewed head ${JSON.stringify(r.head)}, not ${head}. Review the PR's current head again`;
    }
    return null;
}

/**
 * null when the file is an approving review of exactly repo#pr at head, else
 * why not. Beyond the verdict it refuses an approve that carries an unmet
 * acceptance item or a P0 finding, which cheap-review.js turns into
 * "escalate", so such a receipt was edited or written by hand. An "escalate"
 * receipt passes only when escalationFile holds a valid opus approval of the
 * same target. Absent, it refuses.
 */
function reviewReceiptProblem(file, target, escalationFile = null, carry = null, sensitiveOverride = null) {
    const flag = '--review-receipt';
    if (!file) return `no --review-receipt given. Run cheap-review.js review --out FILE and pass that file, or pass --review-override "<reason>"`;
    const got = readJsonReceipt(file, flag);
    if (got.problem) return got.problem;
    const r = got.receipt;
    const wrong = targetProblem(r, flag, file, target);
    if (wrong) return wrong;
    if (r.verdict === 'escalate' && escalationFile) {
        // The findings that caused the escalation are what opus judged, so they are not re-read here.
        const opus = escalationReceiptProblem(escalationFile, target, carry);
        return opus ? `${flag} ${file}: verdict is "escalate", not "approve", and the escalation does not settle it: ${opus}` : null;
    }
    if (r.verdict === 'escalate' && sensitiveOverride) {
        if (typeof r.reviewer !== 'string' || !r.reviewer.trim() || typeof r.model !== 'string' || !r.model.trim()) {
            return `${flag} ${file}: verdict is "escalate" without a non-empty reviewer and model; --sensitive-override requires a completed model review`;
        }
        const reason = typeof r.reason === 'string' ? r.reason : '';
        if (reason !== 'reviewer-escalated' && !reason.startsWith('risk-class:')) {
            return `${flag} ${file}: verdict is "escalate" (${JSON.stringify(reason || 'no reason')}); --sensitive-override only waives completed reviews escalated as "reviewer-escalated" or "risk-class:..."`;
        }
        if (!Array.isArray(r.findings) || !Array.isArray(r.acceptance)) {
            return `${flag} ${file}: verdict is "escalate" without valid findings and acceptance arrays; --sensitive-override requires a complete review receipt`;
        }
        if (r.acceptance.some((a) => !a || typeof a !== 'object' || a.met !== true)) {
            return `${flag} ${file}: verdict is "escalate" with an unmet acceptance item; --sensitive-override does not waive unmet acceptance`;
        }
        if (r.findings.some((f) => !f || typeof f !== 'object' || typeof f.severity !== 'string')) {
            return `${flag} ${file}: verdict is "escalate" with a malformed finding entry; --sensitive-override requires well-formed findings`;
        }
        if (r.findings.some((f) => f.severity.trim().toUpperCase() === 'P0')) {
            return `${flag} ${file}: verdict is "escalate" with a P0 finding; --sensitive-override does not waive P0 findings`;
        }
        return null;
    }
    if (r.verdict !== 'approve') {
        const why = typeof r.reason === 'string' && r.reason ? `: ${r.reason.slice(0, 160)}` : '';
        const next = r.verdict === 'escalate' ? '. Dispatch the code-reviewer agent on opus and pass the JSON it prints as --escalation-receipt' : '';
        return `${flag} ${file}: verdict is ${JSON.stringify(r.verdict)}, not "approve"${why}${next}`;
    }
    if (Array.isArray(r.acceptance) && r.acceptance.some((a) => !a || a.met !== true)) {
        return `${flag} ${file}: verdict is approve but an acceptance item is not met`;
    }
    if (Array.isArray(r.findings) && r.findings.some((f) => f && f.severity === 'P0')) {
        return `${flag} ${file}: verdict is approve but a finding is P0`;
    }
    return null;
}

/**
 * null when the file is the code-reviewer agent's approval of exactly repo#pr
 * at head by a model whose name contains "opus", else why not.
 */
function escalationReceiptProblem(file, target, carry = null) {
    const flag = '--escalation-receipt';
    if (!file) return 'no --escalation-receipt given. Dispatch the code-reviewer agent on opus and save the JSON it prints';
    const got = readJsonReceipt(file, flag);
    if (got.problem) return got.problem;
    const r = got.receipt;
    // A rebase moves the head but can leave the change identical. With a carry
    // object the head alone may differ: mergeHeld then proves from GitHub's two
    // diffs that both heads carry the same patch-id, or refuses.
    const other = carry && typeof r.head === 'string' && SHA_RE.test(r.head.toLowerCase()) && r.head.toLowerCase() !== target.head;
    const wrong = targetProblem(r, flag, file, other ? { ...target, head: r.head.toLowerCase() } : target);
    if (wrong) return wrong;
    if (other) carry.from = r.head.toLowerCase();
    if (r.reviewer !== 'code-reviewer') return `${flag} ${file}: reviewer is ${JSON.stringify(r.reviewer)}, not "code-reviewer"`;
    if (r.verdict !== 'approve') return `${flag} ${file}: verdict is ${JSON.stringify(r.verdict)}, not "approve"`;
    if (typeof r.model !== 'string' || !/opus/i.test(r.model)) {
        return `${flag} ${file}: model is ${JSON.stringify(r.model)}, which does not contain "opus". Escalation is judged by opus`;
    }
    return null;
}

/** { reason } with whitespace collapsed, or { problem }, for override flags. */
function normalizeOverride(raw, flag = '--review-override') {
    const reason = String(raw === null || raw === undefined ? '' : raw).replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
    if (reason.length < MIN_OVERRIDE_CHARS) {
        return { problem: `${flag} needs a reason of at least ${MIN_OVERRIDE_CHARS} characters saying why review could not run (got ${reason.length})` };
    }
    if (reason.length > MAX_OVERRIDE_CHARS) {
        return { problem: `${flag} reason is ${reason.length} characters; keep it under ${MAX_OVERRIDE_CHARS}` };
    }
    return { reason };
}

const SENSITIVE_REASON_RE = / matches the sensitive pattern /;

/**
 * Why this diff is sensitive, as a list; empty when it is not. Reuses
 * fast-lane.js's classifier with the size limit and the preview rule taken
 * out, so only its sensitive-path reasons remain, on GitHub's own file list
 * and the base's autodevFastLane.sensitive. What cannot be read counts as
 * sensitive: a failed read must not lower the bar.
 */
function sensitiveReasons(cmp, pkgText) {
    let config;
    try { config = fastLane.parseConfig(pkgText); } catch (e) {
        return [`the autodevFastLane config at the base is unreadable (${e.message})`];
    }
    const files = fastLane.filesFromCompare(cmp);
    if (!files) return ['GitHub gave no usable changed-file list (missing, or 300 files or more)'];
    const v = fastLane.classify(files, { ...config, maxLines: Number.MAX_SAFE_INTEGER, previewPaths: null, previewTest: null });
    return v.reasons.filter((r) => SENSITIVE_REASON_RE.test(r));
}

/**
 * The risk classes of the diff GitHub will merge, derived here and never read
 * from a receipt. A diff GitHub refuses as too large or too slow to generate
 * (HTTP 406, 422), one that overflows the read, or an answer that is not a diff counts as a class: a failed read must
 * not lower the bar. Any other gh failure is an outage, so it is indeterminate
 * and names the cause. An empty diff is clean only when GitHub lists no files.
 * `gh` is for tests only: a spawn failure cannot be staged through a stub.
 */
function riskClassesOnGitHub(repo, baseSha, head, cmp, env, gh = runGh) {
    const r = gh(['api', `repos/${repo}/compare/${baseSha}...${head}`, '-H', 'Accept: application/vnd.github.v3.diff'], env);
    if (!r.ok) {
        if (r.error === 'ENOBUFS' || /HTTP (?:406|422)\b/.test(r.stderr)) return [{ class: 'diff-unreadable', file: r.error || r.stderr.split('\n')[0].slice(0, 200) }];
        throw unsure(`reading the diff of ${baseSha.slice(0, 12)}...${head.slice(0, 12)}: ${r.error || r.stderr.split('\n')[0] || `gh exited ${r.status}`}`);
    }
    if (!r.stdout.trim() && Array.isArray(cmp.files) && cmp.files.length === 0) return [];
    if (!/^diff --git /m.test(r.stdout)) return [{ class: 'diff-unreadable', file: 'GitHub answered with no diff' }];
    return cheapReview.riskClasses(r.stdout);
}

/**
 * { id } when GitHub's diffs of baseSha...from and baseSha...head have the
 * same verbatim patch-id, else { problem }. Both ids are derived here, never
 * read from a receipt. Any read failure, empty diff or binary file refuses:
 * GitHub names a binary only by a 7-hex blob index, about 28 bits, which a
 * forged blob can match, so its content is never proved the same.
 */
function samePatchOnGitHub(repo, baseSha, from, head, env, gh = runGh) {
    const ids = [];
    for (const sha of [from, head]) {
        const r = gh(['api', `repos/${repo}/compare/${baseSha}...${sha}`, '-H', 'Accept: application/vnd.github.v3.diff'], env);
        if (!r.ok) return { problem: `GitHub's diff of ${sha.slice(0, 12)} could not be read (${r.error || String(r.stderr).split('\n')[0].slice(0, 160) || `gh exited ${r.status}`})` };
        if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(r.stdout)) return { problem: `GitHub's diff of ${sha.slice(0, 12)} has a binary file, whose content no patch-id covers` };
        const id = cheapReview.patchIdentity(r.stdout);
        if (!id) return { problem: `GitHub's diff of ${sha.slice(0, 12)} has no patch-id` };
        ids.push(id);
    }
    if (ids[0] !== ids[1]) return { problem: `the change differs: patch-id ${ids[0].slice(0, 12)} there, ${ids[1].slice(0, 12)} here` };
    return { id: ids[1] };
}

/**
 * Appends one event through deploy-ledger.js, which takes the ledger lock and
 * stamps schema and time. Returns the file; throws when it cannot write, so an
 * unrecorded override never merges.
 */
function appendDeployEvent(event, env = process.env) {
    const r = require(path.join(__dirname, 'deploy-ledger.js')).appendEvent(event, { env });
    if (!r.ok) throw Object.assign(new Error(r.why), { code: r.why });
    return r.file;
}

/** A receipt's string field, trimmed, or null when it is absent, not a string or blank: never a guess, never "". */
function receiptField(r, key) {
    const v = r && r[key];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Who reviewed this merge, for its `merge` event. An escalation receipt names
 * the code-reviewer even beside an override, because opus did review the diff;
 * `override` records the override itself. Model and vendor are copied from the
 * receipt that names the reviewer, and are null when it does not carry them.
 */
function reviewerOf({ override, reviewFile, escalationFile }) {
    const fields = (file) => {
        const r = file ? readJsonReceipt(file, '').receipt : null;
        return { reviewerModel: receiptField(r, 'model'), reviewerVendor: receiptField(r, 'vendor') };
    };
    if (escalationFile) return { reviewer: 'code-reviewer', ...fields(escalationFile) };
    if (override) return { reviewer: 'override', reviewerModel: null, reviewerVendor: null };
    return { reviewer: 'cheap-review', ...fields(reviewFile) };
}

/**
 * Appends the `merge` event once the merge and its tree readback succeeded.
 * The merge has already happened, so a failed write prints one stderr line and
 * returns false: it never throws and never changes the exit code.
 */
function recordMerge(event, env, log, warn = (line) => console.error(line)) {
    let file;
    try {
        file = appendDeployEvent(event, env);
    } catch (e) {
        warn(`${TAG} merge event NOT recorded (${(e && (e.code || e.message)) || 'unknown error'}): ${event.repo}#${event.pr} merged as ${event.mergeCommit}`);
        return false;
    }
    log(`${TAG} merge event recorded in ${file}`);
    return true;
}

// ---------------------------------------------------------------------------
// gh.
// ---------------------------------------------------------------------------

function ghCommand(env) {
    const bin = env.AUTODEV_GH_BIN || 'gh';
    return /\.(c|m)?js$/i.test(bin) ? { file: process.execPath, pre: [bin] } : { file: bin, pre: [] };
}

/** Runs gh; { ok, status, stdout, stderr, error }. Never throws. */
function runGh(args, env = process.env) {
    const { file, pre } = ghCommand(env);
    const r = spawnSync(file, [...pre, ...args], {
        encoding: 'utf8', windowsHide: true, timeout: 120000, env, maxBuffer: 32 * 1024 * 1024,
    });
    return {
        ok: !r.error && r.status === 0,
        status: r.status,
        stdout: r.stdout || '',
        stderr: (r.stderr || '').trim(),
        error: r.error ? (r.error.code || r.error.message) : null,
    };
}

/** gh output as JSON, or an indeterminate stop naming what failed. */
function ghJson(args, what, env) {
    const r = runGh(args, env);
    if (!r.ok) {
        const why = r.error ? `could not run gh (${r.error})` : `gh exited ${r.status}: ${r.stderr.split(/\r?\n/)[0] || '(no stderr)'}`;
        throw unsure(`${what}: ${why}`);
    }
    try { return JSON.parse(r.stdout); } catch {
        throw unsure(`${what}: gh did not return JSON`);
    }
}

/** { sha, tree } of a branch's head. */
function branchHead(repo, branch, env) {
    const j = ghJson(['api', `repos/${repo}/branches/${branch}`], `reading ${repo} branch ${branch}`, env);
    const sha = j && j.commit && j.commit.sha;
    const tree = j && j.commit && j.commit.commit && j.commit.commit.tree && j.commit.commit.tree.sha;
    if (!SHA_RE.test(String(sha)) || !SHA_RE.test(String(tree))) throw unsure(`reading ${repo} branch ${branch}: no commit sha and tree in the answer`);
    return { sha, tree };
}

/** { state, oid }: the PR's state and, once merged, its merge commit. */
function prMergeState(repo, pr, env) {
    const j = ghJson(['pr', 'view', String(pr), '--repo', repo, '--json', 'state,mergeCommit'], `reading ${repo}#${pr} after the merge`, env);
    const oid = j && j.mergeCommit && String(j.mergeCommit.oid || '').toLowerCase();
    if (j && j.state === 'MERGED' && !SHA_RE.test(oid)) return { state: 'MERGED without a merge commit yet', oid: null };
    return { state: String(j && j.state), oid: oid || null };
}

function commitTree(repo, sha, env, { missingRefuse = false } = {}) {
    const want = String(sha || '').toLowerCase();
    const what = `reading ${repo} commit ${want}`;
    const r = runGh(['api', `repos/${repo}/commits/${want}`], env);
    if (!r.ok) {
        const firstLine = r.stderr.split(/\r?\n/)[0] || '(no stderr)';
        if (missingRefuse && !r.error && /HTTP (?:404|422)\b|No commit found for SHA/i.test(r.stderr)) {
            throw refuse(`--gate-head ${want} was not found in ${repo} on GitHub (${firstLine})`);
        }
        const why = r.error ? `could not run gh (${r.error})` : `gh exited ${r.status}: ${firstLine}`;
        throw unsure(`${what}: ${why}`);
    }
    let j;
    try { j = JSON.parse(r.stdout); } catch {
        throw unsure(`${what}: gh did not return JSON`);
    }
    const got = String((j && j.sha) || '').toLowerCase();
    if (!got) throw unsure(`${what}: no commit sha in the answer`);
    if (got !== want) throw refuse(`${what}: GitHub answered with commit ${got}, not ${want}`);
    const tree = String((j && j.commit && j.commit.tree && j.commit.tree.sha) || '').toLowerCase();
    if (!SHA_RE.test(tree)) throw unsure(`${what}: no tree in the answer`);
    return tree;
}

// ---------------------------------------------------------------------------
// The lock.
// ---------------------------------------------------------------------------

function holderLine(h) {
    if (!h) return '(no lock)';
    return `${h.pid === null ? 'an unreadable pid' : `pid ${h.pid}`}: ${h.what}`;
}

/**
 * Waits for the repo's lock, first come first served. Resolves true once held,
 * false on timeout or a stop signal. Every poll refreshes this process's ticket.
 */
/**
 * Leaves the queue, and releases the lock if a holder handed it over in the
 * moment between this process's last poll and its leaving. Without this a
 * timed-out or stopped waiter would leave a lock naming itself.
 */
function leave(lockPath, log, q = queue) {
    q.leaveQueues([lockPath], process.pid);
    try {
        q.resetProbes();
        const r = q.releaseLock({ lockPath, pid: process.pid, staleMs: STALE_MS, log });
        if (r.released) log(`${TAG} the lock was handed over while leaving; released it`);
    } catch { /* a lock naming a dead pid is reclaimed by the next waiter */ }
}

async function acquire({ lockPath, what, timeoutMs, pollMs, log, isStopped, q = queue }) {
    const pid = process.pid;
    const body = `${pid}\n${what}\n`;
    const started = Date.now();
    let lastKey = null;
    let errors = 0;
    for (;;) {
        if (isStopped()) { leave(lockPath, log, q); return false; }
        let r;
        try {
            q.resetProbes();
            r = q.takeTurn({ lockPath, pid, what, body, staleMs: STALE_MS, log });
            errors = 0;
        } catch (e) {
            // Windows refuses a read while another process renames the file.
            errors++;
            log(`${TAG} lock poll failed (${e.code || e.message}), attempt ${errors} of 10`);
            if (errors >= 10) { leave(lockPath, log, q); throw unsure(`could not poll ${lockPath}`); }
            await sleep(pollMs);
            continue;
        }
        if (r.acquired) return true;
        const key = `${r.position}/${r.of}/${r.holder ? r.holder.text : ''}`;
        if (key !== lastKey) {
            log(`${TAG} waiting for ${path.basename(lockPath)}: place ${r.position} of ${r.of}. Held by ${holderLine(r.holder)}`);
            lastKey = key;
        }
        if (Date.now() - started >= timeoutMs) { leave(lockPath, log, q); return false; }
        await sleep(pollMs);
    }
}

/**
 * The stop-signal handler for one run. A waiter leaves its ticket and exits 2.
 * A holder only records the signal: the merge in flight finishes and the
 * finally block releases the lock, because a lock dropped mid-merge would let
 * the next merger read a base that is about to move.
 */
function signalHandler({ lockPath, state, exit = (code) => process.exit(code), err = (line) => console.error(line) }) {
    return (sig) => {
        state.stopped = sig;
        if (state.held) return;
        try { leave(lockPath, err); } catch { /* the heartbeat expires it */ }
        err(`${TAG} INDETERMINATE: stopped by ${sig} while waiting; lock NOT taken`);
        exit(2);
    };
}

function release(lockPath, log) {
    try {
        queue.leaveQueues([lockPath], process.pid);
        queue.resetProbes();
        const r = queue.releaseLock({ lockPath, pid: process.pid, staleMs: STALE_MS, log });
        if (r.released && r.to) log(`${TAG} lock handed to queued pid ${r.to.pid}`);
        else if (r.released) log(`${TAG} lock released to ${path.basename(r.aside)}`);
        else log(`${TAG} lock not released: ${r.why}`);
    } catch (e) {
        log(`${TAG} could not release ${lockPath} (${e.code || e.message}); move it aside by hand if pid ${process.pid} is gone`);
    }
}

// ---------------------------------------------------------------------------
// The merge, run while the lock is held.
// ---------------------------------------------------------------------------

/** package.json text at a commit through the contents API, null when there is none. */
function pkgAtRemote(repo, sha, env) {
    const r = runGh(['api', `repos/${repo}/contents/package.json?ref=${sha}`], env);
    if (!r.ok && /HTTP 404|Not Found/i.test(r.stderr)) return null;
    if (!r.ok) throw unsure(`reading package.json at ${sha}: ${r.error ? `could not run gh (${r.error})` : `gh exited ${r.status}`}`);
    try {
        const j = JSON.parse(r.stdout);
        if (j.encoding !== 'base64' || typeof j.content !== 'string') throw new Error('no base64 content');
        return Buffer.from(j.content, 'base64').toString('utf8');
    } catch (e) {
        throw unsure(`reading package.json at ${sha}: ${e.message}`);
    }
}

/**
 * The fast lane, judged on what GitHub will merge: the receipt's tree is the
 * head's tree, and the classifier says eligible for GitHub's own diff.
 */
function checkFastLane({ repo, baseRef, base, head, cmp, provedTree, receipt, pkgText, log }) {
    if (String(receipt.tree).toLowerCase() !== provedTree) {
        throw refuse(`the fast-lane receipt proves tree ${receipt.tree}, but ${head} has tree ${provedTree} on GitHub`);
    }
    let config;
    try { config = fastLane.parseConfig(pkgText); } catch (e) {
        throw refuse(`the autodevFastLane config at ${baseRef} ${base.sha} is unreadable (${e.message}); run the full gate`);
    }
    const { verdict: v, problem } = fastLane.profileProblem(receipt, fastLane.filesFromCompare(cmp), config);
    if (problem) {
        throw refuse(`${baseRef}...${head} on GitHub's diff, with the config at ${baseRef} ${base.sha.slice(0, 12)}: ${problem}. Run the full gate`);
    }
    if (receipt.profile === 'preview') {
        log(`${TAG} preview profile: ${v.changedLines} changed lines in ${v.files} file(s) against ${baseRef}, every path inside autodevFastLane.previewPaths; `
            + `steps green on tree ${provedTree.slice(0, 12)}`);
        return;
    }
    log(`${TAG} fast lane: ${v.changedLines} changed lines in ${v.files} file(s) against ${baseRef}, limit ${v.maxLines}; `
        + `steps green on tree ${provedTree.slice(0, 12)}`);
}

/**
 * The split gate, judged on what GitHub holds now: the receipt is the local
 * part of this tree, the diff may be split, and the required check proves the
 * part that was skipped.
 */
function checkSplit({ repo, baseRef, base, head, cmp, provedTree, receipt, pkgText, env, log }) {
    const no = (why) => refuse(`the split receipt does not count: ${why}. Run the full gate`);
    if (String(receipt.tree).toLowerCase() !== provedTree) throw no(`it proves tree ${receipt.tree}, but ${head} has tree ${provedTree} on GitHub`);
    const { split, problem } = splitGate.parseSplit(pkgText);
    if (problem) throw no(problem);
    const other = splitGate.receiptMatches(receipt, split);
    if (other) throw no(other);
    const reasons = splitGate.splitReasons(fastLane.filesFromCompare(cmp), pkgText, split);
    if (reasons.length) throw no(reasons.slice(0, 4).join('; '));
    const protection = ghJson(['api', `repos/${repo}/branches/${baseRef}`], `reading the required checks of ${baseRef}`, env).protection;
    const runs = ghJson(['api', `repos/${repo}/commits/${head}/check-runs?check_name=${encodeURIComponent(split.check)}&filter=latest&per_page=100`],
        `reading "${split.check}" on ${head}`, env);
    const why = splitGate.checkProblem({
        split, head, protection, runs, readJob: (id) => ghJson(['api', `repos/${repo}/actions/jobs/${id}`], `reading the job behind "${split.check}"`, env),
    });
    if (why) throw no(why);
    log(`${TAG} split gate: "${split.local}" green here on tree ${provedTree.slice(0, 12)}, "${split.checkRuns}" green in the required check "${split.check}" at ${base.sha.slice(0, 7)}...${head.slice(0, 7)}`);
}

async function mergeHeld({ repo, pr, head, env, log, readbackMs, pollMs, fastReceipt = null, splitReceipt = null, override = null, sensitiveOverride = null, escalation = false, escalationFrom = null, gateHead = null, record = null }) {
    const view = ghJson(['pr', 'view', String(pr), '--repo', repo, '--json', 'headRefOid,baseRefName,state'],
        `reading ${repo}#${pr}`, env);
    if (view.state !== 'OPEN') throw refuse(`${repo}#${pr} is ${view.state}, not OPEN`);
    if (String(view.headRefOid).toLowerCase() !== head) {
        throw refuse(`${repo}#${pr} head is ${view.headRefOid}, not the proved head ${head}. Gate the PR's current head, or push the proved one`);
    }
    const baseRef = view.baseRefName;
    if (!baseRef || typeof baseRef !== 'string') throw unsure(`${repo}#${pr} has no base branch in the answer`);

    const base = branchHead(repo, baseRef, env);
    const cmp = ghJson(['api', `repos/${repo}/compare/${base.sha}...${head}`], `comparing ${baseRef} with ${head}`, env);
    if (typeof cmp.behind_by !== 'number') throw unsure(`comparing ${baseRef} with ${head}: no behind_by in the answer`);
    if (cmp.behind_by !== 0) {
        throw refuse(`${head} is ${cmp.behind_by} commit(s) behind ${baseRef} at ${base.sha}. Rebase onto origin/${baseRef} and gate that tree again`);
    }
    if (escalationFrom) {
        const same = samePatchOnGitHub(repo, base.sha, escalationFrom, head, env);
        if (same.problem) throw refuse(`the escalation receipt approved ${escalationFrom.slice(0, 12)}, not ${head.slice(0, 12)}, and ${same.problem}. Run the code-reviewer agent on the current head`);
        log(`${TAG} escalation receipt carried from ${escalationFrom.slice(0, 12)}: patch-id ${same.id.slice(0, 12)} is the same at ${head.slice(0, 12)}`);
    }
    const provedTree = commitTree(repo, head, env);
    if (gateHead) {
        const gatedTree = commitTree(repo, gateHead, env, { missingRefuse: true });
        if (gatedTree !== provedTree) {
            throw refuse(`--gate-head ${gateHead} has tree ${gatedTree} on GitHub, but ${head} has tree ${provedTree}. The receipt proves other files: gate ${head}`);
        }
        log(`${TAG} gate receipt carried from ${gateHead.slice(0, 12)}: GitHub reports tree ${provedTree.slice(0, 12)} for it and for ${head.slice(0, 12)}`);
    }
    // package.json at the base is read once: the fast lane and the sensitive
    // classifier both take their config from it.
    const pkgText = pkgAtRemote(repo, base.sha, env);
    if (fastReceipt) checkFastLane({ repo, baseRef, base, head, cmp, provedTree, receipt: fastReceipt, pkgText, log });
    if (splitReceipt) checkSplit({ repo, baseRef, base, head, cmp, provedTree, receipt: splitReceipt, pkgText, env, log });
    const sensitive = sensitiveReasons(cmp, pkgText);
    const escalated = escalation || Boolean(sensitiveOverride);
    if (sensitive.length && !escalated) {
        throw refuse(`${repo}#${pr} is a sensitive diff (${sensitive.slice(0, 4).join('; ')}${sensitive.length > 4 ? `; and ${sensitive.length - 4} more` : ''}), `
            + 'and needs --escalation-receipt FILE: dispatch the code-reviewer agent on opus and save the JSON it prints. A review override does not waive it');
    }
    if (sensitive.length) {
        log(`${TAG} sensitive diff (${sensitive.length} reason(s)); ${escalation ? 'the escalation receipt is on file' : 'waived by --sensitive-override'}`);
    }
    let risks = [];
    if (!escalated) {
        risks = riskClassesOnGitHub(repo, base.sha, head, cmp, env);
    } else if (override || sensitiveOverride) {
        // The escalation receipt or sensitive override already meets the bar, so this read only feeds the ledger.
        try {
            risks = riskClassesOnGitHub(repo, base.sha, head, cmp, env);
        } catch (e) {
            if (!(e instanceof Stop)) throw e;
            risks = null;
            log(`${TAG} risk classes not recorded in the ledger: ${e.message}`);
        }
    }
    if (!escalated && risks.length) {
        const named = risks.slice(0, 4).map((x) => (x.file ? `${x.class} (${x.file})` : x.class)).join('; ');
        throw refuse(`${repo}#${pr} is in a risk class (${named}${risks.length > 4 ? `; and ${risks.length - 4} more` : ''}), `
            + 'and needs --escalation-receipt FILE: dispatch the code-reviewer agent on opus and save the JSON it prints. A review override does not waive it');
    }
    if (override) {
        let file;
        try {
            file = appendDeployEvent({ kind: 'review-override', repo, pr, head, reason: override, sensitive: sensitive.length > 0, risk_classes: risks ? [...new Set(risks.map((x) => x.class))] : null }, env);
        } catch (e) {
            throw refuse(`could not record the review override in the deploy ledger (${e.code || e.message}); an unrecorded override does not merge`);
        }
        log(`${TAG} REVIEW OVERRIDE recorded in ${file}: ${override}`);
    }
    if (sensitiveOverride) {
        let file;
        try {
            file = appendDeployEvent({ kind: 'sensitive-override', repo, pr, head, reason: sensitiveOverride, sensitive: sensitive.length > 0, risk_classes: risks ? [...new Set(risks.map((x) => x.class))] : null, builderModel: record && record.builderModel ? record.builderModel : null }, env);
        } catch (e) {
            throw refuse(`could not record the sensitive override in the deploy ledger (${e.code || e.message}); an unrecorded override does not merge`);
        }
        log(`${TAG} SENSITIVE OVERRIDE recorded in ${file}: ${sensitiveOverride}`);
    }
    log(`${TAG} ${repo}#${pr}: head ${head} contains ${baseRef} at ${base.sha.slice(0, 7)}; merging`);

    const m = runGh(['pr', 'merge', String(pr), '--repo', repo, '--rebase', '--match-head-commit', head], env);

    // Judge THIS PR, never the branch: another writer can move the base at any
    // moment, and gh can fail after GitHub accepted the request (a timeout, a
    // dropped connection). So the PR's own state says whether the merge landed,
    // and its merge commit's tree is compared. gh failing to run or timing out
    // gets the whole readback window; a gh that answered with an error gets a
    // short grace, then counts as GitHub's refusal.
    const waitMs = m.ok || m.error ? readbackMs : Math.min(readbackMs, 3 * pollMs);
    const deadline = Date.now() + waitMs;
    let after = prMergeState(repo, pr, env);
    while (after.state !== 'MERGED' && Date.now() < deadline) {
        await sleep(Math.min(pollMs, 2000));
        after = prMergeState(repo, pr, env);
    }
    if (after.state !== 'MERGED') {
        const secs = `${Math.round(waitMs / 1000)} s`;
        if (m.error) throw unsure(`gh pr merge did not complete (${m.error}) and ${repo}#${pr} is ${after.state} after ${secs}; read it before retrying`);
        if (!m.ok) throw refuse(`GitHub refused the merge (gh exited ${m.status}): ${m.stderr.split(/\r?\n/)[0] || '(no stderr)'}; ${repo}#${pr} is ${after.state}`);
        throw unsure(`gh pr merge exited 0 but ${repo}#${pr} is ${after.state} after ${secs}; read it before retrying`);
    }
    if (!m.ok) log(`${TAG} gh pr merge ${m.error ? `failed (${m.error})` : `exited ${m.status}`}, but ${repo}#${pr} is MERGED; judging its merge commit`);
    const mergedTree = commitTree(repo, after.oid, env);
    if (mergedTree !== provedTree) {
        throw refuse(`MERGED TREE DIFFERS FROM THE PROVED TREE. ${repo}#${pr} merged as ${after.oid} with tree ${mergedTree}; `
            + `the gated head ${head} has tree ${provedTree}. The merge stands and nothing undoes it: `
            + `gate ${baseRef} at ${after.oid} now`);
    }
    // Recorded before the base is read again: that read only feeds the note
    // below, and a gh failure there must not leave a completed merge unrecorded.
    if (record) recordMerge({ kind: 'merge', repo, pr, head, mergeCommit: after.oid, ...record }, env, log);
    const now = branchHead(repo, baseRef, env);
    const since = now.sha === after.oid ? '' : `; ${baseRef} has since moved to ${now.sha}, past this merge`;
    log(`${TAG} merged ${repo}#${pr} as ${after.oid}: tree ${mergedTree.slice(0, 12)} matches the proved tree${since}`);
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function parseArgs(argv) {
    const out = {
        cmd: null, repo: null, pr: null, head: null, receipt: null, gateRun: null, gateHead: null, fastLane: null, splitReceipt: null, timeoutMs: null,
        reviewReceipt: null, reviewOverride: null, sensitiveOverride: null, escalation: null, builderModel: null, help: false, bad: null,
    };
    const takes = {
        '--repo': 'repo', '--pr': 'pr', '--head': 'head', '--gate-receipt': 'receipt', '--gate-run': 'gateRun', '--gate-head': 'gateHead',
        '--fast-lane-receipt': 'fastLane', '--split-receipt': 'splitReceipt', '--wait-timeout-ms': 'timeoutMs',
        '--review-receipt': 'reviewReceipt', '--review-override': 'reviewOverride', '--sensitive-override': 'sensitiveOverride', '--escalation-receipt': 'escalation',
        '--builder-model': 'builderModel',
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') { out.help = true; continue; }
        if (takes[a]) {
            const v = argv[i + 1];
            if (v === undefined || v.startsWith('--')) { out.bad = `${a} needs a value`; break; }
            out[takes[a]] = v;
            i++;
            continue;
        }
        if (!out.cmd && !a.startsWith('-')) { out.cmd = a; continue; }
        out.bad = `unknown argument ${a}`;
        break;
    }
    return out;
}

function help() {
    console.log('usage: node merge-lock.js merge --repo OWNER/NAME --pr N --head SHA --gate-receipt FILE --review-receipt FILE');
    console.log('                                  [--escalation-receipt FILE] [--wait-timeout-ms N]');
    console.log('       node merge-lock.js merge --repo OWNER/NAME --pr N --head SHA --fast-lane-receipt FILE --review-receipt FILE');
    console.log('                                  [--escalation-receipt FILE] [--wait-timeout-ms N]');
    console.log('       node merge-lock.js merge ... --review-override "<reason>"   (in place of --review-receipt)');
    console.log('       node merge-lock.js merge ... --sensitive-override "<reason>"   (owner-authorized escalation waiver when opus is unavailable; full gate + 0 P0s required)');
    console.log('       node merge-lock.js merge ... --builder-model <id>   (optional: the model that wrote the change, for the merge event)');
    console.log('       node merge-lock.js merge ... --gate-receipt FILE --gate-run OWNER/NAME#RUN_ID   (a receipt from a GitHub Actions run)');
    console.log('       node merge-lock.js merge ... --split-receipt FILE   (split-gate.js: the local part, beside the required GitHub check that ran the rest)');
    console.log('       node merge-lock.js merge ... --gate-receipt FILE --gate-head SHA   (the receipt gated SHA, whose tree GitHub reports equal to --head)');
    console.log('       node merge-lock.js status --repo OWNER/NAME');
    console.log('');
    console.log('Merges one PR under a per-repo lock (<home>/.claude/autodev/locks/merge-<owner>__<name>.lock),');
    console.log('first come first served. Refuses unless the PR head is --head, --head is not behind its base,');
    console.log('and the last run in the receipt names --head and ends with "gate-lock: verdict PASS (exit 0)"');
    console.log('or "gate-receipt: exit 0". Merges with gh pr merge --rebase --match-head-commit, then reads the');
    console.log('merged tree back.');
    console.log('');
    console.log('A receipt from any repo\'s gate (the gate command last, never piped):');
    console.log(`  bash: ${WRAPPER_BASH}`);
    console.log(`  pwsh: ${WRAPPER_PWSH}`);
    console.log('A receipt downloaded from GitHub Actions is bound to its run: --gate-run OWNER/NAME#RUN_ID, or a');
    console.log('"gate-run: OWNER/NAME#RUN_ID" line in its last run, makes merge-lock read the run and refuse unless it');
    console.log(`is in --repo, a workflow_dispatch of ${GATE_RUN_WORKFLOW}, completed with conclusion success, and`);
    console.log('either ran on --head or holds an unexpired artifact gate-receipt-<head>. Flag and line must agree.');
    console.log('A gh failure reading the run is indeterminate (exit 2) and merges nothing.');
    console.log('A small candidate can pass --fast-lane-receipt instead, the JSON that fast-lane.js run writes. It');
    console.log('must name --head and its tree on GitHub, record lint, typecheck, test and build at exit 0, and');
    console.log('GitHub\'s own diff must classify eligible too. A receipt with profile "preview" records typecheck');
    console.log('and build (and test, when the base sets autodevFastLane.previewTest) and needs every path of');
    console.log('GitHub\'s diff inside autodevFastLane.previewPaths, read from package.json at the base, with no');
    console.log('sensitive path. No previewPaths at the base refuses it.');
    console.log('');
    console.log('Every merge also needs a review: --review-receipt FILE, the JSON cheap-review.js writes, with schema 1,');
    console.log('this repo, PR and head exactly, and verdict "approve", or verdict "escalate" beside a valid');
    console.log('--escalation-receipt for the same repo, PR and head. --review-override "<reason>" (10+ characters)');
    console.log('replaces it when review cannot run; the reason goes into the lock meta line and one line appended to');
    console.log('the deploy ledger events file, and it cannot be combined with --review-receipt.');
    console.log('A sensitive diff (fast-lane.js sensitive patterns on GitHub\'s file list, or a list or config that');
    console.log('cannot be read) also needs --escalation-receipt FILE: {schema:1, repo, pr, head, reviewer:"code-reviewer",');
    console.log('model containing "opus", verdict:"approve"}, which the code-reviewer agent prints. An override does not');
    console.log('waive it. The same holds for a diff in a risk class, which merge-lock derives from GitHub\'s own diff with');
    console.log('cheap-review.js (paid call, job, link token, over 1000 lines, or a diff it cannot read). It never reads a receipt\'s risk_classes.');
    console.log('Every merge whose tree reads back equal appends one "merge" event to the deploy ledger events file:');
    console.log('repo, pr, head, mergeCommit, receipt (gate or fast-lane), reviewer (cheap-review, code-reviewer or override),');
    console.log('reviewerModel and reviewerVendor from the receipt or null, builderModel from --builder-model or null, override.');
    console.log('A failed write prints "merge event NOT recorded" on stderr and leaves the exit code alone.');
    console.log('Exit 0 merged with the proved tree, 1 refused or a different tree, 2 indeterminate.');
    console.log('env: AUTODEV_GH_BIN (default gh), AUTODEV_MERGE_LOCK_POLL_MS, AUTODEV_MERGE_LOCK_READBACK_MS, AUTODEV_DEPLOY_EVENTS');
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) { help(); return; }
    const log = (line) => console.log(line);
    const env = process.env;
    const fail = (exit, msg) => { console.error(`${TAG} ${exit === 2 ? 'INDETERMINATE' : 'REFUSED'}: ${msg}`); process.exitCode = exit; };

    if (args.bad) return fail(1, `${args.bad}; see --help`);
    if (!['merge', 'status'].includes(args.cmd)) return fail(1, `${args.cmd ? `unknown command ${args.cmd}` : 'no command given'}; see --help`);
    if (!REPO_RE.test(String(args.repo))) return fail(1, '--repo must be OWNER/NAME');
    const lockPath = lockPathFor(args.repo);

    if (args.cmd === 'status') {
        const s = queue.readStatus(lockPath, STALE_MS);
        log(`${TAG} ${lockPath}: ${s.holder ? holderLine(s.holder) : 'free'}; ${s.queue.length} queued`);
        for (const t of s.queue) log(`${TAG}   queued pid ${t.pid} since ${t.arrived}: ${t.what}`);
        return;
    }

    const pr = Number(args.pr);
    if (!Number.isInteger(pr) || pr <= 0) return fail(1, '--pr must be a PR number');
    const head = String(args.head || '').toLowerCase();
    if (!SHA_RE.test(head)) return fail(1, '--head must be the full 40-character commit sha');
    const timeoutMs = args.timeoutMs === null ? DEFAULT_TIMEOUT_MS : Number(args.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) return fail(1, '--wait-timeout-ms must be a number of milliseconds');
    if (args.receipt && args.fastLane) return fail(1, 'pass --gate-receipt or --fast-lane-receipt, not both');
    if (args.splitReceipt && (args.receipt || args.fastLane)) return fail(1, 'pass --split-receipt alone, not beside --gate-receipt or --fast-lane-receipt');
    if (args.gateRun !== null && !args.receipt) return fail(1, '--gate-run goes with --gate-receipt only');
    if (args.gateHead !== null && !args.receipt) return fail(1, '--gate-head goes with --gate-receipt only');
    const gateHead = args.gateHead === null ? null : args.gateHead.toLowerCase();
    if (gateHead !== null && !SHA_RE.test(gateHead)) return fail(1, '--gate-head must be the full 40-character commit sha');
    if (gateHead === head) return fail(1, '--gate-head is --head itself; leave it out');
    if (args.reviewReceipt && args.reviewOverride !== null) return fail(1, 'pass --review-receipt or --review-override, not both');
    if (args.reviewOverride !== null && args.sensitiveOverride !== null) return fail(1, 'pass --review-receipt with --sensitive-override, never --review-override');
    if (args.escalation !== null && args.sensitiveOverride !== null) return fail(1, 'pass --escalation-receipt or --sensitive-override, not both');
    if ((args.fastLane || args.splitReceipt) && args.sensitiveOverride !== null) return fail(1, '--sensitive-override requires a full --gate-receipt, not --fast-lane-receipt or --split-receipt');
    let fastReceipt = null;
    let splitReceipt = null;
    let receiptText = null;
    if (args.splitReceipt) {
        const p = splitGate.receiptProblem(args.splitReceipt, head);
        if (p.problem) return fail(1, p.problem);
        splitReceipt = p.receipt;
    } else if (args.fastLane) {
        const f = fastLane.receiptProblem(args.fastLane, head);
        if (f.problem) return fail(1, f.problem);
        fastReceipt = f.receipt;
    } else {
        if (!args.receipt) return fail(1, receiptProblem(args.receipt, head));
        try { receiptText = readText(args.receipt); } catch (e) { return fail(1, `cannot read --gate-receipt ${args.receipt} (${e.code || e.message})`); }
        const why = gateHead
            ? sameTreeReceiptProblem(args.receipt, gateHead, { text: receiptText })
            : (args.sensitiveOverride !== null
                ? sameTreeReceiptProblem(args.receipt, head, { text: receiptText, forFlag: '--sensitive-override' })
                : receiptProblem(args.receipt, head, { text: receiptText }));
        if (why) return fail(1, why);
    }
    const target = { repo: args.repo, pr, head };
    const carry = { from: null };
    let override = null;
    let sensitiveOverride = null;
    if (args.sensitiveOverride !== null) {
        const so = normalizeOverride(args.sensitiveOverride, '--sensitive-override');
        if (so.problem) return fail(1, so.problem);
        sensitiveOverride = so.reason;
    }
    if (args.reviewOverride !== null) {
        const o = normalizeOverride(args.reviewOverride);
        if (o.problem) return fail(1, o.problem);
        override = o.reason;
    } else {
        const why = reviewReceiptProblem(args.reviewReceipt, target, args.escalation, carry, sensitiveOverride);
        if (why) return fail(1, why);
    }
    if (args.escalation !== null) {
        const why = escalationReceiptProblem(args.escalation, target, carry);
        if (why) return fail(1, why);
    }
    // Last of the receipt checks: it is the only one that asks GitHub, so a
    // receipt refused on its own text is refused before gh is called.
    if (splitReceipt) {
        // A dispatched full gate on this head is the nearer verdict, and may be red.
        const runStop = dispatchGateFor({ repo: args.repo, head, env });
        if (runStop) return fail(runStop.exit, runStop.message);
    } else if (!args.fastLane) {
        const proved = { runId: null };
        const runStop = gateRunProblem({
            flag: args.gateRun, file: args.receipt, repo: args.repo, head: gateHead || head, env,
            headFlag: gateHead ? '--gate-head' : '--head', proved, text: receiptText,
        }) || (gateHead && dispatchGateFor({ repo: args.repo, head, env, carryFrom: gateHead, skipRunId: proved.runId }));
        if (runStop) return fail(runStop.exit, runStop.message);
    }
    // Read now, straight after the receipts were checked, not after a lock wait
    // in which a receipt file could be rewritten.
    const record = {
        receipt: splitReceipt ? 'split' : fastReceipt ? 'fast-lane' : 'gate',
        ...reviewerOf({ override, reviewFile: args.reviewReceipt, escalationFile: args.escalation }),
        builderModel: receiptField(args, 'builderModel'),
        override: override !== null || sensitiveOverride !== null,
        ...(sensitiveOverride !== null ? { sensitiveOverride: true } : {}),
        ...(gateHead ? { gateHead } : {}),
    };

    const pollMs = Math.max(50, Number(env.AUTODEV_MERGE_LOCK_POLL_MS) || 3000);
    const readbackMs = Math.max(0, Number(env.AUTODEV_MERGE_LOCK_READBACK_MS) || 60000);
    const state = { stopped: null, held: false };
    const onSignal = signalHandler({ lockPath, state });
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => onSignal(s));

    const what = `merge-lock.js merge ${args.repo}#${pr} head ${head}, started ${new Date().toISOString().slice(0, 19)}Z`
        + (override ? `, REVIEW OVERRIDE "${override}"` : '')
        + (sensitiveOverride ? `, SENSITIVE OVERRIDE "${sensitiveOverride}"` : '');
    try {
        const got = await acquire({ lockPath, what, timeoutMs, pollMs, log, isStopped: () => Boolean(state.stopped) });
        if (!got) return fail(2, `lock ${path.basename(lockPath)} not taken within ${timeoutMs} ms; nothing was merged`);
        state.held = true;
        log(`${TAG} lock taken: ${lockPath} (pid ${process.pid})`);
        await mergeHeld({ repo: args.repo, pr, head, env, log, readbackMs, pollMs, fastReceipt, splitReceipt, override, sensitiveOverride, escalation: args.escalation !== null, escalationFrom: carry.from, gateHead, record });
    } catch (e) {
        if (e instanceof Stop) return fail(e.exit, e.message);
        return fail(2, `internal error (${e && e.message}); read ${args.repo}#${pr} before retrying`);
    } finally {
        if (state.held) release(lockPath, log);
    }
}

module.exports = {
    lockPathFor, receiptProblem, sameTreeReceiptProblem, gateRunProblem, receiptGateRun, parseGateRun, GATE_RUN_WORKFLOW, reviewReceiptProblem, escalationReceiptProblem, normalizeOverride, sensitiveReasons,
    riskClassesOnGitHub, samePatchOnGitHub, appendDeployEvent, readText, parseArgs, ghCommand, signalHandler, acquire, PASS_LINE, EXIT_PASS,
};

if (require.main === module) {
    main().catch((e) => {
        console.error(`${TAG} INDETERMINATE: ${e && e.stack ? e.stack : e}`);
        process.exitCode = 2;
    });
}
