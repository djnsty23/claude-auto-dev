#!/usr/bin/env node
// Tests for plugins/autodev-core/scripts/merge-lock.js: one merger per repo,
// a proved head, an unmoved base and a merged tree read back.
// Run: node tooling/test-merge-lock.js
// Exits 1 on any failure, 0 when all pass.
//
// EVERY MERGE CASE PASSES A VALID REVIEW RECEIPT (reviewOf below) beside its
// gate or fast-lane receipt, because merge-lock refuses a merge without one.
// Section G is that requirement's subject: a missing, mismatched or
// non-approving review receipt, an override, and the escalation receipt a
// sensitive diff needs.
//
// THE SUBJECT RUNS AS A SUBPROCESS against a gh stub. The stub is a node
// script written into the fixture and named by AUTODEV_GH_BIN, because a .cmd
// shim is not found without a shell. It answers the five gh calls merge-lock
// makes from a JSON state file, logs every call with a timestamp and the
// caller's label, and on `pr merge` moves the base branch to the state's
// `afterMerge` commit. HOME and USERPROFILE point at the fixture, so the lock
// lands under a scratch home and never under the real one.
//
// THE LIVENESS CASES USE REAL PIDS. A dead holder is the pid of a node child
// that has exited. On Windows, a live MSYS-only holder is the MSYS pid of a
// Git Bash shell, which tasklist cannot see; that case is skipped, and says
// so, on a host without Git's bash.

'use strict';

// Capacity admission (capacity.js) would probe this machine and write its
// machine-wide ledger. Its behaviour is test-capacity-admission.js's subject.
process.env.AUTODEV_CAPACITY = 'off';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SUBJECT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'merge-lock.js');
const ml = require(SUBJECT);
const cheapReview = require(path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'cheap-review.js'));

let pass = 0;
let fail = 0;
let skipped = 0;
const failures = [];

function check(label, ok, detail) {
    if (ok) pass++;
    else { fail++; failures.push(label); }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mlock'));
const HOME = path.join(root, 'home');
fs.mkdirSync(HOME, { recursive: true });
const REPO = 'Acme/Widget';
const LOCK = ml.lockPathFor(REPO, HOME);
const sha = (c) => c.repeat(40);
const HEAD = sha('a');
const BASE0 = sha('b');
const MERGED = sha('c');
const TREE = sha('d');

const STUB = path.join(root, 'gh-stub.js');
fs.writeFileSync(STUB, `'use strict';
const fs = require('fs');
const args = process.argv.slice(2);
const stateFile = process.env.MLOCK_STUB_STATE;
const logFile = process.env.MLOCK_STUB_LOG;
const who = process.env.MLOCK_STUB_WHO || '?';
const log = (what) => fs.appendFileSync(logFile, Date.now() + ' ' + who + ' ' + what + '\\n');
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
log(args.join(' '));
if (st.down) { process.stderr.write('error connecting to api.github.com\\n'); process.exitCode = 1; return; }
const out = (o) => process.stdout.write(JSON.stringify(o));
const prOf = (n) => (st.prs && st.prs[n]) || st.pr;
if (args[0] === 'pr' && args[1] === 'view') { out(prOf(args[2])); return; }
if (args[0] === 'api') {
    const p = args[1];
    let m;
    if ((m = /^repos\\/[^/]+\\/[^/]+\\/branches\\/(.+)$/.exec(p))) {
        if (st.branchDownAfterMerge && st.pr.state === 'MERGED') { process.stderr.write('gh: Server Error (HTTP 502)\\n'); process.exitCode = 1; return; }
        const b = st.branches[m[1]];
        out({ name: m[1], commit: { sha: b.sha, commit: { tree: { sha: b.tree } } }, protection: st.protection });
        return;
    }
    // The split gate: check runs by head and name, and the job behind one.
    if ((m = /\\/commits\\/([0-9a-f]{40})\\/check-runs\\?(.+)$/.exec(p))) {
        if (st.checksDown) { process.stderr.write('gh: Server Error (HTTP 502)\\n'); process.exitCode = 1; return; }
        const list = ((st.checkRuns || {})[m[1]] || []).filter((c) => c.name === new URLSearchParams(m[2]).get('check_name'));
        out({ total_count: st.checksTotal || list.length, check_runs: list });
        return;
    }
    if ((m = /\\/actions\\/jobs\\/([0-9]+)$/.exec(p))) { out((st.jobs || {})[m[1]] || {}); return; }
    if ((m = /\\/compare\\/([0-9a-f]{40})\\.\\.\\.([0-9a-f]{40})$/.exec(p)) && args.includes('Accept: application/vnd.github.v3.diff')) {
        if (st.diffRefused) { process.stderr.write('gh: Sorry, the diff exceeded the maximum number of lines (HTTP 406)\\n'); process.exitCode = 1; return; }
        if (st.diffSlow) { process.stderr.write('gh: The diff is taking too long to generate. (HTTP 422)\\n'); process.exitCode = 1; return; }
        if (st.diffDown) { process.stderr.write('gh: Server Error (HTTP 502)\\n'); process.exitCode = 1; return; }
        if (st.diffHuge) { process.stdout.write('x'.repeat(33 * 1024 * 1024)); return; }
        if (st.diffDownFor === m[2]) { process.stderr.write('gh: Server Error (HTTP 502)\\n'); process.exitCode = 1; return; }
        if (st.diffs && typeof st.diffs[m[2]] === 'string') { process.stdout.write(st.diffs[m[2]]); return; }
        process.stdout.write(typeof st.diff === 'string' ? st.diff : 'diff --git a/src/components/Footer.tsx b/src/components/Footer.tsx\\n--- a/src/components/Footer.tsx\\n+++ b/src/components/Footer.tsx\\n@@ -1 +1 @@\\n+export const a = 1\\n');
        return;
    }
    if ((m = /\\/compare\\/([0-9a-f]{40})\\.\\.\\.([0-9a-f]{40})$/.exec(p))) {
        const behind = st.contains ? (st.contains[m[2]] === m[1] ? 0 : 1) : st.behindBy;
        out({ behind_by: behind, ahead_by: 1, files: st.files });
        return;
    }
    if ((m = /\\/contents\\/package\\.json\\?ref=([0-9a-f]{40})$/.exec(p))) {
        if (typeof st.basePkg !== 'string') { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exitCode = 1; return; }
        out({ encoding: 'base64', content: Buffer.from(st.basePkg).toString('base64') });
        return;
    }
    // The dispatch probe: GitHub's runs by head and artifacts by name, empty unless a case plants them.
    if (/^repos\\/[^/]+\\/[^/]+\\/actions\\/runs\\?/.test(p) || /^repos\\/[^/]+\\/[^/]+\\/actions\\/artifacts\\?/.test(p)) {
        if (st.probeDown) { process.stderr.write('gh: Server Error (HTTP 502)\\n'); process.exitCode = 1; return; }
        const q = new URLSearchParams(p.slice(p.indexOf('?') + 1));
        if (p.includes('/actions/runs?')) {
            if (st.probeEmpty === 'runs') { out({}); return; }
            const list = (st.dispatchRuns || []).filter((r) => r.head_sha === q.get('head_sha') && r.event === q.get('event'));
            out({ total_count: list.length, workflow_runs: list });
        } else {
            if (st.probeEmpty === 'artifacts') { out({}); return; }
            const list = (st.headArtifacts || []).filter((a) => a.name === q.get('name'));
            out({ total_count: list.length, artifacts: list });
        }
        return;
    }
    if ((m = /^repos\\/[^/]+\\/[^/]+\\/actions\\/runs\\/([0-9]+)(\\/artifacts)?(\\?.*)?$/.exec(p))) {
        if (st.runDown) { process.stderr.write('gh: Server Error (HTTP 502)\\n'); process.exitCode = 1; return; }
        const run = st.runs && st.runs[m[1]];
        if (!run) { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exitCode = 1; return; }
        if (m[2]) { out({ total_count: (run.artifacts || []).length, artifacts: run.artifacts || [] }); return; }
        const { artifacts, ...rest } = run;
        out(rest);
        return;
    }
    if ((m = /\\/commits\\/([0-9a-f]{40})$/.exec(p))) {
        if (st.missingCommits && st.missingCommits.includes(m[1])) { process.stderr.write('gh: No commit found for SHA: ' + m[1] + ' (HTTP 422)\\n'); process.exitCode = 1; return; }
        if (st.commitErrors && st.commitErrors[m[1]]) { process.stderr.write(st.commitErrors[m[1]] + '\\n'); process.exitCode = 1; return; }
        const gotSha = (st.commitShas && st.commitShas[m[1]]) || m[1];
        out({ sha: gotSha, commit: { tree: { sha: st.trees[m[1]] } } });
        return;
    }
}
if (args[0] === 'pr' && args[1] === 'merge') {
    log('merge-start');
    if (st.mergeDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, st.mergeDelayMs);
    const pr = prOf(args[2]);
    if (st.mergeExit) {
        if (st.baseMovesAnyway) { st.branches[pr.baseRefName] = st.baseMovesAnyway; fs.writeFileSync(stateFile, JSON.stringify(st)); }
        process.stderr.write('GraphQL: Head branch was modified\\n');
        process.exitCode = st.mergeExit;
        return;
    }
    const lands = pr.afterMerge || st.afterMerge;
    st.branches[pr.baseRefName] = st.otherWriter || lands;
    st.trees[lands.sha] = lands.tree;
    pr.state = 'MERGED';
    pr.mergeCommit = { oid: lands.sha };
    fs.writeFileSync(stateFile, JSON.stringify(st));
    log('merge-end');
    if (st.exitAfterLanding) { process.stderr.write('Post "https://api.github.com/graphql": net/http: timeout\\n'); process.exitCode = st.exitAfterLanding; }
    return;
}
process.stderr.write('stub: unhandled ' + args.join(' ') + '\\n');
process.exitCode = 1;
`);

const LOG = path.join(root, 'calls.log');
let caseNo = 0;

// GitHub's file list for a diff that is not sensitive. Every merge classifies
// it, and a state with no list reads as sensitive.
const PLAIN_FILES = [{ filename: 'src/components/Footer.tsx', status: 'modified', additions: 3, deletions: 1, changes: 4, patch: '@@' }];

/** A fresh stub state. `over` replaces top-level keys. */
function writeState(over = {}) {
    const st = {
        files: PLAIN_FILES,
        pr: { headRefOid: HEAD, baseRefName: 'main', state: 'OPEN' },
        branches: { main: { sha: BASE0, tree: sha('e') } },
        behindBy: 0,
        trees: { [HEAD]: TREE },
        afterMerge: { sha: MERGED, tree: TREE },
        mergeExit: 0,
        mergeDelayMs: 0,
        ...over,
    };
    const file = path.join(root, `state-${++caseNo}.json`);
    fs.writeFileSync(file, JSON.stringify(st));
    return file;
}

const RECEIPT = path.join(root, 'receipt.log');
fs.writeFileSync(RECEIPT, `${HEAD}\n> gate\ngate-lock: lock taken\ngate-lock: verdict PASS (exit 0), the chain finished: the chain exited 0\n`);

function env(stateFile, who, extra = {}) {
    return {
        ...process.env,
        HOME, USERPROFILE: HOME,
        // deploy-ledger.js puts its events file under CLAUDE_CONFIG_DIR when it is
        // set, so an inherited one would send this suite's events to a real profile.
        CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
        // An inherited events file would win over both. Empty reads as unset; section H sets its own.
        AUTODEV_DEPLOY_EVENTS: '',
        AUTODEV_GH_BIN: STUB,
        AUTODEV_MERGE_LOCK_POLL_MS: '100',
        AUTODEV_MERGE_LOCK_READBACK_MS: '1500',
        MLOCK_STUB_STATE: stateFile,
        MLOCK_STUB_LOG: LOG,
        MLOCK_STUB_WHO: who,
        ...extra,
    };
}

let reviewNo = 0;
/** Writes a review receipt in the shape cheap-review.js writes; `over` replaces fields. */
function reviewOf(over = {}) {
    const file = path.join(root, `review-${++reviewNo}.json`);
    fs.writeFileSync(file, JSON.stringify({
        schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'cheap-model', verdict: 'approve', reason: '',
        findings: [], acceptance: [{ criterion: 'the footer renders', met: true, evidence: 'Footer.tsx line 3' }],
        checked_clean: ['no secrets'], story: null, diff_lines: 4, started_at: '2026-11-01T00:00:00.000Z', ms: 900, est_cost: null,
        ...over,
    }));
    return file;
}
const REVIEW = reviewOf();

function mergeArgs(extra = []) {
    return [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--gate-receipt', RECEIPT, '--review-receipt', REVIEW, ...extra];
}

function runSync(stateFile, who, extra = [], envExtra = {}) {
    const r = spawnSync(process.execPath, mergeArgs(extra), { encoding: 'utf8', env: env(stateFile, who, envExtra), timeout: 120000, windowsHide: true });
    return { exit: r.status, out: r.stdout || '', err: r.stderr || '' };
}

// The receipt reads merge-lock makes before it waits for the lock: a gate run
// and the dispatch probe. Everything else it asks gh must come after the lock.
const RECEIPT_READ = /^api repos\/[^/]+\/[^/]+\/actions\//;
const lockedCalls = (who) => calls(who).filter((c) => !RECEIPT_READ.test(c.what));

function calls(who) {
    let text = '';
    try { text = fs.readFileSync(LOG, 'utf8'); } catch { return []; }
    return text.split('\n').filter(Boolean).map((l) => {
        const [t, w, ...rest] = l.split(' ');
        return { t: Number(t), who: w, what: rest.join(' ') };
    }).filter((c) => !who || c.who === who);
}

const lockGone = () => !fs.existsSync(LOCK);
const asides = (kind) => fs.readdirSync(path.dirname(LOCK)).filter((n) => n.startsWith(path.basename(LOCK) + `.${kind}-`));
const detail = (r) => `exit ${r.exit}; ${(r.err || r.out).trim().split('\n').slice(-1)[0].slice(0, 160)}`;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function main() {
    // -----------------------------------------------------------------------
    // A. In-process: the pieces with no gh.
    // -----------------------------------------------------------------------
    check('A1. the lock path is per repo and case-insensitive',
        ml.lockPathFor('Acme/Widget', HOME) === ml.lockPathFor('acme/widget', HOME)
        && path.basename(LOCK) === 'merge-acme__widget.lock'
        && ml.lockPathFor('acme/other', HOME) !== LOCK, path.basename(LOCK));
    check('A2. a .js AUTODEV_GH_BIN runs under this node; a plain name runs as is',
        ml.ghCommand({ AUTODEV_GH_BIN: STUB }).file === process.execPath
        && ml.ghCommand({}).file === 'gh');
    {
        const f = (name, text, enc = 'utf8') => { const p = path.join(root, name); fs.writeFileSync(p, text, enc); return p; };
        const pass1 = ml.receiptProblem(RECEIPT, HEAD) === null;
        const crlf = ml.receiptProblem(f('r-crlf.log', `${HEAD}\r\ngate-lock: verdict PASS (exit 0), x\r\n`), HEAD) === null;
        const u16 = ml.receiptProblem(f('r-u16.log', Buffer.concat([Buffer.from([0xff, 0xfe]),
            Buffer.from(`${HEAD}\r\ngate-lock: verdict PASS (exit 0)\r\n`, 'utf16le')])), HEAD) === null;
        const wrongHead = /does not name head/.test(ml.receiptProblem(f('r-head.log', `${sha('9')}\ngate-lock: verdict PASS (exit 0)\n`), HEAD) || '');
        const red = /ends with "gate-lock: verdict FAIL \(exit 1\)"/.test(ml.receiptProblem(
            f('r-red.log', `${HEAD}\ngate-lock: verdict PASS (exit 0)\ngate-lock: verdict FAIL (exit 1)\n`), HEAD) || '');
        const unfinished = /no "gate-lock: verdict" line/.test(ml.receiptProblem(f('r-none.log', `${HEAD}\nnpm test\n`), HEAD) || '');
        const missing = /no --gate-receipt/.test(ml.receiptProblem(null, HEAD) || '');
        const OLD = sha('8');
        const laterUnfinished = /goes on after its last verdict/.test(ml.receiptProblem(f('r-cat1.log',
            `${OLD}\ngate-lock: verdict PASS (exit 0)\n${HEAD}\ngate-lock: lock taken\n`), HEAD) || '');
        const earlierRun = /only outside the run that printed the last PASS/.test(ml.receiptProblem(f('r-cat2.log',
            `${HEAD}\ngate-lock: verdict FAIL (exit 1)\n${OLD}\ngate-lock: verdict PASS (exit 0)\n`), HEAD) || '');
        const retryPassed = ml.receiptProblem(f('r-cat3.log',
            `${OLD}\ngate-lock: verdict FAIL (exit 1)\n${HEAD}\ngate-lock: verdict PASS (exit 0)\n`), HEAD) === null;
        check('A4b. in a log of several runs the PASS counts only for the head of the run it ended',
            laterUnfinished && earlierRun && retryPassed,
            `later unfinished run refused ${laterUnfinished}, head only in an earlier run refused ${earlierRun}, retry that passed accepted ${retryPassed}`);
        check('A3. the receipt passes on the PASS line in UTF-8, CRLF and UTF-16LE', pass1 && crlf && u16, `utf8 ${pass1}, crlf ${crlf}, utf16 ${u16}`);
        check('A4. the receipt refuses another head, a last verdict that is not PASS, no verdict and no file',
            wrongHead && red && unfinished && missing, `head ${wrongHead}, red ${red}, unfinished ${unfinished}, missing ${missing}`);

        // A product gate under the wrapper: its own summary table, a status
        // line naming another sha, and the wrapper's closing exit line.
        const table = (exit) => `gate: status base ${OLD} clean\nlint exit 0 12.3\ntest exit ${exit} 88.1\nbuild exit 0 41.0\n`;
        const wrap = (h, exit, closing = `gate-receipt: exit ${exit}`) => `${h}\n${table(exit)}${closing}\n`;
        const why = (name, text) => ml.receiptProblem(f(name, text), HEAD) || '';
        const prodPass = ml.receiptProblem(f('w-pass.log', wrap(HEAD, 0)), HEAD) === null;
        const prodU16 = ml.receiptProblem(f('w-u16.log', Buffer.concat([Buffer.from([0xff, 0xfe]),
            Buffer.from(wrap(HEAD, 0).replace(/\n/g, '\r\n'), 'utf16le')])), HEAD) === null;
        const harnessWrapped = ml.receiptProblem(f('w-harness.log',
            `${HEAD}\n> gate\ngate-lock: verdict PASS (exit 0), the chain finished\n${ml.EXIT_PASS}\n`), HEAD) === null;
        const prodRetry = ml.receiptProblem(f('w-retry.log', wrap(OLD, 1) + wrap(HEAD, 0)), HEAD) === null;
        check('A4c. a wrapper receipt passes for a product gate (UTF-8, UTF-16LE CRLF), a wrapped harness gate and a retry that passed',
            prodPass && prodU16 && harnessWrapped && prodRetry,
            `product ${prodPass}, utf16 ${prodU16}, harness wrapped ${harnessWrapped}, retry ${prodRetry}`);

        // Planted failures, one per refusal the wrapper keeps.
        const otherHead = /does not name head/.test(why('w-other.log', wrap(OLD, 0)));
        const firstShaOther = /starts with 8{40}, not a{40}/.test(why('w-first.log', `${OLD}\nHEAD is ${HEAD}\n${table(0)}${ml.EXIT_PASS}\n`));
        const headEarlierRun = /starts with 8{40}/.test(why('w-earlier.log', wrap(HEAD, 1) + wrap(OLD, 0)));
        const redFinal = /ends with "gate-receipt: exit 1", not "gate-receipt: exit 0"/.test(why('w-red.log', wrap(HEAD, 1)));
        const crashFinal = /ends with "gate-receipt: exit -1073740791"/.test(why('w-crash.log', wrap(HEAD, 0, 'gate-receipt: exit -1073740791')));
        const emptyExit = /ends with "gate-receipt: exit"/.test(why('w-empty.log', wrap(HEAD, 0, 'gate-receipt: exit ')));
        const redAfterPass = /ends with "gate-receipt: exit 1"/.test(why('w-redafter.log', wrap(HEAD, 0) + wrap(HEAD, 1)));
        const trailingRun = /goes on after its last verdict/.test(why('w-trail.log', `${wrap(HEAD, 0)}${HEAD}\nlint exit 0 12.3\n`));
        const trailingLock = /goes on after its last verdict/.test(why('w-trail2.log', `${wrap(HEAD, 0)}gate-lock: lock taken\n`));
        const pipedExit = /also printed "gate-lock: verdict FAIL \(exit 1\)"/.test(why('w-pipe.log',
            `${HEAD}\ngate-lock: verdict FAIL (exit 1)\n${ml.EXIT_PASS}\n`));
        const quoted = /no "gate-receipt:" line/.test(why('w-quoted.log', `${HEAD}\necho "gate-receipt: exit 0"\n`));
        check('A4d. a wrapper receipt refuses another head, another first sha, a head only in an earlier run, a red, crashed or empty exit, a later red run, a trailing unfinished run, a red verdict under exit 0 and a quoted exit line',
            otherHead && firstShaOther && headEarlierRun && redFinal && crashFinal && emptyExit && redAfterPass
            && trailingRun && trailingLock && pipedExit && quoted,
            `other head ${otherHead}, first sha ${firstShaOther}, earlier run ${headEarlierRun}, red ${redFinal}, crash ${crashFinal}, `
            + `empty ${emptyExit}, red after pass ${redAfterPass}, trailing run ${trailingRun}, trailing lock ${trailingLock}, `
            + `piped ${pipedExit}, quoted ${quoted}`);

        // full: the release bar. A wrapped gate:fast run (no gate-lock verdict)
        // merges a PR but is refused for a release; the full gate passes both ways.
        // gate-lock's real closing pair: its head line directly before the verdict.
        const FULL = { full: true };
        const pair = (h, eol = '\n') => `gate-lock: head ${h}${eol}gate-lock: verdict PASS (exit 0), the chain finished: ok${eol}`;
        const fastText = `${HEAD}\ngate-fast: 9 of 13 steps ran, PARTIAL\n${ml.EXIT_PASS}\n`;
        const fastMerges = ml.receiptProblem(f('x-fast.log', fastText), HEAD) === null;
        const fastNoRelease = /is not the full gate/.test(ml.receiptProblem(f('x-fast2.log', fastText), HEAD, FULL) || '');
        const plainFull = ml.receiptProblem(f('x-plain.log', `gate-lock: head ${HEAD}\nnpm test\n${pair(HEAD)}`), HEAD, FULL) === null;
        const crlfFull = ml.receiptProblem(f('x-crlf.log', `gate-lock: head ${HEAD}\r\n${pair(HEAD, '\r\n')}`), HEAD, FULL) === null;
        const wrappedFull = ml.receiptProblem(f('x-wrapped.log', `${HEAD}\n${pair(HEAD)}${ml.EXIT_PASS}\n`), HEAD, FULL) === null;
        const fullInEarlierRun = /is not the full gate/.test(ml.receiptProblem(f('x-earlier.log',
            `${OLD}\n${pair(OLD)}${ml.EXIT_PASS}\n${fastText}`), HEAD, FULL) || '');
        // The review's case: an earlier plain run whose head line printed no sha,
        // then a wrapped gate:fast run with no closing line between them.
        const lentPass = /is not the full gate/.test(ml.receiptProblem(f('x-lent.log',
            `gate-lock: head unknown (git rev-parse HEAD failed)\ngate-lock: verdict PASS (exit 0)\n${fastText}`), HEAD, FULL) || '');
        const bareVerdict = /is not the full gate/.test(ml.receiptProblem(f('x-bare.log', `${HEAD}\ngate-lock: verdict PASS (exit 0)\n`), HEAD, FULL) || '');
        check('A4e. full: a wrapped gate:fast run merges but cannot release; the full gate (plain, CRLF or wrapped) releases; a PASS from an earlier run, a lent PASS or a PASS without its head line does not',
            fastMerges && fastNoRelease && plainFull && crlfFull && wrappedFull && fullInEarlierRun && lentPass && bareVerdict,
            `fast merges ${fastMerges}, fast refused ${fastNoRelease}, plain ${plainFull}, crlf ${crlfFull}, wrapped ${wrappedFull}, `
            + `earlier run refused ${fullInEarlierRun}, lent refused ${lentPass}, bare verdict refused ${bareVerdict}`);
    }

    {
        // In process, because a Windows child cannot be sent a signal its
        // handler sees: child.kill() there is TerminateProcess.
        const qdir = LOCK.replace(/\.lock$/, '.queue');
        fs.mkdirSync(qdir, { recursive: true });
        const ticket = path.join(qdir, `20261002T000000000Z-${String(process.pid).padStart(10, '0')}.ticket`);
        fs.writeFileSync(ticket, `${process.pid}\nwaiting\n`);
        const exits = [];
        const said = [];
        // A lock that names this process, as a handover in the instant before
        // the signal would leave it.
        fs.writeFileSync(LOCK, `${process.pid}\nhanded over by the queue\n`);
        const holding = { stopped: null, held: true };
        ml.signalHandler({ lockPath: LOCK, state: holding, exit: (c) => exits.push(c), err: (l) => said.push(l) })('SIGINT');
        const keptByHolder = fs.existsSync(LOCK);
        const waiting = { stopped: null, held: false };
        ml.signalHandler({ lockPath: LOCK, state: waiting, exit: (c) => exits.push(c), err: (l) => said.push(l) })('SIGTERM');
        check('A5. the signal handler: a waiter leaves its ticket, releases a lock handed to it and exits 2; a holder only records the signal',
            exits.join(',') === '2' && !fs.existsSync(ticket) && waiting.stopped === 'SIGTERM' && holding.stopped === 'SIGINT'
            && keptByHolder && lockGone() && /INDETERMINATE: stopped by SIGTERM/.test(said[said.length - 1]),
            `exits [${exits}], ticket left ${fs.existsSync(ticket)}, holder kept the lock ${keptByHolder}, waiter released it ${lockGone()}`);
        fs.rmSync(qdir, { recursive: true, force: true });

        // main() passes no exit or err, so the real run uses the defaults: a
        // stderr line and process.exit(2). Called directly in a child, since
        // the default exit ends the process that runs it.
        const otherLock = path.join(root, 'defaults', 'other.lock');
        fs.mkdirSync(path.dirname(otherLock), { recursive: true });
        const probe = [
            `const ml = require(${JSON.stringify(SUBJECT)});`,
            `ml.signalHandler({ lockPath: ${JSON.stringify(otherLock)}, state: { stopped: null, held: false } })('SIGINT');`,
            "console.log('NOT-REACHED');",
        ].join('\n');
        const d = spawnSync(process.execPath, ['-e', probe], {
            encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, HOME, USERPROFILE: HOME },
        });
        check('A5b. with the defaults main() uses, a waiter\'s handler says INDETERMINATE on stderr and exits the process 2',
            d.status === 2 && /INDETERMINATE: stopped by SIGINT while waiting; lock NOT taken/.test(d.stderr || '')
            && !/NOT-REACHED/.test(d.stdout || ''),
            `exit ${d.status}, stderr ${JSON.stringify(String(d.stderr || '').slice(0, 200))}, stdout ${JSON.stringify(String(d.stdout || '').slice(0, 80))}`);
    }

    {
        // A timeout in the instant a holder hands the lock over: takeTurn said
        // "queued", and by the time this waiter leaves, the lock names it.
        fs.writeFileSync(LOCK, `${process.pid}\nhanded over by the queue\n`);
        const fake = { ...require(path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'full-gate-queue.js')),
            takeTurn: () => ({ acquired: false, position: 1, of: 1, holder: null }) };
        const lines = [];
        const got = await ml.acquire({ lockPath: LOCK, what: 'test', timeoutMs: 0, pollMs: 10, log: (l) => lines.push(l), isStopped: () => false, q: fake });
        check('A6. a waiter that times out as the lock is handed to it releases that lock, not leaves it naming itself',
            got === false && lockGone() && lines.some((l) => /handed over while leaving; released it/.test(l)),
            `acquired ${got}, lock present ${!lockGone()}`);
    }

    // -----------------------------------------------------------------------
    // B. Subprocess: one merger.
    // -----------------------------------------------------------------------
    {
        const r = runSync(writeState(), 'ok');
        const merges = calls('ok').filter((c) => c.what.startsWith('pr merge'));
        const argsOk = merges.length === 1 && merges[0].what === `pr merge 7 --repo ${REPO} --rebase --match-head-commit ${HEAD}`;
        check('B1. a proved, current head merges with --rebase --match-head-commit and exits 0', r.exit === 0 && argsOk
            && /matches the proved tree/.test(r.out), detail(r));
        check('B2. the lock is released after the merge (renamed aside, not left held)', lockGone() && asides('released').length >= 1,
            `lock present ${!lockGone()}, released records ${asides('released').length}`);
    }
    {
        const r = runSync(writeState({ pr: { headRefOid: sha('f'), baseRefName: 'main', state: 'OPEN' } }), 'headmm');
        const merged = calls('headmm').some((c) => c.what.startsWith('pr merge'));
        check('B3. a PR head that is not --head is refused before any merge', r.exit === 1 && !merged
            && /not the proved head/.test(r.err) && lockGone(), detail(r));
    }
    {
        const r = runSync(writeState({ behindBy: 2 }), 'moved');
        const merged = calls('moved').some((c) => c.what.startsWith('pr merge'));
        check('B4. a head behind its moved base is refused, naming the rebase', r.exit === 1 && !merged
            && /Rebase onto origin\/main and gate that tree again/.test(r.err) && lockGone(), detail(r));
    }
    {
        const r = runSync(writeState({ afterMerge: { sha: MERGED, tree: sha('9') } }), 'treemm');
        check('B5. a merged tree that differs from the proved tree exits 1 loudly', r.exit === 1
            && /MERGED TREE DIFFERS FROM THE PROVED TREE/.test(r.err) && lockGone(), detail(r));
    }
    {
        const r = runSync(writeState({ down: true }), 'down');
        check('B6. gh unreachable is INDETERMINATE (exit 2), not a refusal', r.exit === 2 && /INDETERMINATE/.test(r.err) && lockGone(), detail(r));
    }
    {
        const r = runSync(writeState({ mergeExit: 1 }), 'ghrefused');
        check('B7. GitHub refusing the merge, base unmoved, is a refusal (exit 1)', r.exit === 1 && /GitHub refused the merge/.test(r.err), detail(r));
    }
    {
        const r = runSync(writeState({ exitAfterLanding: 1 }), 'landed');
        check('B10. gh failing after GitHub accepted the merge is judged by the PR: MERGED with the proved tree exits 0',
            r.exit === 0 && /exited 1, but Acme\/Widget#7 is MERGED/.test(r.out) && /matches the proved tree/.test(r.out) && lockGone(), detail(r));
    }
    {
        const r = runSync(writeState({ otherWriter: { sha: sha('5'), tree: sha('4') } }), 'other');
        check('B11. another writer moving the base after this merge is reported, not read as this merge\'s tree',
            r.exit === 0 && new RegExp(`merged ${REPO}#7 as ${MERGED}`).test(r.out) && /has since moved to 5{40}/.test(r.out), detail(r));
    }
    {
        const r = runSync(writeState({ mergeExit: 1, baseMovesAnyway: { sha: sha('5'), tree: TREE } }), 'notours');
        check('B12. a refused merge is a refusal even when the base moves to the proved tree by another hand',
            r.exit === 1 && /GitHub refused the merge/.test(r.err) && /is OPEN/.test(r.err), detail(r));
    }
    {
        const r = runSync(writeState({ pr: { headRefOid: HEAD, baseRefName: 'main', state: 'MERGED' } }), 'closed');
        check('B8. a PR that is not OPEN is refused', r.exit === 1 && /not OPEN/.test(r.err), detail(r));
    }
    {
        const r = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD],
            { encoding: 'utf8', env: env(writeState(), 'noreceipt'), timeout: 60000, windowsHide: true });
        const touched = calls('noreceipt').length;
        check('B9. no --gate-receipt is refused before gh or the lock is touched', r.status === 1 && touched === 0
            && /no --gate-receipt/.test(r.stderr) && lockGone(), `exit ${r.status}, gh calls ${touched}`);
    }
    {
        // The product receipt as PowerShell's *> writes it: UTF-16LE, CRLF.
        const u16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text.replace(/\n/g, '\r\n'), 'utf16le')]);
        const pass = path.join(root, 'product-pass.log');
        const red = path.join(root, 'product-red.log');
        fs.writeFileSync(pass, u16(`${HEAD}\nlint exit 0 12.3\ntest exit 0 88.1\ngate-receipt: exit 0\n`));
        fs.writeFileSync(red, u16(`${HEAD}\nlint exit 0 12.3\ntest exit 1 88.1\ngate-receipt: exit 1\n`));
        const run = (file, who) => {
            const r = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--gate-receipt', file, '--review-receipt', REVIEW],
                { encoding: 'utf8', env: env(writeState(), who), timeout: 120000, windowsHide: true });
            return { exit: r.status, out: r.stdout || '', err: r.stderr || '' };
        };
        const ok = run(pass, 'product');
        const merged = calls('product').filter((c) => c.what.startsWith('pr merge')).length;
        check('B13. a product gate\'s wrapper receipt merges through the lock like a harness receipt',
            ok.exit === 0 && merged === 1 && /matches the proved tree/.test(ok.out) && lockGone(), detail(ok));
        const no = run(red, 'productred');
        const touched = calls('productred').length;
        check('B14. a product gate\'s red wrapper receipt is refused before gh or the lock is touched',
            no.exit === 1 && touched === 0 && /ends with "gate-receipt: exit 1"/.test(no.err) && lockGone(), detail(no));
    }

    {
        // F. The fast-lane receipt. Each receipt and file list is written by
        // hand here, not by fast-lane.js, so a change to its writer or its
        // classifier cannot move these fixtures with it.
        const green = {
            kind: 'autodev-fast-lane-receipt', version: 1, head: HEAD, tree: TREE,
            base: { ref: 'origin/main', sha: BASE0 },
            classifier: { eligible: true, changedLines: 12, maxLines: 100, files: 2, reasons: [] },
            steps: [
                { step: 'lint', script: 'lint', command: 'npm run lint', exit: 0, ms: 5 },
                { step: 'typecheck', script: 'typecheck', command: 'npm run typecheck', exit: 0, ms: 5 },
                { step: 'test', script: 'test', command: 'npm run test', exit: 0, ms: 5 },
                { step: 'build', script: 'build', command: 'npm run build', exit: 0, ms: 5 },
            ],
            exit: 0, finishedAt: '2026-10-07T00:00:00.000Z',
        };
        const smallFiles = [
            { filename: 'src/components/Footer.tsx', status: 'modified', additions: 8, deletions: 2, changes: 10, patch: '@@' },
            { filename: 'README.md', status: 'modified', additions: 2, deletions: 0, changes: 2, patch: '@@' },
        ];
        let n = 0;
        const receipt = (over) => {
            const file = path.join(root, `fast-${++n}.json`);
            fs.writeFileSync(file, JSON.stringify({ ...green, ...over }));
            return file;
        };
        const runFast = (file, who, state = {}, extra = []) => {
            const r = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--fast-lane-receipt', file, '--review-receipt', REVIEW, ...extra],
                { encoding: 'utf8', env: env(writeState({ files: smallFiles, ...state }), who), timeout: 120000, windowsHide: true });
            return { exit: r.status, out: r.stdout || '', err: r.stderr || '' };
        };
        const merges = (who) => calls(who).filter((c) => c.what.startsWith('pr merge')).length;

        const ok = runFast(receipt({}), 'fl-green');
        check('F1. a green fast-lane receipt on an eligible GitHub diff merges through the lock',
            ok.exit === 0 && merges('fl-green') === 1 && /fast lane: 12 changed lines in 2 file\(s\)/.test(ok.out)
            && /matches the proved tree/.test(ok.out) && lockGone(), detail(ok));

        const flCron = runFast(receipt({}), 'fl-cron', { diff: 'diff --git a/src/app/api/cron/n/route.ts b/src/app/api/cron/n/route.ts\n--- a/src/app/api/cron/n/route.ts\n+++ b/src/app/api/cron/n/route.ts\n@@ -0,0 +1 @@\n+export const a = 1\n' });
        check('F1b. a fast-lane merge is not exempt from the risk classes',
            flCron.exit === 1 && merges('fl-cron') === 0 && /risk class \(job .*needs --escalation-receipt/.test(flCron.err) && lockGone(), detail(flCron));

        const redSteps = green.steps.map((s) => (s.step === 'test' ? { ...s, exit: 1 } : s));
        const pre = [
            ['a red test step', receipt({ steps: redSteps }), /test exited 1/],
            ['a missing build step', receipt({ steps: green.steps.slice(0, 3) }), /has no build step/],
            ['an ineligible verdict', receipt({ classifier: { eligible: false, reasons: ['src/auth/x.ts matches the sensitive pattern auth'] } }), /classifier said ineligible \(src\/auth/],
            ['another head', receipt({ head: sha('f') }), /proves f{40}, not head/],
            ['a red run exit', receipt({ exit: 1 }), /the run exited 1/],
            ['a gate log in place of JSON', RECEIPT, /as JSON/],
        ];
        const preOut = pre.map(([label, file, re], i) => {
            const r = runFast(file, `fl-pre${i}`);
            return { label, ok: r.exit === 1 && calls(`fl-pre${i}`).length === 0 && re.test(r.err) && lockGone(), r };
        });
        check('F2. a fast-lane receipt with a red step, a missing step, an ineligible verdict, another head, a red exit or no JSON is refused before gh or the lock',
            preOut.every((x) => x.ok), preOut.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));

        const both = runFast(receipt({}), 'fl-both', {}, ['--gate-receipt', RECEIPT]);
        check('F3. --gate-receipt and --fast-lane-receipt together are refused before gh',
            both.exit === 1 && calls('fl-both').length === 0 && /not both/.test(both.err), detail(both));

        const tree = runFast(receipt({ tree: sha('9') }), 'fl-tree');
        check('F4. a receipt for another tree is refused under the lock, before any merge',
            tree.exit === 1 && merges('fl-tree') === 0 && /proves tree 9{40}, but/.test(tree.err) && lockGone(), detail(tree));

        // GitHub's diff decides, whatever the receipt's classifier said.
        const gh = [
            ['an auth path', [{ filename: 'app/api/auth/callback.ts', status: 'modified', additions: 3, deletions: 1, changes: 4, patch: '@@' }], /matches the sensitive pattern auth/],
            ['101 lines', [{ filename: 'src/a.ts', status: 'modified', additions: 100, deletions: 1, changes: 101, patch: '@@' }], /101 changed lines, over the 100-line limit/],
            ['a migration', [{ filename: 'supabase/migrations/0042_add.sql', status: 'added', additions: 4, deletions: 0, changes: 4, patch: '@@' }], /matches the sensitive pattern migration/],
            ['a binary file', [{ filename: 'public/logo.png', status: 'modified', additions: 0, deletions: 0, changes: 0 }], /has no line count/],
            ['a rename out of billing', [{ filename: 'src/lib/money.ts', previous_filename: 'src/billing/money.ts', status: 'renamed', additions: 0, deletions: 0, changes: 0 }], /billing\/money\.ts matches the sensitive pattern billing/],
            ['no file list', undefined, /the diff could not be read/],
        ];
        const ghOut = gh.map(([label, files, re], i) => {
            const r = runFast(receipt({}), `fl-gh${i}`, { files });
            return { label, ok: r.exit === 1 && merges(`fl-gh${i}`) === 0 && re.test(r.err) && lockGone(), r };
        });
        check('F5. an eligible receipt is refused when GitHub\'s own diff has an auth path, 101 lines, a migration, a binary, a rename out of billing or no file list',
            ghOut.every((x) => x.ok), ghOut.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));

        const strict = runFast(receipt({}), 'fl-cfg', { basePkg: JSON.stringify({ autodevFastLane: { maxLines: 5, sensitive: ['^readme'] } }) });
        check('F6. the base package.json config is read through GitHub: a 5-line limit and an extra pattern refuse a 12-line diff touching README.md',
            strict.exit === 1 && merges('fl-cfg') === 0 && /12 changed lines, over the 5-line limit/.test(strict.err)
            && /README\.md matches the sensitive pattern autodevFastLane\.sensitive \^readme/.test(strict.err), detail(strict));
        const broken = runFast(receipt({}), 'fl-cfgbad', { basePkg: '{ not json' });
        check('F7. an unreadable base package.json refuses the fast lane rather than reading as no config',
            broken.exit === 1 && merges('fl-cfgbad') === 0 && /config at main .* is unreadable/.test(broken.err), detail(broken));

        // The preview profile. The receipt, the base config and GitHub's file
        // list are literals, written apart from fast-lane.js.
        const previewReceipt = {
            ...green, profile: 'preview',
            classifier: { eligible: true, profile: 'preview', changedLines: 400, maxLines: 100, files: 2, reasons: [] },
            steps: [
                { step: 'typecheck', script: 'typecheck', command: 'npm run typecheck', exit: 0, ms: 5 },
                { step: 'build', script: 'build', command: 'npm run build', exit: 0, ms: 5 },
                { step: 'test', script: 'test:preview', command: 'npm run test:preview', exit: 0, ms: 5 },
            ],
        };
        const pReceipt = (over = {}) => receipt({ ...previewReceipt, ...over });
        const previewPkg = JSON.stringify({ autodevFastLane: { previewPaths: ['app/(preview)/offer/**'], previewTest: 'test:preview' } });
        const insideFiles = [
            { filename: 'app/(preview)/offer/page.tsx', status: 'added', additions: 300, deletions: 0, changes: 300, patch: '@@' },
            { filename: 'app/(preview)/offer/sections/Hero.tsx', status: 'added', additions: 100, deletions: 0, changes: 100, patch: '@@' },
        ];
        const pOk = runFast(pReceipt(), 'pv-green', { files: insideFiles, basePkg: previewPkg });
        check('F8. a green preview receipt merges when GitHub\'s 400-line diff is wholly inside previewPaths at the base',
            pOk.exit === 0 && merges('pv-green') === 1 && /preview profile: 400 changed lines in 2 file\(s\)/.test(pOk.out)
            && /matches the proved tree/.test(pOk.out) && lockGone(), detail(pOk));

        const extra = { filename: 'src/lib/format.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@' };
        const pExtra = runFast(pReceipt(), 'pv-extra', { files: [...insideFiles, extra], basePkg: previewPkg });
        check('F9 (e). a preview receipt is refused under the lock when GitHub\'s diff has an extra path outside previewPaths',
            pExtra.exit === 1 && merges('pv-extra') === 0
            && /not eligible for the preview profile: src\/lib\/format\.ts is outside autodevFastLane\.previewPaths/.test(pExtra.err) && lockGone(), detail(pExtra));

        const sens = { filename: 'app/(preview)/offer/checkout/page.tsx', status: 'added', additions: 3, deletions: 0, changes: 3, patch: '@@' };
        const pRefused = [
            ['no previewPaths at the base', { files: insideFiles }, pReceipt(), /the base has no autodevFastLane\.previewPaths/],
            ['previewPaths only in a base config that lacks it', { files: insideFiles, basePkg: JSON.stringify({ autodevFastLane: { maxLines: 100 } }) }, pReceipt(), /the base has no autodevFastLane\.previewPaths/],
            ['a sensitive path inside previewPaths', { files: [...insideFiles, sens], basePkg: previewPkg }, pReceipt(), /checkout\/page\.tsx matches the sensitive pattern checkout/],
            ['no previewTest step though the base sets one', { files: insideFiles, basePkg: previewPkg }, pReceipt({ steps: previewReceipt.steps.slice(0, 2) }), /previewTest "test:preview", and the receipt has no green test step/],
            ['a malformed previewPaths at the base', { files: insideFiles, basePkg: JSON.stringify({ autodevFastLane: { previewPaths: ['**'] } }) }, pReceipt(), /config at main .* is unreadable .*previewPaths/],
            ['a fast receipt on a diff only the preview rule accepts', { files: insideFiles, basePkg: previewPkg }, receipt({}), /not eligible for the fast lane: 400 changed lines, over the 100-line limit/],
        ];
        const pOut = pRefused.map(([label, state, file, re], i) => {
            const r = runFast(file, `pv-no${i}`, state);
            return { label, ok: r.exit === 1 && merges(`pv-no${i}`) === 0 && re.test(r.err) && lockGone(), r };
        });
        check('F10. a preview receipt is refused with no or a malformed previewPaths at the base, a sensitive path, or no previewTest step; a fast receipt still needs the fast rule',
            pOut.every((x) => x.ok), pOut.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));

        const pPre = [
            ['no build step', pReceipt({ steps: previewReceipt.steps.filter((s) => s.step !== 'build') }), /has no build step/],
            ['a classifier that chose fast', pReceipt({ classifier: { ...previewReceipt.classifier, profile: 'fast' } }), /is a preview receipt, but its classifier chose fast/],
            ['an unknown profile', pReceipt({ profile: 'turbo' }), /names profile "turbo"/],
        ];
        const pPreOut = pPre.map(([label, file, re], i) => {
            const r = runFast(file, `pv-pre${i}`, { files: insideFiles, basePkg: previewPkg });
            return { label, ok: r.exit === 1 && calls(`pv-pre${i}`).length === 0 && re.test(r.err) && lockGone(), r };
        });
        check('F11. a preview receipt with no build step, a classifier that chose another profile or an unknown profile is refused before gh or the lock',
            pPreOut.every((x) => x.ok), pPreOut.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));
    }

    // -----------------------------------------------------------------------
    // C. Two mergers on one repo: the second waits for the first.
    // -----------------------------------------------------------------------
    {
        const sa = writeState({ mergeDelayMs: 2500 });
        const sb = writeState();
        const start = (who, st) => {
            const c = spawn(process.execPath, mergeArgs(), { env: env(st, who), windowsHide: true });
            const o = { out: '', err: '', exit: null, child: c };
            c.stdout.on('data', (d) => { o.out += d; });
            c.stderr.on('data', (d) => { o.err += d; });
            o.done = new Promise((res) => c.on('close', (code) => { o.exit = code; res(); }));
            return o;
        };
        const a = start('A', sa);
        for (let i = 0; i < 200 && !/lock taken/.test(a.out); i++) await sleep(50);
        const b = start('B', sb);
        await Promise.all([a.done, b.done]);
        const aEnd = calls('A').filter((c) => c.what === 'merge-end').map((c) => c.t)[0];
        const bFirst = lockedCalls('B').map((c) => c.t)[0];
        const waited = new RegExp(`waiting for merge-acme__widget\\.lock: place 1 of 1\\. Held by pid ${a.child.pid}: merge-lock\\.js merge ${REPO}#7`).test(b.out);
        check('C1. a second merger waits, naming the holder, and starts only after the first merge ended',
            a.exit === 0 && b.exit === 0 && waited && aEnd !== undefined && bFirst !== undefined && bFirst >= aEnd,
            `A exit ${a.exit}, B exit ${b.exit}, B printed the holder ${waited}, B's first gh call ${bFirst - aEnd} ms after A's merge ended`);
        check('C2. both locks were released', lockGone(), `lock present ${!lockGone()}`);
    }

    {
        // One shared remote: A's merge moves main, so B's candidate, gated on
        // the old main, is now behind and must be refused.
        const HEAD2 = sha('3');
        const R2 = path.join(root, 'receipt2.log');
        fs.writeFileSync(R2, `${HEAD2}\ngate-lock: verdict PASS (exit 0)\n`);
        const shared = writeState({
            mergeDelayMs: 1500,
            prs: {
                7: { headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', afterMerge: { sha: MERGED, tree: TREE } },
                8: { headRefOid: HEAD2, baseRefName: 'main', state: 'OPEN', afterMerge: { sha: sha('2'), tree: sha('1') } },
            },
            contains: { [HEAD]: BASE0, [HEAD2]: BASE0 },
            trees: { [HEAD]: TREE, [HEAD2]: sha('1') },
        });
        const go = (who, args) => {
            const c = spawn(process.execPath, args, { env: env(shared, who), windowsHide: true });
            const o = { out: '', err: '', exit: null };
            c.stdout.on('data', (d) => { o.out += d; });
            c.stderr.on('data', (d) => { o.err += d; });
            o.done = new Promise((res) => c.on('close', (code) => { o.exit = code; res(); }));
            return o;
        };
        const a = go('S7', mergeArgs());
        for (let i = 0; i < 200 && !/lock taken/.test(a.out); i++) await sleep(50);
        const b = go('S8', [SUBJECT, 'merge', '--repo', REPO, '--pr', '8', '--head', HEAD2, '--gate-receipt', R2,
            '--review-receipt', reviewOf({ pr: 8, head: HEAD2 })]);
        await Promise.all([a.done, b.done]);
        const bMerged = calls('S8').some((c) => c.what.startsWith('pr merge'));
        check('C3. two PRs on one base: after the first merges, the second, gated on the old base, is refused as behind',
            a.exit === 0 && b.exit === 1 && !bMerged && new RegExp(`behind main at ${MERGED}`).test(b.err) && lockGone(),
            `A exit ${a.exit}, B exit ${b.exit}, B merged ${bMerged}; ${b.err.trim().slice(0, 120)}`);
    }

    // -----------------------------------------------------------------------
    // D. Liveness: a dead holder is reclaimed, a live holder is not.
    // -----------------------------------------------------------------------
    {
        const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
        fs.mkdirSync(path.dirname(LOCK), { recursive: true });
        fs.writeFileSync(LOCK, `${dead}\nmerge-lock.js merge ${REPO}#6 head x, started earlier\n`);
        const before = asides('stale').length;
        const r = runSync(writeState(), 'dead', ['--wait-timeout-ms', '20000']);
        check('D1. a dead holder\'s lock is moved aside to .stale-HHMM and the merge proceeds',
            r.exit === 0 && asides('stale').length === before + 1 && /is not running; moved its lock aside/.test(r.out), detail(r));
    }
    if (process.platform !== 'win32') {
        // POSIX has one pid table, so "live by ps only" cannot happen; a live
        // holder is any running process.
        const live = spawn('sleep', ['30']);
        fs.writeFileSync(LOCK, `${live.pid}\nmerge-lock.js merge ${REPO}#5 head y, started earlier\n`);
        const r = runSync(writeState(), 'live', ['--wait-timeout-ms', '1500']);
        const still = fs.existsSync(LOCK) && fs.readFileSync(LOCK, 'utf8').startsWith(`${live.pid}\n`);
        live.kill();
        check('D2. a live holder is not reclaimed: the waiter times out INDETERMINATE and the lock is untouched',
            r.exit === 2 && still && /Held by pid/.test(r.out), detail(r));
        try { fs.unlinkSync(LOCK); } catch { /* gone */ }
    } else {
        const ex = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true });
        const bashExe = !ex.error && ex.status === 0 ? path.resolve(ex.stdout.trim(), '..', '..', '..', 'usr', 'bin', 'bash.exe') : null;
        if (!bashExe || !fs.existsSync(bashExe)) {
            skipped++;
            console.log('SKIP  D2. live MSYS-only holder: no Git bash.exe on this host');
        } else {
            let shell = null;
            let msysPid = null;
            for (let tries = 0; tries < 3 && msysPid === null; tries++) {
                // A builtin on the open stdin pipe keeps bash alive even when
                // native PATH lacks Git's utilities, without a child to leak.
                shell = spawn(bashExe, ['-c', 'echo $$; read -r -t 60 _; :'], { windowsHide: true });
                let shellError = '';
                shell.stderr.on('data', (d) => { shellError += d; });
                const got = await new Promise((res) => {
                    let buf = '';
                    shell.stdout.on('data', (d) => { buf += d; const m = /^(\d+)\s/.exec(buf); if (m) res(Number(m[1])); });
                    setTimeout(() => res(null), 10000);
                });
                const t = spawnSync('tasklist', ['/FI', `PID eq ${got}`, '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true });
                if (got && shell.exitCode === null && !shellError && !new RegExp(`"${got}"`).test(t.stdout || '')) msysPid = got;
                else {
                    console.log(`      MSYS fixture was not ready: exit ${shell.exitCode}, ${shellError.trim() || 'pid unavailable or also native'}`);
                    spawnSync('taskkill', ['/F', '/T', '/PID', String(shell.pid)], { stdio: 'ignore', windowsHide: true });
                }
            }
            if (msysPid === null) {
                fail++; failures.push('D2 setup');
                console.log('FAIL  D2. could not get an MSYS pid that tasklist does not list (3 tries)');
            } else {
                fs.writeFileSync(LOCK, `${msysPid}\nmerge-lock.js merge ${REPO}#5 head y, started earlier\n`);
                const r = runSync(writeState(), 'msys', ['--wait-timeout-ms', '1500']);
                const still = fs.existsSync(LOCK) && fs.readFileSync(LOCK, 'utf8').startsWith(`${msysPid}\n`);
                spawnSync('taskkill', ['/F', '/T', '/PID', String(shell.pid)], { stdio: 'ignore', windowsHide: true });
                check('D2. a live holder seen only by ps (an MSYS pid tasklist cannot list) is not reclaimed',
                    r.exit === 2 && still && /Held by pid/.test(r.out) && !lockedCalls('msys').length,
                    `MSYS pid ${msysPid}, Windows pid ${shell.pid}; ${detail(r)}`);
                try { fs.unlinkSync(LOCK); } catch { /* gone */ }
            }
        }
    }

    // -----------------------------------------------------------------------
    // E. The other entry points: --help returns, status reads the lock, and a
    //    bad argument is refused before anything is touched.
    // -----------------------------------------------------------------------
    {
        const h = spawnSync(process.execPath, [SUBJECT, '--help'], { encoding: 'utf8', env: env(writeState(), 'help'), timeout: 30000, windowsHide: true });
        check('E1. --help prints usage and exits 0 without calling gh', h.status === 0 && /^usage: node merge-lock\.js merge/.test(h.stdout)
            && !calls('help').length, `exit ${h.status}`);
        fs.mkdirSync(path.dirname(LOCK), { recursive: true });
        fs.writeFileSync(LOCK, `${process.pid}\nmerge-lock.js merge ${REPO}#4 head z, started earlier\n`);
        const st = spawnSync(process.execPath, [SUBJECT, 'status', '--repo', REPO], { encoding: 'utf8', env: env(writeState(), 'status'), timeout: 30000, windowsHide: true });
        fs.unlinkSync(LOCK);
        const free = spawnSync(process.execPath, [SUBJECT, 'status', '--repo', 'acme/widget'], { encoding: 'utf8', env: env(writeState(), 'status'), timeout: 30000, windowsHide: true });
        check('E2. status names the holder, and says free when nobody holds it', st.status === 0
            && new RegExp(`pid ${process.pid}: merge-lock\\.js merge ${REPO}#4`).test(st.stdout) && free.status === 0 && /: free; 0 queued/.test(free.stdout),
            `held: ${st.stdout.trim().slice(-80)}; free: ${free.stdout.trim().slice(-40)}`);
        const bad = [
            ['merge', '--repo', 'not-a-repo', '--pr', '7', '--head', HEAD, '--gate-receipt', RECEIPT],
            ['merge', '--repo', REPO, '--pr', 'x', '--head', HEAD, '--gate-receipt', RECEIPT],
            ['merge', '--repo', REPO, '--pr', '7', '--head', 'abc123', '--gate-receipt', RECEIPT],
            ['merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--gate-receipt', RECEIPT, '--wait-timeout-ms', 'soon'],
            ['merge', '--repo'],
            ['frobnicate', '--repo', REPO],
        ].map((a) => spawnSync(process.execPath, [SUBJECT, ...a], { encoding: 'utf8', env: env(writeState(), 'bad'), timeout: 30000, windowsHide: true }));
        check('E3. a malformed repo, PR, head, timeout, a missing value and an unknown command are refused before gh',
            bad.every((r) => r.status === 1 && /REFUSED/.test(r.stderr)) && !calls('bad').length && lockGone(),
            bad.map((r) => r.status).join(','));
    }

    // -----------------------------------------------------------------------
    // G. The review receipt, the override and the escalation receipt.
    // -----------------------------------------------------------------------
    {
        const target = { repo: REPO, pr: 7, head: HEAD };
        const gate = ['--gate-receipt', RECEIPT];
        // A merge with no default review receipt: `extra` carries the review arguments.
        const runG = (who, extra, state = {}, envExtra = {}) => {
            const r = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, ...gate, ...extra],
                { encoding: 'utf8', env: env(writeState(state), who, envExtra), timeout: 120000, windowsHide: true });
            return { exit: r.status, out: r.stdout || '', err: r.stderr || '' };
        };
        const mergedCount = (who) => calls(who).filter((c) => c.what.startsWith('pr merge')).length;
        const refusedEarly = (who, r, re) => r.exit === 1 && calls(who).length === 0 && re.test(r.err) && lockGone();
        const eventsFile = path.join(HOME, '.claude', 'autodev', 'deploy-ledger-events.jsonl');
        const events = () => { try { return fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
        const lastOverride = () => events().filter((e) => e.kind === 'review-override').slice(-1)[0] || {};
        const escalationOf = (over = {}) => {
            const file = path.join(root, `escalation-${++reviewNo}.json`);
            fs.writeFileSync(file, JSON.stringify({ schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'code-reviewer', model: 'claude-opus-5-5', verdict: 'approve', ...over }));
            return file;
        };
        const AUTH_FILES = [
            { filename: 'src/components/Footer.tsx', status: 'modified', additions: 3, deletions: 1, changes: 4, patch: '@@' },
            { filename: 'src/lib/auth/session.ts', status: 'modified', additions: 5, deletions: 0, changes: 5, patch: '@@' },
        ];

        // G1. no review receipt at all.
        const none = runG('rv-none', []);
        check('G1. a merge with a gate receipt and no review receipt is refused before gh or the lock',
            refusedEarly('rv-none', none, /no --review-receipt given/), detail(none));

        // G2-G4. a receipt for another head, PR or repo.
        const headMm = runG('rv-head', ['--review-receipt', reviewOf({ head: sha('9') })]);
        check('G2. a review receipt for another head is refused before gh or the lock',
            refusedEarly('rv-head', headMm, /reviewed head "9{40}", not a{40}/), detail(headMm));
        const prMm = runG('rv-pr', ['--review-receipt', reviewOf({ pr: 8 })]);
        check('G3. a review receipt for another PR is refused before gh or the lock',
            refusedEarly('rv-pr', prMm, /is for PR 8, not 7/), detail(prMm));
        const repoMm = runG('rv-repo', ['--review-receipt', reviewOf({ repo: 'Acme/Other' })]);
        check('G4. a review receipt for another repo is refused before gh or the lock',
            refusedEarly('rv-repo', repoMm, /is for repo "Acme\/Other", not Acme\/Widget/), detail(repoMm));

        // G5. any verdict but approve.
        const verdicts = ['request_changes', 'escalate', 'APPROVE', undefined].map((v, i) => {
            const r = runG(`rv-verdict${i}`, ['--review-receipt', reviewOf({ verdict: v, reason: 'a P0 in the handler' })]);
            return { v, ok: refusedEarly(`rv-verdict${i}`, r, /verdict is .*, not "approve"/), r };
        });
        check('G5. a review receipt whose verdict is request_changes, escalate, wrongly cased or absent is refused before gh or the lock',
            verdicts.every((x) => x.ok), verdicts.filter((x) => !x.ok).map((x) => `${x.v}: ${detail(x.r)}`).join(' | '));

        // G5b-G5e. an escalate review receipt is settled only by an opus receipt for the same target.
        const escalated = (over = {}) => reviewOf({ verdict: 'escalate', reason: 'the diff is over the 1500-line cap', findings: [{ severity: 'P0', title: 'unread' }], ...over });
        const esc = runG('rv-esc-ok', ['--review-receipt', escalated(), '--escalation-receipt', escalationOf()]);
        check('G5b. cheap escalates and opus approves the same repo, PR and head: the merge is allowed through the lock',
            esc.exit === 0 && mergedCount('rv-esc-ok') === 1 && /matches the proved tree/.test(esc.out) && lockGone(), detail(esc));
        // G5c. an opus receipt for another head carries only when GitHub's two diffs have one patch-id.
        // The diffs are written here by hand, apart from the subject: the rebased one moves only the hunk line numbers.
        const OLD_HEAD = sha('9');
        const DIFF_NOW = 'diff --git a/src/lib/auth/session.ts b/src/lib/auth/session.ts\n--- a/src/lib/auth/session.ts\n+++ b/src/lib/auth/session.ts\n@@ -40,2 +40,3 @@ export function check() {\n   const a = 1;\n+  if (!token) return deny();\n   return a;\n';
        const DIFF_REBASED = DIFF_NOW.replace('@@ -40,2 +40,3 @@', '@@ -12,2 +12,3 @@');
        const DIFF_CHANGED = DIFF_NOW.replace('if (!token) return deny();', 'if (!token) return allow();');
        const carried = (who, oldDiff, state = {}) => runG(who, ['--review-receipt', escalated(), '--escalation-receipt', escalationOf({ head: OLD_HEAD })],
            { files: AUTH_FILES, diffs: { [HEAD]: DIFF_NOW, [OLD_HEAD]: oldDiff }, ...state });
        const escSame = carried('rv-esc-same', DIFF_REBASED);
        check('G5c. cheap escalates and the opus receipt is for an older head with the same patch-id on GitHub: carried, merged through the lock',
            escSame.exit === 0 && mergedCount('rv-esc-same') === 1 && /escalation receipt carried from 999999999999: patch-id [0-9a-f]{12} is the same at aaaaaaaaaaaa/.test(escSame.out)
            && calls('rv-esc-same').some((c) => c.what.includes(`compare/${BASE0}...${OLD_HEAD}`)) && lockGone(), detail(escSame));
        const escChanged = carried('rv-esc-changed', DIFF_CHANGED);
        check('G5c2. the opus receipt is for an older head whose change differs: refused under the lock, nothing merged',
            escChanged.exit === 1 && mergedCount('rv-esc-changed') === 0 && /approved 999999999999, not aaaaaaaaaaaa, and the change differs/.test(escChanged.err) && lockGone(), detail(escChanged));
        const escDown = carried('rv-esc-down', DIFF_REBASED, { diffDownFor: OLD_HEAD });
        check('G5c3. GitHub cannot give the older head\'s diff: refused, nothing merged',
            escDown.exit === 1 && mergedCount('rv-esc-down') === 0 && /could not be read/.test(escDown.err) && lockGone(), detail(escDown));
        const escEmpty = carried('rv-esc-empty', '');
        check('G5c4. the older head\'s diff on GitHub is empty: no patch-id, refused, nothing merged',
            escEmpty.exit === 1 && mergedCount('rv-esc-empty') === 0 && /has no patch-id/.test(escEmpty.err) && lockGone(), detail(escEmpty));
        // G5c6. a binary file in the change is never carried: GitHub's diff names its blob by a 7-hex index, about 28 bits, so a forged blob can match it.
        const BIN = (idx) => `diff --git a/public/logo.png b/public/logo.png\nindex 1111111..${idx} 100644\nBinary files a/public/logo.png and b/public/logo.png differ\n`;
        const binNow = DIFF_NOW + BIN('2222222');
        const binOld = DIFF_REBASED + BIN('2222222');
        check('G5c6 fixture. the two diffs have one patch-id, so without the binary check the carry would merge',
            !!cheapReview.patchIdentity(binNow) && cheapReview.patchIdentity(binNow) === cheapReview.patchIdentity(binOld));
        const escBin = runG('rv-esc-bin', ['--review-receipt', escalated(), '--escalation-receipt', escalationOf({ head: OLD_HEAD })],
            { files: AUTH_FILES, diffs: { [HEAD]: binNow, [OLD_HEAD]: binOld } });
        check('G5c6. the carried change has a binary file: refused under the lock, nothing merged',
            escBin.exit === 1 && mergedCount('rv-esc-bin') === 0 && /has a binary file, whose content no patch-id covers/.test(escBin.err) && lockGone(), detail(escBin));
        const escBadHead = runG('rv-esc-badhead', ['--review-receipt', escalated(), '--escalation-receipt', escalationOf({ head: 'abc123' })]);
        check('G5c5. an opus receipt whose head is not a full sha is refused before gh or the lock',
            refusedEarly('rv-esc-badhead', escBadHead, /verdict is "escalate".*reviewed head "abc123", not a{40}/), detail(escBadHead));
        const escOther = [
            ['another PR', { pr: 9 }, /is for PR 9, not 7/],
            ['another repo', { repo: 'Acme/Other' }, /is for repo "Acme\/Other"/],
            ['a sonnet model', { model: 'claude-sonnet-5-5' }, /does not contain "opus"/],
            ['request_changes from opus', { verdict: 'request_changes' }, /not "approve"/],
        ].map(([label, over, re], i) => {
            const r = runG(`rv-esc-other${i}`, ['--review-receipt', escalated(), '--escalation-receipt', escalationOf(over)]);
            return { label, ok: refusedEarly(`rv-esc-other${i}`, r, re), r };
        });
        check('G5d. cheap escalates and the opus receipt names another PR or repo, another model or no approval: refused before gh or the lock',
            escOther.every((x) => x.ok), escOther.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));
        const rcEsc = runG('rv-esc-rc', ['--review-receipt', reviewOf({ verdict: 'request_changes' }), '--escalation-receipt', escalationOf()]);
        check('G5e. an opus receipt does not settle request_changes: only escalate hands the decision to opus',
            refusedEarly('rv-esc-rc', rcEsc, /verdict is "request_changes", not "approve"/), detail(rcEsc));

        // G5f. the attacker's claims file is never a review or an escalation, even with an approve written in.
        const claimsOf = (over = {}) => reviewOf({ kind: 'attack-claims', advisory: true, status: 'claims', claims: [], verdict: undefined, findings: undefined, acceptance: undefined, ...over });
        const attackCases = [
            ['as the review', 'rv-attack-rev', () => ['--review-receipt', claimsOf()]],
            ['as the review, with verdict approve added', 'rv-attack-appr', () => ['--review-receipt', claimsOf({ verdict: 'approve', findings: [], acceptance: [] })]],
            ['as the review, kind alone', 'rv-attack-kind', () => ['--review-receipt', claimsOf({ advisory: undefined, verdict: 'approve', findings: [], acceptance: [] })]],
            ['as the review, advisory flag alone', 'rv-attack-adv', () => ['--review-receipt', claimsOf({ kind: undefined, verdict: 'approve', findings: [], acceptance: [] })]],
            ['as the escalation of an escalate review', 'rv-attack-esc', () => ['--review-receipt', reviewOf({ verdict: 'escalate' }), '--escalation-receipt', claimsOf({ reviewer: 'code-reviewer', model: 'claude-opus-5-5', verdict: 'approve' })]],
        ].map(([label, who, args]) => {
            const r = runG(who, args());
            return { label, ok: refusedEarly(who, r, /advisory claims file from cheap-review\.js attack/) && mergedCount(who) === 0, r };
        });
        check('G5f. an attack claims file is refused as a review receipt and as an escalation receipt, before gh or the lock, even with verdict approve written in',
            attackCases.every((x) => x.ok), attackCases.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));

        // G6. a bad schema, no JSON, an array, a missing file.
        const badFile = path.join(root, 'review-text.txt');
        fs.writeFileSync(badFile, 'approve');
        const arrFile = path.join(root, 'review-array.json');
        fs.writeFileSync(arrFile, '[1]');
        const schemas = [
            ['schema 2', reviewOf({ schema: 2 }), /schema is 2, not 1/],
            ['no schema', reviewOf({ schema: undefined }), /schema is undefined, not 1/],
            ['plain text', badFile, /is not JSON/],
            ['a JSON array', arrFile, /is not a JSON object/],
            ['a missing file', path.join(root, 'nope.json'), /cannot read --review-receipt/],
        ].map(([label, file, re], i) => {
            const r = runG(`rv-schema${i}`, ['--review-receipt', file]);
            return { label, ok: refusedEarly(`rv-schema${i}`, r, re), r };
        });
        check('G6. a review receipt with a bad schema, no JSON, a JSON array or no file is refused before gh or the lock',
            schemas.every((x) => x.ok), schemas.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));

        // G7. an approve that contradicts itself.
        const odd = [
            ['an unmet acceptance item', reviewOf({ acceptance: [{ criterion: 'c', met: false, evidence: 'e' }] }), /acceptance item is not met/],
            ['a P0 finding', reviewOf({ findings: [{ severity: 'P0', file: 'a.js', line: 1, why: 'w' }] }), /a finding is P0/],
        ].map(([label, file, re], i) => {
            const r = runG(`rv-odd${i}`, ['--review-receipt', file]);
            return { label, ok: refusedEarly(`rv-odd${i}`, r, re), r };
        });
        check('G7. an approve receipt that holds an unmet acceptance item or a P0 finding is refused before gh or the lock',
            odd.every((x) => x.ok), odd.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));

        // G8. an override shorter than 10 characters (after whitespace collapses).
        const shorts = ['', 'too short', '   x\n\ty   z   '].map((reason, i) => {
            const r = runG(`ov-short${i}`, ['--review-override', reason]);
            return { reason, ok: refusedEarly(`ov-short${i}`, r, /needs a reason of at least 10 characters/), r };
        });
        check('G8. a review override of under 10 characters, empty or padded with whitespace, is refused before gh or the lock',
            shorts.every((x) => x.ok), shorts.filter((x) => !x.ok).map((x) => `${JSON.stringify(x.reason)}: ${detail(x.r)}`).join(' | '));

        // G9. an override together with a receipt.
        const both = runG('ov-both', ['--review-receipt', REVIEW, '--review-override', 'the reviewer was down for an hour']);
        check('G9. a review override combined with a review receipt is refused before gh or the lock',
            refusedEarly('ov-both', both, /--review-receipt or --review-override, not both/), detail(both));

        // G10. an override merges, and is recorded in the lock meta and the ledger.
        const before = events().length;
        const reason = 'reviewer was down;\nread the diff by hand';
        const ov = runG('ov-ok', ['--review-override', reason]);
        const cleaned = 'reviewer was down; read the diff by hand';
        const asideTexts = asides('released').map((n) => { try { return fs.readFileSync(path.join(path.dirname(LOCK), n), 'utf8'); } catch { return ''; } });
        // A completed merge also appends a `merge` event (section H), so only the override events are counted here.
        const ev = events().slice(before).filter((e) => e.kind === 'review-override');
        check('G10. a review override merges, and its reason is in the lock meta line and one deploy ledger event',
            ov.exit === 0 && mergedCount('ov-ok') === 1 && lockGone()
            && asideTexts.some((t) => t.split('\n')[1] && t.split('\n')[1].includes(`REVIEW OVERRIDE "${cleaned}"`))
            && ev.length === 1 && ev[0].kind === 'review-override' && ev[0].reason === cleaned && ev[0].repo === REPO
            && ev[0].pr === 7 && ev[0].head === HEAD && ev[0].schema === 1 && /^\d{4}-\d\d-\d\dT/.test(ev[0].at),
            `${detail(ov)}; ledger events ${ev.length}`);

        // G11. a sensitive diff with no escalation receipt, under a receipt and under an override.
        const sensNone = runG('sens-none', ['--review-receipt', REVIEW], { files: AUTH_FILES });
        check('G11. a sensitive diff (an auth path) with a review receipt and no escalation receipt is refused under the lock, before any merge',
            sensNone.exit === 1 && mergedCount('sens-none') === 0 && /sensitive diff .*src\/lib\/auth\/session\.ts matches the sensitive pattern auth.*needs --escalation-receipt/.test(sensNone.err)
            && lockGone(), detail(sensNone));

        // G12. an escalation receipt that opus did not write.
        const badEsc = [
            ['a sonnet model', escalationOf({ model: 'claude-sonnet-5-5' }), /does not contain "opus"/],
            ['no model', escalationOf({ model: undefined }), /does not contain "opus"/],
            ['another reviewer', escalationOf({ reviewer: 'agy' }), /not "code-reviewer"/],
            ['request_changes', escalationOf({ verdict: 'request_changes' }), /not "approve"/],
            ['a head that is not a sha', escalationOf({ head: 'HEAD' }), /reviewed head/],
            ['another head, with another PR', escalationOf({ head: sha('9'), pr: 9 }), /is for PR 9, not 7/],
            ['another PR', escalationOf({ pr: 9 }), /is for PR 9, not 7/],
            ['schema 2', escalationOf({ schema: 2 }), /schema is 2, not 1/],
        ].map(([label, file, re], i) => {
            const r = runG(`esc-bad${i}`, ['--review-receipt', REVIEW, '--escalation-receipt', file], { files: AUTH_FILES });
            return { label, ok: refusedEarly(`esc-bad${i}`, r, re), r };
        });
        check('G12. an escalation receipt whose model is not opus, or with another reviewer, verdict, head, PR or schema, is refused before gh or the lock',
            badEsc.every((x) => x.ok), badEsc.filter((x) => !x.ok).map((x) => `${x.label}: ${detail(x.r)}`).join(' | '));

        // G13. an override does not waive the escalation receipt, and records nothing when refused.
        const evBefore = events().length;
        const sensOv = runG('sens-ov', ['--review-override', 'the reviewer was down for an hour'], { files: AUTH_FILES });
        check('G13. a review override does not waive the escalation receipt: a sensitive diff is refused and no ledger event is written',
            sensOv.exit === 1 && mergedCount('sens-ov') === 0 && /needs --escalation-receipt/.test(sensOv.err) && events().length === evBefore && lockGone(),
            `${detail(sensOv)}; new ledger events ${events().length - evBefore}`);

        // G14. what cannot be read counts as sensitive.
        const noList = runG('sens-nolist', ['--review-receipt', REVIEW], { files: undefined });
        const badCfg = runG('sens-badcfg', ['--review-receipt', REVIEW], { basePkg: '{ not json' });
        const cfgSens = runG('sens-cfg', ['--review-receipt', REVIEW], { basePkg: JSON.stringify({ autodevFastLane: { sensitive: ['^src/components/footer'] } }) });
        check('G14. a diff with no readable file list, a base config that is not JSON, or a path the base config marks sensitive needs the escalation receipt',
            [noList, badCfg, cfgSens].every((r) => r.exit === 1 && /needs --escalation-receipt/.test(r.err))
            && /no usable changed-file list/.test(noList.err) && /config at the base is unreadable/.test(badCfg.err)
            && /autodevFastLane\.sensitive \^src\/components\/footer/.test(cfgSens.err)
            && mergedCount('sens-nolist') + mergedCount('sens-badcfg') + mergedCount('sens-cfg') === 0,
            [noList, badCfg, cfgSens].map((r) => detail(r)).join(' | '));

        // G15. the happy path: review plus escalation merges a sensitive diff; review alone merges a plain one (B1).
        const happy = runG('happy', ['--review-receipt', REVIEW, '--escalation-receipt', escalationOf()], { files: AUTH_FILES });
        check('G15. a sensitive diff with an approving review receipt and an opus escalation receipt merges through the lock',
            happy.exit === 0 && mergedCount('happy') === 1 && /sensitive diff \(\d+ reason/.test(happy.out)
            && /matches the proved tree/.test(happy.out) && lockGone(), detail(happy));
        const happyOv = runG('happy-ov', ['--review-override', 'reviewer down; escalation done', '--escalation-receipt', escalationOf()], { files: AUTH_FILES });
        check('G16. a sensitive diff merges on an override plus an opus escalation receipt, and the ledger event says sensitive',
            happyOv.exit === 0 && mergedCount('happy-ov') === 1 && lastOverride().sensitive === true, detail(happyOv));

        // G16b-G16q. merge-lock derives the risk classes from GitHub's own diff and reads none from a receipt.
        const hunk = (file, line) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n+${line}\n`;
        const CRON_DIFF = hunk('src/app/api/cron/n/route.ts', 'export const a = 1');
        const asksDiff = (who) => calls(who).some((c) => c.what === `api repos/${REPO}/compare/${BASE0}...${HEAD} -H Accept: application/vnd.github.v3.diff`);
        const editedApprove = runG('risk-edited', ['--review-receipt', reviewOf({ risk_classes: [] })], { diff: CRON_DIFF });
        check('G16b. a hand-edited approve with an empty risk_classes on a cron diff is refused under the lock, before any merge',
            editedApprove.exit === 1 && mergedCount('risk-edited') === 0 && /risk class \(job \(src\/app\/api\/cron\/n\/route\.ts\)\).*needs --escalation-receipt/.test(editedApprove.err) && lockGone(), detail(editedApprove));
        const riskEvents = events().length;
        const riskOv = runG('risk-ov', ['--review-override', 'the reviewer was down for an hour'], { diff: CRON_DIFF });
        check('G16c. a review override does not clear a risk class, and no ledger event is written',
            riskOv.exit === 1 && mergedCount('risk-ov') === 0 && /needs --escalation-receipt/.test(riskOv.err) && events().length === riskEvents && lockGone(), detail(riskOv));
        const riskEsc = runG('risk-esc', ['--review-receipt', REVIEW, '--escalation-receipt', escalationOf()], { diff: CRON_DIFF });
        check('G16d. a cron diff with an opus escalation receipt merges', riskEsc.exit === 0 && mergedCount('risk-esc') === 1 && lockGone(), detail(riskEsc));
        const riskOvEsc = runG('risk-ov-esc', ['--review-override', 'reviewer down; escalation done', '--escalation-receipt', escalationOf()], { diff: CRON_DIFF });
        check('G16e. an override plus an opus escalation receipt merges a cron diff', riskOvEsc.exit === 0 && mergedCount('risk-ov-esc') === 1, detail(riskOvEsc));
        const lastEvent = lastOverride();
        check('G16e2. that override records the risk class in the deploy ledger', lastEvent.kind === 'review-override' && JSON.stringify(lastEvent.risk_classes) === '["job"]', JSON.stringify(lastEvent).slice(0, 300));
        const clean = runG('risk-clean', ['--review-receipt', REVIEW]);
        check('G16f. a diff in no risk class merges on the review receipt alone, and GitHub was asked for the diff',
            clean.exit === 0 && mergedCount('risk-clean') === 1 && asksDiff('risk-clean') && lockGone(), detail(clean));
        const claimed = runG('risk-claimed', ['--review-receipt', reviewOf({ risk_classes: [{ class: 'job', file: 'x.ts' }] })]);
        check('G16g. a receipt that claims a class on a clean diff is not believed either', claimed.exit === 0 && mergedCount('risk-claimed') === 1, detail(claimed));
        const bigDiff = hunk('src/lib/x.ts', 'const a = 1') + Array.from({ length: 1200 }, (_, i) => `+const v${i} = ${i}\n`).join('');
        const riskBig = runG('risk-big', ['--review-override', 'the diff is over the reviewer line cap'], { diff: bigDiff });
        check('G16h. a diff over 1000 lines is large-diff: an override does not clear it', riskBig.exit === 1 && mergedCount('risk-big') === 0 && /large-diff.*needs --escalation-receipt/.test(riskBig.err), detail(riskBig));
        const unreadable = [['risk-406', { diffRefused: true }], ['risk-json', { diff: '{"behind_by":0}' }], ['risk-empty', { diff: '' }]].map(([who, st]) => ({ who, r: runG(who, ['--review-receipt', REVIEW], st) }));
        check('G16i. a diff GitHub refuses, or an answer that is not a diff, counts as a risk class and needs the escalation receipt',
            unreadable.every(({ who, r }) => r.exit === 1 && mergedCount(who) === 0 && /diff-unreadable.*needs --escalation-receipt/.test(r.err)), unreadable.map(({ r }) => detail(r)).join(' | '));

        const riskDown = runG('risk-502', ['--review-receipt', REVIEW], { diffDown: true });
        check('G16j. a GitHub outage on the diff read is indeterminate, names the cause, and does not merge',
            riskDown.exit === 2 && mergedCount('risk-502') === 0 && /HTTP 502/.test(riskDown.err) && lockGone(), detail(riskDown));
        const riskHuge = runG('risk-huge', ['--review-receipt', REVIEW], { diffHuge: true });
        check('G16k. a diff larger than the read buffer counts as unreadable and needs the escalation receipt',
            riskHuge.exit === 1 && mergedCount('risk-huge') === 0 && /diff-unreadable.*needs --escalation-receipt/.test(riskHuge.err) && lockGone(), detail(riskHuge));
        const riskNone = runG('risk-none', ['--review-receipt', REVIEW], { diff: '', files: [] });
        check('G16l. a PR with no changed files merges as before', riskNone.exit === 0 && mergedCount('risk-none') === 1, detail(riskNone));

        const riskSlow = runG('risk-422', ['--review-receipt', REVIEW], { diffSlow: true });
        check('G16m. a diff GitHub is too slow to generate (HTTP 422) counts as unreadable, names the cause and needs the escalation receipt',
            riskSlow.exit === 1 && mergedCount('risk-422') === 0 && /diff-unreadable \(gh: The diff is taking too long.*needs --escalation-receipt/.test(riskSlow.err) && lockGone(), detail(riskSlow));
        const outageWith = runG('risk-ov-esc-502', ['--review-override', 'reviewer down; escalation done', '--escalation-receipt', escalationOf()], { diffDown: true });
        const outageEvent = lastOverride();
        check('G16n. an outage on the diff read does not stop a merge whose bar is met by override plus escalation, and the ledger records risk_classes null',
            outageWith.exit === 0 && mergedCount('risk-ov-esc-502') === 1 && outageEvent.kind === 'review-override' && outageEvent.risk_classes === null && lockGone(), detail(outageWith));
        const outageEvents = events().length;
        const outageWithout = runG('risk-ov-502', ['--review-override', 'the reviewer was down for an hour'], { diffDown: true });
        check('G16o. the same outage with an override and no escalation stays exit 2, no merge, no ledger event',
            outageWithout.exit === 2 && mergedCount('risk-ov-502') === 0 && /HTTP 502/.test(outageWithout.err) && events().length === outageEvents && lockGone(), detail(outageWithout));
        const spawned = (error) => {
            try {
                const got = ml.riskClassesOnGitHub(REPO, BASE0, HEAD, { files: [] }, process.env, () => ({ ok: false, status: null, stdout: '', stderr: '', error }));
                return `returned ${JSON.stringify(got)}`;
            } catch (e) { return `stop ${e.exit}: ${e.message}`; }
        };
        const spawnResults = ['ETIMEDOUT', 'ENOENT'].map((code) => [code, spawned(code)]);
        check('G16p. gh that could not run (ETIMEDOUT, ENOENT) is exit 2 naming the code, not a class', spawnResults.every(([code, got]) => got.startsWith('stop 2:') && got.includes(code)), JSON.stringify(spawnResults));
        const overflowRead = spawned('ENOBUFS');
        check('G16q. control: an overflowing read through the same entry point is a class', overflowRead === 'returned [{"class":"diff-unreadable","file":"ENOBUFS"}]', overflowRead);

        // G17. an unwritable ledger refuses the override rather than merging unrecorded.
        const blocked = path.join(root, 'ledger-is-a-dir');
        fs.mkdirSync(blocked, { recursive: true });
        const noLedger = runG('ov-noledger', ['--review-override', 'the reviewer was down for an hour'], {}, { AUTODEV_DEPLOY_EVENTS: blocked });
        check('G17. a review override that cannot be written to the deploy ledger does not merge',
            noLedger.exit === 1 && mergedCount('ov-noledger') === 0 && /an unrecorded override does not merge/.test(noLedger.err) && lockGone(), detail(noLedger));

        // G18. the exported checkers, in process.
        const f = (name, obj) => { const p = path.join(root, name); fs.writeFileSync(p, typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); return p; };
        const okRev = ml.reviewReceiptProblem(REVIEW, target) === null;
        const okRevStr = ml.reviewReceiptProblem(reviewOf({ pr: '7', head: HEAD.toUpperCase() }), target) === null;
        const okRevU16 = ml.reviewReceiptProblem(f('review-u16.json', Buffer.concat([Buffer.from([0xff, 0xfe]),
            Buffer.from(fs.readFileSync(REVIEW, 'utf8'), 'utf16le')])), target) === null;
        const okEsc = ml.escalationReceiptProblem(escalationOf(), target) === null
            && ml.escalationReceiptProblem(escalationOf({ model: 'Claude-OPUS-5' }), target) === null;
        const sens = (files, pkg) => ml.sensitiveReasons({ files }, pkg);
        const plain = sens([{ filename: 'docs/readme.md', additions: 1, deletions: 0, changes: 1, patch: '@@' }], null).length === 0;
        const money = sens([{ filename: 'src/billing/x.ts', additions: 1, deletions: 0, changes: 1, patch: '@@' }], null).length === 1;
        const mig = sens([{ filename: 'supabase/migrations/001_a.sql', additions: 1, deletions: 0, changes: 1, patch: '@@' }], null).length >= 1;
        const huge = ml.sensitiveReasons({ files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.md`, additions: 1, deletions: 0, changes: 1, patch: '@@' })) }, null).length === 1;
        const big = sens([{ filename: 'docs/readme.md', additions: 5000, deletions: 0, changes: 5000, patch: '@@' }], null).length === 0;
        const ovs = [ml.normalizeOverride('  twelve   chars  ').reason === 'twelve chars', !!ml.normalizeOverride(undefined).problem, !!ml.normalizeOverride('x'.repeat(301)).problem];
        check('G18. the exported checkers accept the exact receipts (digit-string PR, upper-case head, UTF-16LE, any-case opus), and the classifier ignores size and flags auth, billing, migrations and an unreadable list',
            okRev && okRevStr && okRevU16 && okEsc && plain && money && mig && huge && big && ovs.every(Boolean),
            `review ${okRev}/${okRevStr}/${okRevU16}, escalation ${okEsc}, classifier ${plain}/${money}/${mig}/${huge}/${big}, override ${ovs.join('/')}`);
    }

    // -----------------------------------------------------------------------
    // H. Every completed merge appends exactly one `merge` event through
    //    deploy-ledger.js. Each case gets its own events file, named by
    //    AUTODEV_DEPLOY_EVENTS, so the counts below belong to that case alone.
    // -----------------------------------------------------------------------
    {
        let evNo = 0;
        const readEv = (file) => { try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
        const mergeEv = (file) => readEv(file).filter((e) => e.kind === 'merge');
        const runH = (who, args, state = {}, file = path.join(root, `events-h${++evNo}.jsonl`)) => {
            const r = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, ...args],
                { encoding: 'utf8', env: env(writeState(state), who, { AUTODEV_DEPLOY_EVENTS: file }), timeout: 120000, windowsHide: true });
            return { exit: r.status, out: r.stdout || '', err: r.stderr || '', file };
        };
        const merged = (who) => calls(who).filter((c) => c.what.startsWith('pr merge')).length;
        const gate = ['--gate-receipt', RECEIPT];
        const escalation = (over = {}) => {
            const file = path.join(root, `h-escalation-${++evNo}.json`);
            fs.writeFileSync(file, JSON.stringify({ schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'code-reviewer', model: 'claude-opus-5-5', verdict: 'approve', ...over }));
            return file;
        };
        const show = (r) => `${detail(r)}; events ${JSON.stringify(readEv(r.file)).slice(0, 400)}`;
        // Every field the brief names, compared whole, so an extra or a missing key fails too.
        const shape = (e, want) => {
            const { schema, at, ...rest } = e || {};
            return schema === 1 && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(String(at))
                && JSON.stringify(rest) === JSON.stringify({
                    kind: 'merge', repo: REPO, pr: 7, head: HEAD, mergeCommit: MERGED, receipt: 'gate', reviewer: 'cheap-review',
                    reviewerModel: 'cheap-model', reviewerVendor: null, builderModel: null, override: false, ...want,
                });
        };

        const t1 = runH('h-t1', [...gate, '--review-receipt', REVIEW]);
        const t1ev = mergeEv(t1.file);
        check('H1 (T1). a gate-receipt merge with a cheap-review receipt writes exactly one merge event: receipt gate, reviewer cheap-review, override false',
            t1.exit === 0 && merged('h-t1') === 1 && readEv(t1.file).length === 1 && t1ev.length === 1 && shape(t1ev[0], {})
            && /merge event recorded/.test(t1.out) && !t1.err.trim(), show(t1));

        const fast = path.join(root, 'h-fast.json');
        fs.writeFileSync(fast, JSON.stringify({
            kind: 'autodev-fast-lane-receipt', version: 1, head: HEAD, tree: TREE, base: { ref: 'origin/main', sha: BASE0 },
            classifier: { eligible: true, changedLines: 4, maxLines: 100, files: 1, reasons: [] },
            steps: ['lint', 'typecheck', 'test', 'build'].map((s) => ({ step: s, script: s, command: `npm run ${s}`, exit: 0, ms: 5 })),
            exit: 0, finishedAt: '2026-10-07T00:00:00.000Z',
        }));
        const t2 = runH('h-t2', ['--fast-lane-receipt', fast, '--review-receipt', REVIEW]);
        const t2ev = mergeEv(t2.file);
        check('H2 (T2). a fast-lane merge writes one merge event with receipt fast-lane',
            t2.exit === 0 && merged('h-t2') === 1 && t2ev.length === 1 && shape(t2ev[0], { receipt: 'fast-lane' }), show(t2));

        const t3 = runH('h-t3', [...gate, '--review-receipt', REVIEW, '--escalation-receipt', escalation({ vendor: 'anthropic' })]);
        const t3ev = mergeEv(t3.file);
        check('H3 (T3). a merge with an escalation receipt writes reviewer code-reviewer, with the model and vendor that receipt carries',
            t3.exit === 0 && t3ev.length === 1 && shape(t3ev[0], { reviewer: 'code-reviewer', reviewerModel: 'claude-opus-5-5', reviewerVendor: 'anthropic' }), show(t3));

        const t4 = runH('h-t4', [...gate, '--review-override', 'the reviewer was down for an hour']);
        const t4all = readEv(t4.file);
        check('H4 (T4). an override merge writes the review-override event, then one merge event with override true and reviewer override',
            t4.exit === 0 && t4all.length === 2 && t4all[0].kind === 'review-override' && t4all[0].reason === 'the reviewer was down for an hour'
            && shape(t4all[1], { reviewer: 'override', reviewerModel: null, override: true }), show(t4));

        const refusedCases = [
            ['behind its base', { behindBy: 2 }, 1],
            ['GitHub refused the merge', { mergeExit: 1 }, 1],
            ['a merged tree that differs', { afterMerge: { sha: MERGED, tree: sha('9') } }, 1],
            ['gh unreachable', { down: true }, 2],
        ].map(([label, st, exit], i) => {
            const r = runH(`h-t5-${i}`, [...gate, '--review-receipt', REVIEW], st);
            return { label, ok: r.exit === exit && mergeEv(r.file).length === 0, r };
        });
        const early = runH('h-t5-early', [...gate, '--review-receipt', reviewOf({ verdict: 'request_changes' })]);
        check('H5 (T5). a refused or unfinished merge (behind, GitHub refused, tree differs, gh down, bad review receipt) writes no merge event',
            refusedCases.every((x) => x.ok) && early.exit === 1 && mergeEv(early.file).length === 0,
            refusedCases.filter((x) => !x.ok).map((x) => `${x.label}: ${show(x.r)}`).join(' | ') || detail(early));

        const blocked = path.join(root, 'h-events-is-a-dir');
        fs.mkdirSync(blocked, { recursive: true });
        const t6 = runH('h-t6', [...gate, '--review-receipt', REVIEW], {}, blocked);
        const notRecorded = t6.err.split(/\r?\n/).filter((l) => l.startsWith('merge-lock: merge event NOT recorded'));
        check('H6 (T6). an events file that cannot be written leaves the merge exit 0 and prints one "merge event NOT recorded" line naming the code',
            t6.exit === 0 && merged('h-t6') === 1 && /matches the proved tree/.test(t6.out) && notRecorded.length === 1
            && /\b[A-Z][A-Z0-9_]{2,}\b/.test(notRecorded[0].slice('merge-lock: merge event NOT recorded'.length)) && lockGone(), `${detail(t6)}; stderr ${JSON.stringify(t6.err.slice(0, 300))}`);

        const t7 = runH('h-t7', [...gate, '--review-receipt', reviewOf({ model: undefined })]);
        const t7b = runH('h-t7b', [...gate, '--review-receipt', reviewOf({ model: '', vendor: '  ' })]);
        check('H7 (T7). a review receipt with no model or vendor, or empty ones, gives reviewerModel null and reviewerVendor null',
            t7.exit === 0 && mergeEv(t7.file).length === 1 && shape(mergeEv(t7.file)[0], { reviewerModel: null })
            && t7b.exit === 0 && mergeEv(t7b.file).length === 1 && shape(mergeEv(t7b.file)[0], { reviewerModel: null }), `${show(t7)} | ${show(t7b)}`);

        const t8 = runH('h-t8', [...gate, '--review-receipt', reviewOf({ vendor: 'google' }), '--builder-model', 'claude-opus-5-5']);
        const t8ev = mergeEv(t8.file);
        check('H8. --builder-model is recorded as builderModel, and a vendor the review receipt carries is copied',
            t8.exit === 0 && t8ev.length === 1 && shape(t8ev[0], { reviewerVendor: 'google', builderModel: 'claude-opus-5-5' }), show(t8));

        // The base is read once more after the tree matches, only to report a later writer.
        // gh failing on that read leaves the run indeterminate, but the merge happened.
        const t9 = runH('h-t9', [...gate, '--review-receipt', REVIEW], { branchDownAfterMerge: true });
        check('H9. a gh failure on the base read after a matching tree still leaves exactly one merge event (the run itself stays exit 2)',
            t9.exit === 2 && merged('h-t9') === 1 && mergeEv(t9.file).length === 1 && shape(mergeEv(t9.file)[0], {}), show(t9));

        // The documented precedence: an escalation receipt names the code-reviewer even beside
        // an override, and `override` still records the override.
        const t10 = runH('h-t10', [...gate, '--review-override', 'the reviewer was down for an hour', '--escalation-receipt', escalation({ vendor: 'anthropic' })]);
        const t10all = readEv(t10.file);
        check('H10. an override plus an escalation receipt writes reviewer code-reviewer with that receipt\'s model and vendor, and override true',
            t10.exit === 0 && merged('h-t10') === 1 && t10all.length === 2 && t10all[0].kind === 'review-override'
            && shape(t10all[1], { reviewer: 'code-reviewer', reviewerModel: 'claude-opus-5-5', reviewerVendor: 'anthropic', override: true }), show(t10));

        const t11 = runH('h-t11', [...gate, '--review-receipt', REVIEW, '--builder-model', '']);
        const t11b = runH('h-t11b', [...gate, '--review-receipt', REVIEW, '--builder-model', '   ']);
        check('H11. a blank --builder-model (empty, or whitespace only) records builderModel null and does not refuse the merge',
            t11.exit === 0 && merged('h-t11') === 1 && mergeEv(t11.file).length === 1 && shape(mergeEv(t11.file)[0], {})
            && t11b.exit === 0 && merged('h-t11b') === 1 && mergeEv(t11b.file).length === 1 && shape(mergeEv(t11b.file)[0], {}),
            `${show(t11)} | ${show(t11b)}`);

        const t12 = runH('h-t12', [...gate, '--review-receipt', reviewOf({ model: '  cheap-model\t', vendor: ' google ' }), '--builder-model', '  claude-opus-5-5  ']);
        const t12ev = mergeEv(t12.file);
        check('H12. a padded receipt model and vendor and a padded --builder-model are stored trimmed',
            t12.exit === 0 && t12ev.length === 1 && shape(t12ev[0], { reviewerVendor: 'google', builderModel: 'claude-opus-5-5' }), show(t12));
    }

    // -----------------------------------------------------------------------
    // I. The gate run: a receipt from GitHub Actions counts only when the run
    // that uploaded it concluded success, was the full-gate dispatch in --repo,
    // and gated --head.
    // -----------------------------------------------------------------------
    {
        const RUN_ID = '987654321';
        const RUN_REF = `${REPO}#${RUN_ID}`;
        const runOf = (over = {}) => ({
            id: Number(RUN_ID), status: 'completed', conclusion: 'success', event: 'workflow_dispatch',
            head_sha: HEAD, path: '.github/workflows/full-gate-dispatch.yml@refs/heads/main',
            repository: { full_name: REPO }, artifacts: [], ...over,
        });
        const stateWith = (run) => writeState({ runs: { [RUN_ID]: run } });
        // The receipt the dispatch workflow writes: the head, then the run, then the gate.
        let receiptNo = 0;
        const actionsReceipt = (lines) => {
            const f = path.join(root, `actions-receipt-${++receiptNo}.log`);
            fs.writeFileSync(f, `${HEAD}\n${lines}> gate\ngate-receipt: exit 0\n`);
            return f;
        };
        const LINE_RECEIPT = actionsReceipt(`gate-run: ${RUN_REF}\n`);
        const PLAIN_RECEIPT = actionsReceipt('');
        const runArgs = (receipt, extra = []) => ['--gate-receipt', receipt, ...extra];
        const merged = (who) => calls(who).some((c) => c.what.startsWith('pr merge'));
        const readRun = (who) => calls(who).some((c) => c.what.toLowerCase() === `api repos/${REPO}/actions/runs/${RUN_ID}`.toLowerCase());
        const refused = (r, who, re) => r.exit === 1 && !merged(who) && re.test(r.err) && lockGone();

        // In process: the reference parser.
        check('I0. parseGateRun reads OWNER/NAME#ID and rejects anything else',
            JSON.stringify(ml.parseGateRun(RUN_REF)) === JSON.stringify({ repo: REPO, id: RUN_ID })
            && [null, '', 'Acme/Widget', 'Acme/Widget#', 'Acme/Widget#0', 'Acme/Widget#12x', 'Acme#12', 'a/b/c#1'].every((v) => ml.parseGateRun(v) === null));

        let r = runSync(stateWith(runOf()), 'i1', runArgs(PLAIN_RECEIPT, ['--gate-run', RUN_REF]));
        check('I1. --gate-run naming a successful dispatch run on --head merges, after reading the run',
            r.exit === 0 && merged('i1') && readRun('i1'), detail(r));

        r = runSync(stateWith(runOf()), 'i1b', runArgs(LINE_RECEIPT));
        check('I1b. a "gate-run:" line in the receipt alone makes merge-lock read the run, and a success run merges',
            r.exit === 0 && merged('i1b') && readRun('i1b'), detail(r));

        r = runSync(stateWith(runOf({ head_sha: sha('7'), artifacts: [{ name: `gate-receipt-${HEAD}`, expired: false }] })), 'i2',
            runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I2. a dispatch run on another ref tip is bound to --head by its gate-receipt-<head> artifact and merges',
            r.exit === 0 && merged('i2'), detail(r));

        // The real defect: the receipt says exit 0, the run failed.
        r = runSync(stateWith(runOf({ conclusion: 'failure' })), 'i3', runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I3. a receipt that says exit 0 is refused when its run concluded failure',
            refused(r, 'i3', /concluded "failure", not success/), detail(r));

        r = runSync(stateWith(runOf({ head_sha: sha('7'), artifacts: [{ name: `gate-receipt-${sha('7')}`, expired: false }] })), 'i4',
            runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        const r4b = runSync(stateWith(runOf({ head_sha: sha('7'), artifacts: [{ name: `gate-receipt-${HEAD}`, expired: true }] })), 'i4b',
            runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I4. a run on another sha with no unexpired gate-receipt-<head> artifact is refused (another head, or expired)',
            refused(r, 'i4', /did not gate --head/) && refused(r4b, 'i4b', /did not gate --head/), `${detail(r)} | ${detail(r4b)}`);

        r = runSync(writeState({ runDown: true, runs: { [RUN_ID]: runOf() } }), 'i5', runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        const r5b = runSync(writeState({ runs: {} }), 'i5b', runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I5. a gh error or a missing run is INDETERMINATE (exit 2) and merges nothing',
            r.exit === 2 && /INDETERMINATE/.test(r.err) && !merged('i5') && lockGone()
            && r5b.exit === 2 && !merged('i5b') && lockGone(), `${detail(r)} | ${detail(r5b)}`);

        r = runSync(stateWith(runOf({ path: '.github/workflows/ci.yml@refs/heads/main' })), 'i6', runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I6. a run of another workflow is refused', refused(r, 'i6', /not \.github\/workflows\/full-gate-dispatch\.yml/), detail(r));

        r = runSync(stateWith(runOf({ event: 'push' })), 'i7', runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I7. a run not triggered by workflow_dispatch is refused', refused(r, 'i7', /not workflow_dispatch/), detail(r));

        r = runSync(stateWith(runOf()), 'i8', runArgs(PLAIN_RECEIPT, ['--gate-run', `Other/Fork#${RUN_ID}`]));
        const r8b = runSync(stateWith(runOf({ repository: { full_name: 'Other/Fork' } })), 'i8b', runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I8. a run in another repository is refused, by its name or by what the API says',
            refused(r, 'i8', /is not in --repo/) && !readRun('i8') && refused(r8b, 'i8b', /belongs to "Other\/Fork"/), `${detail(r)} | ${detail(r8b)}`);

        r = runSync(stateWith(runOf()), 'i9', runArgs(LINE_RECEIPT, ['--gate-run', `${REPO}#111`]));
        const r9b = runSync(stateWith(runOf()), 'i9b', runArgs(actionsReceipt(`gate-run: ${RUN_REF}\ngate-run: ${REPO}#111\n`)));
        const r9c = runSync(stateWith(runOf()), 'i9c', runArgs(actionsReceipt('gate-run: nonsense\n')));
        check('I9. a flag that disagrees with the line, two different lines, or a malformed line is refused',
            refused(r, 'i9', /disagrees with the receipt/) && refused(r9b, 'i9b', /2 different gate runs/)
            && refused(r9c, 'i9c', /malformed line/), `${detail(r)} | ${detail(r9b)} | ${detail(r9c)}`);

        r = runSync(stateWith(runOf({ status: 'in_progress', conclusion: null })), 'i10', runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I10. a run that has not completed is refused', refused(r, 'i10', /is in_progress, not completed/), detail(r));

        const spawnI11 = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--gate-run', RUN_REF,
            '--fast-lane-receipt', path.join(root, 'none.json'), '--review-receipt', REVIEW], { encoding: 'utf8', env: env(stateWith(runOf()), 'i11'), windowsHide: true });
        r = { exit: spawnI11.status, out: spawnI11.stdout || '', err: spawnI11.stderr || '' };
        check('I11. --gate-run without --gate-receipt (beside --fast-lane-receipt) is refused',
            r.exit === 1 && !merged('i11') && /--gate-run goes with --gate-receipt only/.test(r.err), detail(r));

        r = runSync(writeState(), 'i12');
        check('I12. a local receipt with no gate run merges as before and reads no run',
            r.exit === 0 && merged('i12') && !calls('i12').some((c) => c.what.includes('/actions/runs/')), detail(r));

        // A gate-run line in an earlier run of the log does not reach the last one.
        const earlier = path.join(root, 'actions-receipt-earlier.log');
        fs.writeFileSync(earlier, `${HEAD}\ngate-run: ${REPO}#111\n> gate\ngate-receipt: exit 1\n${HEAD}\n> gate\ngate-receipt: exit 0\n`);
        r = runSync(writeState(), 'i13', runArgs(earlier));
        check('I13. a gate-run line from an earlier run in the log is not read for the last run',
            r.exit === 0 && merged('i13') && !calls('i13').some((c) => c.what.includes('/actions/runs/')), detail(r));

        // The forgery: a downloaded Actions receipt with its gate-run line
        // deleted reads exactly like a local one. Hand-written here, not built
        // from actionsReceipt(), so the plant does not move with the helper.
        const FORGED = path.join(root, 'forged-receipt.log');
        fs.writeFileSync(FORGED, `${HEAD}\n> gate\ngate-lock: lock taken\ngate-lock: verdict PASS (exit 0), the chain finished: the chain exited 0\n`);
        const failedDispatch = { id: 555000111, event: 'workflow_dispatch', head_sha: HEAD, status: 'completed', conclusion: 'failure',
            path: '.github/workflows/full-gate-dispatch.yml@refs/heads/main' };
        r = runSync(writeState({ dispatchRuns: [failedDispatch] }), 'i14', runArgs(FORGED));
        check('I14. a receipt naming no run is refused when GitHub holds a dispatch gate run on --head',
            refused(r, 'i14', /dispatch gate run for --head .*555000111.*pass --gate-run/), detail(r));

        r = runSync(writeState({ headArtifacts: [{ name: `gate-receipt-${HEAD}`, workflow_run: { id: 555000222 } }] }), 'i15', runArgs(FORGED));
        check('I15. a receipt naming no run is refused when a gate-receipt-<head> artifact exists (a dispatch on another ref tip)',
            refused(r, 'i15', /555000222/), detail(r));

        r = runSync(writeState({ dispatchRuns: [{ ...failedDispatch, path: '.github/workflows/ci.yml@refs/heads/main' }] }), 'i16', runArgs(FORGED));
        check('I16. a dispatch run of another workflow on --head does not make a local receipt Actions-shaped',
            r.exit === 0 && merged('i16'), detail(r));

        r = runSync(writeState({ probeDown: true }), 'i17', runArgs(FORGED));
        check('I17. when the dispatch probe cannot reach GitHub the merge is INDETERMINATE (exit 2)',
            r.exit === 2 && /INDETERMINATE/.test(r.err) && !merged('i17') && lockGone(), detail(r));

        // Head case: --head in capitals reads the same run and artifact names.
        const upper = runSync(writeState({ dispatchRuns: [failedDispatch] }), 'i18', ['--gate-receipt', FORGED, '--head', HEAD.toUpperCase()]);
        check('I18. an uppercase --head is lowercased before the probe',
            upper.exit === 1 && !merged('i18') && /555000111/.test(upper.err), detail(upper));

        r = runSync(stateWith(runOf({ head_sha: sha('7'), artifacts: [{ name: `gate-receipt-${HEAD}` }] })), 'i19',
            runArgs(LINE_RECEIPT, ['--gate-run', RUN_REF]));
        check('I19. an artifact with no "expired" field is not taken as live',
            refused(r, 'i19', /did not gate --head/), detail(r));
    }

    // -----------------------------------------------------------------------
    // J. --gate-head: a receipt for another commit with the same tree.
    // -----------------------------------------------------------------------
    {
        const A = sha('6');
        const same = { [HEAD]: TREE, [A]: TREE };
        const rec = (name, text) => { const p = path.join(root, name); fs.writeFileSync(p, text); return p; };
        const FOR_A = rec('j-a.log', `${A}\nnpm test\ngate-receipt: exit 0\n`);
        const EVENTS = path.join(root, 'j-events.jsonl');
        const go = (who, state, file = FOR_A, extra = [], head = A) => runSync(writeState(state), who,
            ['--gate-receipt', file, ...(head ? ['--gate-head', head] : []), ...extra], { AUTODEV_DEPLOY_EVENTS: EVENTS });
        const merged = (who) => calls(who).some((c) => c.what.startsWith('pr merge'));
        const no = (r, who, re, exit = 1) => r.exit === exit && !merged(who) && re.test(r.err) && lockGone();

        let r = go('j1', { trees: same });
        const ev = fs.existsSync(EVENTS) ? fs.readFileSync(EVENTS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
        check('J1. a full receipt for A merges --head when GitHub reports one tree for both, and the event names A',
            r.exit === 0 && merged('j1') && /carried from 666666666666/.test(r.out) && ev.length === 1 && ev[0].gateHead === A && ev[0].head === HEAD, detail(r));
        r = go('j2', { trees: { [HEAD]: TREE, [A]: sha('9') } });
        check('J2. PLANT a different tree: refused, naming both trees', no(r, 'j2', /has tree 9{40} on GitHub, but a{40} has tree d{40}/), detail(r));
        r = go('j3', { trees: same }, FOR_A, [], null);
        check('J3. PLANT the same receipt without --gate-head: refused as today', no(r, 'j3', /does not name head/), detail(r));
        r = go('j4', { trees: { [HEAD]: TREE } });
        check('J4. PLANT a commit GitHub gives no tree for: INDETERMINATE, nothing merged', no(r, 'j4', /no tree in the answer/, 2), detail(r));
        r = go('j5', { trees: same }, rec('j-red.log', `${A}\nnpm test\ngate-receipt: exit 1\n`));
        check('J5. PLANT a red receipt for A: refused', no(r, 'j5', /ends with "gate-receipt: exit 1"/), detail(r));
        r = go('j6', { trees: same }, rec('j-other.log', `${HEAD}\nnpm test\ngate-receipt: exit 0\n`));
        check('J6. PLANT a receipt that does not name A: refused', no(r, 'j6', /does not name head 6{40}/), detail(r));
        r = go('j7', { trees: same }, rec('j-fast.log', `${A}\n> gate:fast\ngate-receipt: exit 0\n`));
        check('J7. PLANT a gate:fast receipt for A: refused, it is not a full gate', no(r, 'j7', /is a gate:fast run/), detail(r));
        r = go('j8', { trees: same }, rec('j-full.log', `gate-lock: head ${A}\nPASS gate:fast suite\ngate-lock: head ${A}\ngate-lock: verdict PASS (exit 0)\n`));
        check('J8. a full gate-lock receipt whose own output names gate:fast merges', r.exit === 0 && merged('j8'), detail(r));
        const run = (h) => ({ id: 555000222, head_sha: h, event: 'workflow_dispatch', path: ml.GATE_RUN_WORKFLOW, status: 'completed', conclusion: 'failure' });
        r = go('j9', { trees: same, dispatchRuns: [run(A)] });
        check('J9. PLANT a dispatch gate run on A: refused until --gate-run names it', no(r, 'j9', /dispatch gate run for --gate-head 6{40}/), detail(r));
        r = go('j10', { trees: same, dispatchRuns: [run(HEAD)] });
        check('J10. PLANT a red dispatch gate run on --head: refused, A cannot hide it', no(r, 'j10', /dispatch gate run for --head a{40}/), detail(r));
        r = go('j11', { trees: same }, FOR_A, ['--review-receipt', reviewOf({ head: A })]);
        check('J11. PLANT a review of A: refused, a review stays bound to its own head', no(r, 'j11', /reviewed head "6{40}", not a{40}/), detail(r));
        r = go('j12', { trees: same, behindBy: 1 });
        check('J12. PLANT a head behind its base: refused, the base check still runs on --head', no(r, 'j12', /behind main/), detail(r));
        const bad = [
            [['--gate-head', 'abc'], /must be the full 40/],
            [['--gate-head', HEAD], /is --head itself/],
            [['--gate-head'], /--gate-head needs a value/],
            [['--gate-head', '--wait-timeout-ms', '1000'], /--gate-head needs a value/],
        ].map(([x, re], i) => {
            const q = go(`j13${i}`, { trees: same }, FOR_A, x, null);
            return q.exit === 1 && re.test(q.err) && calls(`j13${i}`).length === 0 && lockGone();
        });
        const alone = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--fast-lane-receipt', FOR_A,
            '--gate-head', A, '--review-receipt', REVIEW], { encoding: 'utf8', env: env(writeState(), 'j13x'), timeout: 60000, windowsHide: true });
        check('J13. a short sha, --head itself, a missing --gate-head value, or --gate-head beside a fast-lane receipt is refused before gh',
            bad.every(Boolean) && alone.status === 1 && /goes with --gate-receipt only/.test(alone.stderr) && calls('j13x').length === 0 && lockGone(),
            `${bad}, ${alone.status}, j13x calls ${calls('j13x').length}`);

        // Finding 1: each partial-gate marker in PARTIAL_GATE_RE has its own isolated plant.
        const fastJson = `${A}\n${JSON.stringify({ total: 13, ran: 9, deferred: 4, steps: [{ name: 'check:agents-md', status: 'PASS', code: 0, ms: 200 }], deferredSteps: ['test', 'check:suites'], touched: { base: BASE0, files: 1, suites: [] } }, null, 2)}\n  run record: 20261226T200000-1.json\ngate-receipt: exit 0\n`;
        const fastDeferred = `${A}\n  9 of 13 gate steps ran. 4 DEFERRED.\ngate-receipt: exit 0\n`;
        const fastNotGate = `${A}\n  The 9 fast steps are clean. THIS IS NOT THE GATE.\ngate-receipt: exit 0\n`;
        const fastHyphen = `${A}\nnode tooling/gate-fast.js\ngate-receipt: exit 0\n`;
        r = go('j14a', { trees: same }, rec('j-fast-json.log', fastJson));
        const r14b = go('j14b', { trees: same }, rec('j-fast-deferred.log', fastDeferred));
        const r14c = go('j14c', { trees: same }, rec('j-fast-notgate.log', fastNotGate));
        const r14d = go('j14d', { trees: same }, rec('j-fast-hyphen.log', fastHyphen));
        check('J14. PLANT each partial-gate marker on its own (deferredSteps JSON, N of M DEFERRED, THIS IS NOT THE GATE, gate-fast): each refuses',
            no(r, 'j14a', /is a gate:fast run/) && no(r14b, 'j14b', /is a gate:fast run/)
            && no(r14c, 'j14c', /is a gate:fast run/) && no(r14d, 'j14d', /is a gate:fast run/),
            `${detail(r)} | ${detail(r14b)} | ${detail(r14c)} | ${detail(r14d)}`);

        // Finding 2: a gate-lock receipt for another commit X whose log output happens to mention A.
        const X = sha('7');
        const wrongGateLock = rec('j-wrong-gl.log', `gate-lock: head ${X}\nbase commit was ${A}\ngate-lock: head ${X}\ngate-lock: verdict PASS (exit 0), the chain finished: the chain exited 0\n`);
        r = go('j15', { trees: same }, wrongGateLock);
        check('J15. PLANT a gate-lock receipt for commit X mentioning A in log output: refused, gate-lock did not prove A',
            no(r, 'j15', /has no "gate-lock: head 6{40}" line directly before/), detail(r));

        // Finding 3: a 40-hex branch or tag named A resolving to HEAD must be refused by commitTree (and likewise without --gate-head).
        r = go('j16a', { trees: same, commitShas: { [A]: HEAD } });
        const r16b = runSync(writeState({ trees: { [HEAD]: TREE }, commitShas: { [HEAD]: sha('9') } }), 'j16b');
        check('J16. PLANT a commit lookup whose returned sha differs from the requested sha: refused with and without --gate-head',
            no(r, 'j16a', /GitHub answered with commit a{40}, not 6{40}/)
            && no(r16b, 'j16b', /GitHub answered with commit 9{40}, not a{40}/), `${detail(r)} | ${detail(r16b)}`);

        // Finding 4: dispatchGateFor must exit 2 (INDETERMINATE) when GitHub returns {} missing workflow_runs or artifacts, with and without --gate-head.
        r = go('j17a', { trees: same, probeEmpty: 'runs' });
        const r17b = go('j17b', { trees: same, probeEmpty: 'artifacts' });
        const r17c = runSync(writeState({ probeEmpty: 'runs' }), 'j17c');
        const r17d = runSync(writeState({ probeEmpty: 'artifacts' }), 'j17d');
        check('J17. PLANT an empty {} response from the dispatch probe: INDETERMINATE (exit 2), nothing merged, with and without --gate-head',
            no(r, 'j17a', /no workflow_runs list in the answer/, 2)
            && no(r17b, 'j17b', /no artifacts list in the answer/, 2)
            && no(r17c, 'j17c', /no workflow_runs list in the answer/, 2)
            && no(r17d, 'j17d', /no artifacts list in the answer/, 2),
            `${detail(r)} | ${detail(r17b)} | ${detail(r17c)} | ${detail(r17d)}`);

        // Finding 5: only the last run is checked for partial-gate markers, and direct sameTreeReceiptProblem calls validate and lowercase hex letters.
        const AF = sha('f');
        const FOR_AF = rec('j-af.log', `${AF}\nnpm test\ngate-receipt: exit 0\n`);
        const FAST_AF = rec('j-af-fast.log', `${AF}\n> gate:fast\ngate-receipt: exit 0\n`);
        const multiRun = rec('j-multi.log', `${A}\n> gate:fast\ngate-receipt: exit 0\n${A}\nlint exit 0 12.3\ntest exit 0 88.1\ngate-receipt: exit 0\n`);
        r = go('j18', { trees: same }, multiRun);
        const redDirect = ml.sameTreeReceiptProblem(rec('j-dir-red.log', `${A}\nnpm test\ngate-receipt: exit 1\n`), A);
        const emptyDirect = ml.sameTreeReceiptProblem(rec('j-dir-empty.log', ''), A);
        const wrongDirect = ml.sameTreeReceiptProblem(rec('j-dir-wrong.log', `${HEAD}\nnpm test\ngate-receipt: exit 0\n`), A);
        const upperDirect = ml.sameTreeReceiptProblem(FOR_AF, AF.toUpperCase());
        const upperFastDirect = ml.sameTreeReceiptProblem(FAST_AF, AF.toUpperCase());
        check('J18. a retry full product gate after an earlier gate:fast run merges, and direct sameTreeReceiptProblem validates red, empty, wrong-head and uppercase hex-letter shas',
            r.exit === 0 && merged('j18')
            && /ends with "gate-receipt: exit 1"/.test(redDirect || '')
            && /does not name head/.test(emptyDirect || '')
            && /does not name head/.test(wrongDirect || '')
            && upperDirect === null
            && /is a gate:fast run.*only for f{40} itself, not through --gate-head/.test(upperFastDirect || ''),
            `${detail(r)}; direct red=${Boolean(redDirect)}, empty=${Boolean(emptyDirect)}, wrong=${Boolean(wrongDirect)}, upper=${upperDirect}, upperFast=${Boolean(upperFastDirect)}`);

        // Finding 7: dispatch refusal on A names --gate-head, dispatch refusal on --head tells the caller to drop --gate-head, and a missing --gate-head exits 1.
        const r19a = go('j19a', { trees: same, dispatchRuns: [run(A)] });
        const r19b = go('j19b', { trees: same, dispatchRuns: [run(HEAD)] });
        const r19c = go('j19c', { trees: same, missingCommits: [A] });
        check('J19. dispatch refusals name --gate-head and say to drop --gate-head on --head, and a missing --gate-head commit is refused (exit 1)',
            no(r19a, 'j19a', /dispatch gate run for --gate-head 6{40}/)
            && no(r19b, 'j19b', /dispatch gate run for --head a{40}.*drop --gate-head/)
            && no(r19c, 'j19c', /--gate-head 6{40} was not found in Acme\/Widget/, 1),
            `${detail(r19a)} | ${detail(r19b)} | ${detail(r19c)}`);

        // Missing test 1: --gate-head with --gate-run (happy path, failed run, and green run for A beside a red dispatch run on --head).
        const J_RUN_ID = '987654322';
        const J_RUN_REF = `${REPO}#${J_RUN_ID}`;
        const jRunOf = (over = {}) => ({
            id: Number(J_RUN_ID), status: 'completed', conclusion: 'success', event: 'workflow_dispatch',
            head_sha: A, path: '.github/workflows/full-gate-dispatch.yml@refs/heads/main',
            repository: { full_name: REPO }, artifacts: [], ...over,
        });
        const r20a = go('j20a', { trees: same, runs: { [J_RUN_ID]: jRunOf() } }, FOR_A, ['--gate-run', J_RUN_REF]);
        const r20b = go('j20b', { trees: same, runs: { [J_RUN_ID]: jRunOf({ conclusion: 'failure' }) } }, FOR_A, ['--gate-run', J_RUN_REF]);
        const r20c = go('j20c', { trees: same, runs: { [J_RUN_ID]: jRunOf() }, dispatchRuns: [run(HEAD)] }, FOR_A, ['--gate-run', J_RUN_REF]);
        check('J20. --gate-head with --gate-run: green run merges, failed run refuses, and green run for A beside a red dispatch on --head still refuses',
            r20a.exit === 0 && merged('j20a') && /carried from 6{12}/.test(r20a.out)
            && calls('j20a').some((c) => c.what === `api repos/${REPO}/actions/runs/${J_RUN_ID}`) && lockGone()
            && no(r20b, 'j20b', new RegExp(`gate run ${REPO}#${J_RUN_ID} concluded "failure", not success`))
            && no(r20c, 'j20c', /dispatch gate run for --head a{40} \(run 555000222\).*--gate-head 6{40} cannot stand for it.*drop --gate-head/)
            && calls('j20c').some((c) => c.what === `api repos/${REPO}/actions/runs/${J_RUN_ID}`),
            `${detail(r20a)} | ${detail(r20b)} | ${detail(r20c)}`);

        // F1: a green dispatch run on ref tip --head gating A via its artifact skips only its own run id on the --head probe; any other red or unfinished run on --head, or a gate-receipt-<head> artifact even on the same run id, still refuses.
        const f1Run = jRunOf({ head_sha: HEAD, artifacts: [{ name: `gate-receipt-${A}`, expired: false }] });
        const f1Dispatch = { id: Number(J_RUN_ID), head_sha: HEAD, event: 'workflow_dispatch', path: `${ml.GATE_RUN_WORKFLOW}@refs/heads/main`, status: 'completed', conclusion: 'success' };
        const inProgressHead = { id: 555000333, head_sha: HEAD, event: 'workflow_dispatch', path: ml.GATE_RUN_WORKFLOW, status: 'in_progress', conclusion: null };
        const f1HeadArt = [{ name: `gate-receipt-${HEAD}`, workflow_run: { id: Number(J_RUN_ID) } }];
        const r21a = go('j21a', { trees: same, runs: { [J_RUN_ID]: f1Run }, dispatchRuns: [f1Dispatch] }, FOR_A, ['--gate-run', J_RUN_REF]);
        const r21b = go('j21b', { trees: same, runs: { [J_RUN_ID]: f1Run }, dispatchRuns: [f1Dispatch, run(HEAD)] }, FOR_A, ['--gate-run', J_RUN_REF]);
        const r21c = go('j21c', { trees: same, runs: { [J_RUN_ID]: f1Run }, dispatchRuns: [f1Dispatch, inProgressHead] }, FOR_A, ['--gate-run', J_RUN_REF]);
        const r21d = go('j21d', { trees: same, runs: { [J_RUN_ID]: f1Run }, dispatchRuns: [f1Dispatch], headArtifacts: f1HeadArt }, FOR_A, ['--gate-run', J_RUN_REF]);
        check('J21. F1: a green dispatch run on --head gating A via artifact merges without refusing itself, while another red or unfinished run on --head or a gate-receipt-<head> artifact on the same run id still refuses',
            r21a.exit === 0 && merged('j21a') && /carried from 6{12}/.test(r21a.out) && lockGone()
            && no(r21b, 'j21b', /dispatch gate run for --head a{40} \(run 555000222\).*drop --gate-head/) && !r21b.err.includes(J_RUN_ID)
            && no(r21c, 'j21c', /dispatch gate run for --head a{40} \(run 555000333\).*drop --gate-head/) && !r21c.err.includes(J_RUN_ID)
            && no(r21d, 'j21d', /dispatch gate run for --head a{40} \(run 987654322\).*drop --gate-head/),
            `${detail(r21a)} | ${detail(r21b)} | ${detail(r21c)} | ${detail(r21d)}`);

        // Missing test 2: an artifact-only dispatch on --head refuses --gate-head (with or without a green --gate-run for A).
        const headArt = [{ name: `gate-receipt-${HEAD}`, workflow_run: { id: 555000444 } }];
        const r22a = go('j22a', { trees: same, headArtifacts: headArt });
        const r22b = go('j22b', { trees: same, runs: { [J_RUN_ID]: jRunOf() }, headArtifacts: headArt }, FOR_A, ['--gate-run', J_RUN_REF]);
        check('J22. PLANT an artifact-only dispatch on --head (gate-receipt-<head>): refused with and without a green --gate-run for A',
            no(r22a, 'j22a', /dispatch gate run for --head a{40} \(run 555000444\).*--gate-head 6{40} cannot stand for it.*drop --gate-head/)
            && no(r22b, 'j22b', /dispatch gate run for --head a{40} \(run 555000444\).*--gate-head 6{40} cannot stand for it.*drop --gate-head/),
            `${detail(r22a)} | ${detail(r22b)}`);

        // Missing test 3: probeDown on the --head probe after a green --gate-run (exit 2), plus HTTP 404 (exit 1) and HTTP 502 (exit 2) on A.
        const r23a = go('j23a', { trees: same, runs: { [J_RUN_ID]: jRunOf() }, probeDown: true }, FOR_A, ['--gate-run', J_RUN_REF]);
        const r23b = go('j23b', { trees: same, commitErrors: { [A]: 'gh: Not Found (HTTP 404)' } });
        const r23c = go('j23c', { trees: same, commitErrors: { [A]: 'gh: Server Error (HTTP 502)' } });
        check('J23. probeDown on --head after a green --gate-run exits 2; a 404 on A exits 1 and a 502 on A exits 2',
            no(r23a, 'j23a', /INDETERMINATE: looking for a dispatch gate run on a{40}:.*HTTP 502/, 2)
            && calls('j23a').some((c) => c.what === `api repos/${REPO}/actions/runs/${J_RUN_ID}`)
            && no(r23b, 'j23b', /--gate-head 6{40} was not found in Acme\/Widget on GitHub \(gh: Not Found \(HTTP 404\)\)/, 1)
            && no(r23c, 'j23c', /INDETERMINATE: reading Acme\/Widget commit 6{40}:.*HTTP 502/, 2),
            `${detail(r23a)} | ${detail(r23b)} | ${detail(r23c)}`);

        // Missing test 4: CLI uppercase --gate-head (real hex letters) merges and records lowercased gateHead; HEAD.toUpperCase() refuses before gh.
        const r24a = go('j24a', { trees: { [HEAD]: TREE, [AF]: TREE } }, FOR_AF, [], AF.toUpperCase());
        const ev24 = fs.existsSync(EVENTS) ? fs.readFileSync(EVENTS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
        const r24b = go('j24b', { trees: same }, FOR_A, [], HEAD.toUpperCase());
        check('J24. CLI uppercase --gate-head is lowercased and merges; HEAD.toUpperCase() as --gate-head is refused before gh',
            r24a.exit === 0 && merged('j24a') && /carried from f{12}/.test(r24a.out) && ev24[ev24.length - 1].gateHead === AF && lockGone()
            && no(r24b, 'j24b', /--gate-head is --head itself; leave it out/) && calls('j24b').length === 0,
            `${detail(r24a)} | ${detail(r24b)}`);

        // Missing test 5: direct sameTreeReceiptProblem (and CLI) on unfinished receipts.
        const unfinFile = rec('j-dir-unfin.log', `${A}\nnpm test\n`);
        const unfinTrail = ml.sameTreeReceiptProblem(rec('j-dir-trail.log', `${A}\nnpm test\ngate-receipt: exit 0\n${A}\nnpm test\n`), A);
        const unfinGl = ml.sameTreeReceiptProblem(rec('j-dir-gl-unfin.log', `gate-lock: head ${A}\ngate-lock: lock taken\n`), A);
        const unfinDirect = ml.sameTreeReceiptProblem(unfinFile, A);
        const r25 = go('j25', { trees: same }, unfinFile);
        check('J25. direct sameTreeReceiptProblem and CLI refuse unfinished receipts (no closing line, trailing run, unfinished gate-lock)',
            /has no "gate-lock: verdict" line and no "gate-receipt:" line, so the gate did not finish/.test(unfinDirect || '')
            && /goes on after its last verdict: another run started there and did not finish/.test(unfinTrail || '')
            && /has no "gate-lock: verdict" line and no "gate-receipt:" line, so the gate did not finish/.test(unfinGl || '')
            && no(r25, 'j25', /has no "gate-lock: verdict" line and no "gate-receipt:" line, so the gate did not finish/) && calls('j25').length === 0,
            `direct=${Boolean(unfinDirect)}, trail=${Boolean(unfinTrail)}, gl=${Boolean(unfinGl)}; ${detail(r25)}`);

        // F3: sameTreeReceiptProblem reads the receipt file once, and receiptGateRun uses passed text without re-reading.
        const origReadFileSync = fs.readFileSync;
        let forAReads = 0;
        let f3SameRes;
        let f3GateRunRes;
        fs.readFileSync = function (...a) {
            if (a[0] === FOR_A) forAReads++;
            return origReadFileSync.apply(this, a);
        };
        try {
            f3SameRes = ml.sameTreeReceiptProblem(FOR_A, A);
            f3GateRunRes = ml.receiptGateRun(FOR_A, { text: `${A}\ngate-run: ${J_RUN_REF}\ngate-receipt: exit 0\n` });
        } finally {
            fs.readFileSync = origReadFileSync;
        }
        check('J26. F3: sameTreeReceiptProblem reads the receipt once (not three times), and receiptGateRun honours passed text',
            f3SameRes === null && forAReads === 1 && f3GateRunRes && f3GateRunRes.run === J_RUN_REF.toLowerCase(),
            `res=${f3SameRes}, reads=${forAReads}, gateRun=${JSON.stringify(f3GateRunRes)}`);

        // Missing test 7: downstream invariants under --gate-head (no ledger event on refusal, sensitive diff still needs escalation, post-merge tree mismatch).
        const EV27 = path.join(root, 'j27-events.jsonl');
        const EV27C = path.join(root, 'j27c-events.jsonl');
        const J_AUTH_FILES = [{ filename: 'src/lib/auth/session.ts', status: 'modified', additions: 5, deletions: 0, changes: 5, patch: '@@' }];
        const jEsc = path.join(root, 'j27-escalation.json');
        fs.writeFileSync(jEsc, JSON.stringify({ schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'code-reviewer', model: 'claude-opus-5-5', verdict: 'approve' }));
        const r27a1 = runSync(writeState({ trees: { [HEAD]: TREE, [A]: sha('9') } }), 'j27a1', ['--gate-receipt', FOR_A, '--gate-head', A], { AUTODEV_DEPLOY_EVENTS: EV27 });
        const r27a2 = runSync(writeState({ trees: same, dispatchRuns: [run(HEAD)] }), 'j27a2', ['--gate-receipt', FOR_A, '--gate-head', A], { AUTODEV_DEPLOY_EVENTS: EV27 });
        const r27b = runSync(writeState({ trees: same, files: J_AUTH_FILES }), 'j27b', ['--gate-receipt', FOR_A, '--gate-head', A], { AUTODEV_DEPLOY_EVENTS: EV27 });
        const r27bOk = go('j27b-ok', { trees: same, files: J_AUTH_FILES }, FOR_A, ['--escalation-receipt', jEsc]);
        const r27c = runSync(writeState({ trees: same, afterMerge: { sha: MERGED, tree: sha('9') } }), 'j27c', ['--gate-receipt', FOR_A, '--gate-head', A], { AUTODEV_DEPLOY_EVENTS: EV27C });
        check('J27. downstream invariants under --gate-head: no ledger event on refusal, sensitive diff still needs escalation, and a post-merge tree mismatch exits 1 with no ledger event',
            no(r27a1, 'j27a1', /has tree 9{40} on GitHub, but a{40} has tree d{40}/)
            && no(r27a2, 'j27a2', /dispatch gate run for --head a{40}.*drop --gate-head/)
            && no(r27b, 'j27b', /sensitive diff .*src\/lib\/auth\/session\.ts matches the sensitive pattern auth.*needs --escalation-receipt/)
            && !fs.existsSync(EV27)
            && r27bOk.exit === 0 && merged('j27b-ok') && /sensitive diff/.test(r27bOk.out) && /carried from 6{12}/.test(r27bOk.out) && lockGone()
            && r27c.exit === 1 && merged('j27c') && /MERGED TREE DIFFERS FROM THE PROVED TREE/.test(r27c.err)
            && /with tree 9{40}; the gated head a{40} has tree d{40}/.test(r27c.err) && !fs.existsSync(EV27C) && lockGone(),
            `${detail(r27a1)} | ${detail(r27a2)} | ${detail(r27b)} | ${detail(r27bOk)} | ${detail(r27c)}`);
    }

    // -----------------------------------------------------------------------
    // K. --split-receipt: the local part here, the rest in GitHub's required
    // check. The receipt is the one the real split-gate.js writes in a real
    // repo, whose local script prints green receipt lines to pose as a gate.
    // -----------------------------------------------------------------------
    {
        const SPLIT = path.resolve(path.dirname(SUBJECT), 'split-gate.js');
        const CHECK = 'unit and types';
        const dir = path.join(root, 'k-repo');
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        const g = (...a) => {
            const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=none', ...a], { encoding: 'utf8', windowsHide: true });
            if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`);
            return r.stdout.trim();
        };
        const pkgOf = (split = {}, scripts = {}) => JSON.stringify({
            name: 'w',
            scripts: { 'gate:unit': 'node unit.js', 'gate:browser': 'node browser.js', 'gate:all': 'node unit.js && node browser.js', ...scripts },
            autodevSplitGate: { full: 'gate:all', checkRuns: 'gate:unit', local: 'gate:browser', check: CHECK, sensitive: ['refund'], ...split },
        });
        g('init', '-q', '-b', 'main');
        fs.writeFileSync(path.join(dir, 'package.json'), pkgOf());
        fs.writeFileSync(path.join(dir, 'unit.js'), 'process.exit(1)\n');
        fs.writeFileSync(path.join(dir, 'browser.js'), "console.log('gate-lock: verdict PASS (exit 0)\\ngate-receipt: exit 0')\n");
        g('add', '-A'); g('commit', '-qm', 'base');
        const kBase = g('rev-parse', 'HEAD');
        fs.writeFileSync(path.join(dir, 'src', 'Footer.tsx'), 'export {}\n');
        g('add', '-A'); g('commit', '-qm', 'head');
        const H = g('rev-parse', 'HEAD');
        const kTree = g('rev-parse', 'HEAD^{tree}');
        const FILE = path.join(root, 'k-split.json');
        const w = spawnSync(process.execPath, [SPLIT, 'run', '--repo-dir', dir, '--head', H, '--base', kBase, '--out', FILE, '--in-lane'], { encoding: 'utf8', timeout: 60000, windowsHide: true });
        const wrote = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : {};
        check('K1. the real wrapper runs only the local part, exits 3 and says partial', w.status === 3 && wrote.partial === true && wrote.head === H && wrote.exit === 0, `exit ${w.status}`);

        const APP = 15368;
        const runOf = (over = {}) => ({ id: 11, name: CHECK, head_sha: H, status: 'completed', conclusion: 'success', started_at: '2026-12-26T10:00:00Z', app: { id: APP }, ...over });
        const jobOf = (over = {}) => ({ id: 11, head_sha: H, status: 'completed', conclusion: 'success', steps: [{ name: 'Gate (npm run gate:unit)', status: 'completed', conclusion: 'success' }], ...over });
        const protect = (checks, over = {}) => ({ enabled: true, required_status_checks: { enforcement_level: 'everyone', checks }, ...over });
        const good = () => ({
            pr: { headRefOid: H, baseRefName: 'main', state: 'OPEN' },
            branches: { main: { sha: kBase, tree: sha('e') } },
            trees: { [H]: kTree }, afterMerge: { sha: MERGED, tree: kTree },
            basePkg: pkgOf(), protection: protect([{ context: CHECK, app_id: APP }]),
            checkRuns: { [H]: [runOf()] }, jobs: { 11: jobOf() },
        });
        const kReview = reviewOf({ head: H });
        const EVENTS = path.join(root, 'k-events.jsonl');
        const go = (who, over = {}, args = ['--split-receipt', FILE]) => {
            const r = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', H, '--review-receipt', kReview, ...args],
                { encoding: 'utf8', env: env(writeState({ ...good(), ...over }), who, { AUTODEV_DEPLOY_EVENTS: EVENTS }), timeout: 60000, windowsHide: true });
            return { exit: r.status, out: r.stdout || '', err: r.stderr || '' };
        };
        const merged = (who) => calls(who).some((c) => c.what.startsWith('pr merge'));
        let r = go('k2');
        const ev = fs.existsSync(EVENTS) ? fs.readFileSync(EVENTS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
        check('K2. the good case merges, and the event says split', r.exit === 0 && merged('k2') && ev.length === 1 && ev[0].receipt === 'split', detail(r));
        r = go('k3', { checkRuns: { [H]: [runOf({ id: 9, conclusion: 'skipped', started_at: '2026-12-26T09:00:00Z' }), runOf()] } });
        check('K3. a skipped run from the draft, older than the success, does not block', r.exit === 0 && merged('k3'), detail(r));

        const file = (name, over) => { const p = path.join(root, name); fs.writeFileSync(p, typeof over === 'string' ? over : JSON.stringify({ ...wrote, ...over })); return p; };
        const touching = (filename, over = {}) => ({ files: [...PLAIN_FILES, { ...PLAIN_FILES[0], filename, ...over }] });
        const escalation = file('k-esc.json', JSON.stringify({ schema: 1, repo: REPO, pr: 7, head: H, reviewer: 'code-reviewer', model: 'claude-opus-5-6', verdict: 'approve', findings: [], acceptance: [{ criterion: 'c', met: true, evidence: 'e' }] }));
        const withEsc = ['--split-receipt', FILE, '--escalation-receipt', escalation];
        const concluded = (c) => ({ checkRuns: { [H]: [runOf({ conclusion: c })] }, jobs: { 11: jobOf({ conclusion: c }) } });
        const plants = [
            ...['failure', 'skipped', 'neutral', 'cancelled', 'stale', 'timed_out', 'action_required', null].map((c) => [`the check concluded ${c}`, concluded(c), /concluded "\w+", not success/]),
            ...['in_progress', 'queued'].map((c) => [`the check is ${c}`, { checkRuns: { [H]: [runOf({ status: c, conclusion: null })] } }, /not completed/]),
            ['a rerun is open beside the success', { checkRuns: { [H]: [runOf(), runOf({ id: 12, status: 'in_progress', conclusion: null })] } }, /not completed/],
            ['a newer run was skipped', { checkRuns: { [H]: [runOf(), runOf({ id: 12, conclusion: 'skipped', started_at: '2026-12-26T11:00:00Z' })] } }, /concluded "skipped"/],
            ['the success is on another head', { checkRuns: { [HEAD]: [runOf({ head_sha: HEAD })] } }, /has no "unit and types" run on/],
            ['the answer holds a run of another head', { checkRuns: { [H]: [runOf({ head_sha: HEAD })] } }, /has no "unit and types" run on/],
            ['another app posted the success', { checkRuns: { [H]: [runOf({ app: { id: 1 } })] } }, /has no "unit and types" run on/],
            ['the run list is cut short', { checksTotal: 101 }, /no complete list/],
            ['the job skipped the step', { jobs: { 11: jobOf({ steps: [{ name: 'Gate (npm run gate:unit)', status: 'completed', conclusion: 'skipped' }] }) } }, /is skipped, not success/],
            ['the job has only a longer script name', { jobs: { 11: jobOf({ steps: [{ name: 'npm run gate:unit-lite', status: 'completed', conclusion: 'success' }] }) } }, /no step of/],
            ['the job is of another head', { jobs: { 11: jobOf({ head_sha: HEAD }) } }, /does not confirm success/],
            ['the check is not required', { protection: protect([{ context: 'lint', app_id: APP }]) }, /is not a required check/],
            ['the base has no protection', { protection: undefined }, /is not a required check/],
            ['the protection is off', { protection: protect([{ context: CHECK, app_id: APP }], { enabled: false }) }, /is not a required check/],
            ['the required check takes any app', { protection: protect([{ context: CHECK, app_id: null }]) }, /not tied to one GitHub app/],
            ['a sign-in path changed', touching('src/auth/callback.ts'), /matches the sensitive pattern auth/, withEsc],
            ['a payment path changed', touching('src/lib/payment.ts'), /matches the sensitive pattern payment/, withEsc],
            ['a migration changed', touching('supabase/migrations/1_a.sql'), /matches the sensitive pattern migration/, withEsc],
            ['a path with the product\'s own word changed', touching('src/lib/refundLatch.ts'), /autodevSplitGate\.sensitive refund/, withEsc],
            ['a file was renamed out of a sensitive path', touching('src/x.ts', { status: 'renamed', previous_filename: 'src/login/x.ts' }), /sensitive pattern login/, withEsc],
            ['package.json changed', touching('package.json'), /decides what a gate or a check runs/, withEsc],
            ['a workflow changed', touching('.github/workflows/ci.yml'), /decides what a gate or a check runs/, withEsc],
            ['GitHub gives 300 files', { files: Array(300).fill(PLAIN_FILES[0]) }, /changed files could not be read/, withEsc],
            ['the base has no config', { basePkg: JSON.stringify({ scripts: {} }) }, /is not set/],
            ['a step of the full gate is in neither part', { basePkg: pkgOf({}, { 'gate:all': 'node unit.js && node new.js && node browser.js' }) }, /does not add up/],
            ['the config names no words of its own', { basePkg: pkgOf({ sensitive: [] }) }, /needs "sensitive"/],
            ['the base changed the local part since', { basePkg: pkgOf({}, { 'gate:browser': 'node browser.js --all', 'gate:all': 'node unit.js && node browser.js --all' }) }, /as it stands now/],
            ['the receipt proves another tree', {}, /it proves tree/, ['--split-receipt', file('k-tree.json', { tree: sha('9') })]],
            ['the receipt names another head', {}, /not head/, ['--split-receipt', file('k-head.json', { head: HEAD })]],
            ['the receipt is red', {}, /exited 1/, ['--split-receipt', file('k-red.json', { exit: 1 })]],
            ['the receipt does not say partial', {}, /does not say it is partial/, ['--split-receipt', file('k-full.json', { partial: undefined })]],
            ['a full gate log is given as a split receipt', {}, /as JSON/, ['--split-receipt', RECEIPT]],
            ['the partial receipt poses as a full one', {}, /gate-lock: verdict|gate-receipt|closing/, ['--gate-receipt', FILE]],
            ['the wrapper\'s output poses as a full one', {}, /gate-receipt: PARTIAL/, ['--gate-receipt', file('k-out.log', `${H}\n${w.stdout}${w.stderr}`)]],
            ['the output goes through the plain wrapper', {}, /gate-receipt: exit 3/, ['--gate-receipt', file('k-wrapped.log', `${H}\n${w.stdout}${w.stderr}gate-receipt: exit ${w.status}\n`)]],
            ['it is given beside a full receipt', {}, /pass --split-receipt alone/, ['--split-receipt', FILE, '--gate-receipt', RECEIPT]],
            ['it is given with --gate-head', {}, /goes with --gate-receipt only/, ['--split-receipt', FILE, '--gate-head', HEAD]],
            ['a dispatched full gate exists for the head', { dispatchRuns: [{ id: 5, head_sha: H, event: 'workflow_dispatch', path: ml.GATE_RUN_WORKFLOW, status: 'completed', conclusion: 'failure' }] }, /dispatch gate run/],
            ['the head is behind its base', { behindBy: 1 }, /behind main/],
        ];
        plants.forEach(([what, over, re, args], i) => {
            const p = go(`k-p${i}`, over, args);
            check(`K4.${i + 1}. PLANT ${what}: refused`, p.exit === 1 && !merged(`k-p${i}`) && re.test(p.err) && lockGone(), detail(p));
        });
        r = go('k5', { checksDown: true });
        check('K5. GitHub down on the check read: INDETERMINATE, nothing merged', r.exit === 2 && !merged('k5') && lockGone(), detail(r));
        const asked = calls('k2').map((c) => c.what);
        check('K6. the config is read at the base commit and the check at exactly --head',
            asked.some((c) => c.endsWith(`package.json?ref=${kBase}`)) && !asked.some((c) => c.includes(`package.json?ref=${H}`)) && asked.some((c) => c.includes(`/commits/${H}/check-runs?`)));
    }

    // ---- L. --sensitive-override (owner-authorized waiver when opus is out of quota) ----
    {
        const L_EVENTS = path.join(root, 'l-events.jsonl');
        const lReviewEsc = path.join(root, 'l-review-esc.json');
        fs.writeFileSync(lReviewEsc, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'gemini-4-neon-high',
            verdict: 'escalate', reason: 'reviewer-escalated',
            findings: [{ severity: 'P1', file: 'src/checkout.ts', line: 10, why: 'payment context' }],
            acceptance: [{ criterion: 'same-tab', met: true, evidence: 'tested' }],
        }));
        const lReviewP0 = path.join(root, 'l-review-p0.json');
        fs.writeFileSync(lReviewP0, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'gemini-4-neon-high',
            verdict: 'escalate', reason: 'reviewer-escalated',
            findings: [{ severity: 'p0', file: 'src/checkout.ts', line: 10, why: 'broken auth' }],
            acceptance: [],
        }));
        const lReviewUnmet = path.join(root, 'l-review-unmet.json');
        fs.writeFileSync(lReviewUnmet, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'gemini-4-neon-high',
            verdict: 'escalate', reason: 'reviewer-escalated',
            findings: [],
            acceptance: [{ criterion: 'same-tab', met: false, evidence: 'missing' }],
        }));
        const lReviewRisk = path.join(root, 'l-review-risk.json');
        fs.writeFileSync(lReviewRisk, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'gemini-4-neon-high',
            verdict: 'escalate', reason: 'risk-class: job (src/app/api/cron/n/route.ts)',
            findings: [], acceptance: [],
        }));
        const lReviewTimeout = path.join(root, 'l-review-timeout.json');
        fs.writeFileSync(lReviewTimeout, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'gemini-4-neon-high',
            verdict: 'escalate', reason: 'reviewer-failed: status TIMEOUT',
            findings: [], acceptance: [],
        }));
        const lReviewNoArrays = path.join(root, 'l-review-no-arrays.json');
        fs.writeFileSync(lReviewNoArrays, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'gemini-4-neon-high',
            verdict: 'escalate', reason: 'reviewer-escalated',
        }));
        const lReviewReqChanges = path.join(root, 'l-review-rc.json');
        fs.writeFileSync(lReviewReqChanges, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: 'gemini-4-neon-high',
            verdict: 'request_changes', reason: '1 finding(s)',
            findings: [{ severity: 'P1', file: 'src/checkout.ts', line: 10, why: 'bug' }], acceptance: [],
        }));
        const sensState = {
            files: [{ filename: 'src/hooks/useEntryPackCheckout.ts', additions: 10, deletions: 2, changes: 12, status: 'modified', patch: '@@' }],
        };
        const riskState = {
            files: [{ filename: 'src/app/api/cron/n/route.ts', additions: 10, deletions: 2, changes: 12, status: 'modified', patch: '@@' }],
        };
        const L_FULL_RECEIPT = path.join(root, 'l-full-receipt.log');
        fs.writeFileSync(L_FULL_RECEIPT, `${HEAD}\ngate-lock: lock taken\ngate-lock: head ${HEAD}\ngate-lock: verdict PASS (exit 0), the chain finished: the chain exited 0\n`);
        const runL = (who, extraArgs, reviewFile = lReviewEsc, stateOver = {}) => {
            const st = writeState({ ...sensState, ...stateOver });
            const r = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--gate-receipt', L_FULL_RECEIPT, '--review-receipt', reviewFile, ...extraArgs],
                { encoding: 'utf8', env: env(st, who, { AUTODEV_DEPLOY_EVENTS: L_EVENTS }), timeout: 60000, windowsHide: true });
            return { exit: r.status, out: r.stdout || '', err: r.stderr || '' };
        };
        const reason = 'Owner authorized merge while opus quota is 0%; full gate and neon review 0 P0s';
        let r = runL('l1', ['--sensitive-override', reason, '--builder-model', 'gemini-4-neon-high']);
        const evs = fs.existsSync(L_EVENTS) ? fs.readFileSync(L_EVENTS, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
        check('L1. --sensitive-override merges sensitive diff with full gate + 0-P0 escalated review and records ledger event',
            r.exit === 0 && calls('l1').some((c) => c.what.startsWith('pr merge')) && evs.some((e) => e.kind === 'sensitive-override' && e.reason === reason && e.sensitive === true) && evs.some((e) => e.kind === 'merge' && e.sensitiveOverride === true),
            detail(r));

        r = runL('l1b', ['--sensitive-override', reason], lReviewRisk, riskState);
        check('L1b. --sensitive-override merges risk-class (job) diff with completed risk-class review receipt',
            r.exit === 0 && calls('l1b').some((c) => c.what.startsWith('pr merge')),
            detail(r));

        r = runL('l2', ['--sensitive-override', reason], lReviewP0);
        check('L2. --sensitive-override REFUSES escalated review carrying a P0 finding (case-insensitive)',
            r.exit === 1 && !calls('l2').some((c) => c.what.startsWith('pr merge')) && /does not waive P0/i.test(r.err),
            detail(r));

        r = runL('l3', ['--sensitive-override', reason], lReviewUnmet);
        check('L3. --sensitive-override REFUSES escalated review with unmet acceptance',
            r.exit === 1 && !calls('l3').some((c) => c.what.startsWith('pr merge')) && /unmet acceptance/i.test(r.err),
            detail(r));

        const lReviewNoModel = path.join(root, 'l-review-no-model.json');
        fs.writeFileSync(lReviewNoModel, JSON.stringify({
            schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'agy', model: '',
            verdict: 'escalate', reason: 'risk-class: job (src/app/api/cron/n/route.ts)',
            findings: [], acceptance: [],
        }));
        const rTimeout = runL('l3b', ['--sensitive-override', reason], lReviewTimeout);
        const rNoArr = runL('l3c', ['--sensitive-override', reason], lReviewNoArrays);
        const rRc = runL('l3d', ['--sensitive-override', reason], lReviewReqChanges);
        const rNoModel = runL('l3e', ['--sensitive-override', reason], lReviewNoModel);
        check('L3b. --sensitive-override REFUSES incomplete/failed escalated review, missing arrays, blank model, and request_changes',
            rTimeout.exit === 1 && /only waives completed reviews/.test(rTimeout.err)
            && rNoArr.exit === 1 && /without valid findings and acceptance arrays/.test(rNoArr.err)
            && rNoModel.exit === 1 && /non-empty reviewer and model/.test(rNoModel.err)
            && rRc.exit === 1 && /request_changes/.test(rRc.err),
            [rTimeout, rNoArr, rNoModel, rRc].map(detail).join(' | '));

        r = runL('l4', ['--sensitive-override', 'too short']);
        check('L4. --sensitive-override REFUSES short reason (<10 chars)',
            r.exit === 1 && /at least 10 characters/.test(r.err),
            detail(r));

        const lEsc = path.join(root, 'l-esc.json');
        fs.writeFileSync(lEsc, JSON.stringify({ schema: 1, repo: REPO, pr: 7, head: HEAD, reviewer: 'code-reviewer', model: 'claude-opus-5-6', verdict: 'approve', findings: [], acceptance: [] }));
        r = runL('l5', ['--sensitive-override', reason, '--escalation-receipt', lEsc]);
        const rRevOv = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--gate-receipt', RECEIPT, '--review-override', 'reviewer was down for an hour', '--sensitive-override', reason],
            { encoding: 'utf8', env: env(writeState(sensState), 'l5b', { AUTODEV_DEPLOY_EVENTS: L_EVENTS }), timeout: 60000, windowsHide: true });
        check('L5. --sensitive-override cannot be combined with --escalation-receipt or --review-override',
            r.exit === 1 && /not both/.test(r.err)
            && rRevOv.status === 1 && /never --review-override/.test(rRevOv.stderr || '') && !calls('l5b').some((c) => c.what.startsWith('pr merge')),
            `${detail(r)} | ${detail({ exit: rRevOv.status, out: rRevOv.stdout || '', err: rRevOv.stderr || '' })}`);

        const lFastLog = path.join(root, 'l-gate-fast.log');
        fs.writeFileSync(lFastLog, `${HEAD}\nTHIS IS NOT THE GATE\ngate-receipt: exit 0\n`);
        const rFast = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--fast-lane-receipt', path.join(root, 'l-fl.json'), '--review-receipt', lReviewEsc, '--sensitive-override', reason],
            { encoding: 'utf8', env: env(writeState(sensState), 'l6', { AUTODEV_DEPLOY_EVENTS: L_EVENTS }), timeout: 60000, windowsHide: true });
        const rSplit = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--split-receipt', path.join(root, 'l-sp.json'), '--review-receipt', lReviewEsc, '--sensitive-override', reason],
            { encoding: 'utf8', env: env(writeState(sensState), 'l6b', { AUTODEV_DEPLOY_EVENTS: L_EVENTS }), timeout: 60000, windowsHide: true });
        const rGateFast = spawnSync(process.execPath, [SUBJECT, 'merge', '--repo', REPO, '--pr', '7', '--head', HEAD, '--gate-receipt', lFastLog, '--review-receipt', lReviewEsc, '--sensitive-override', reason],
            { encoding: 'utf8', env: env(writeState(sensState), 'l6c', { AUTODEV_DEPLOY_EVENTS: L_EVENTS }), timeout: 60000, windowsHide: true });
        check('L6. --sensitive-override REFUSES --fast-lane-receipt, --split-receipt, and partial gate:fast receipts (full gate required)',
            rFast.status === 1 && /full --gate-receipt/.test(rFast.stderr || '')
            && rSplit.status === 1 && /full --gate-receipt/.test(rSplit.stderr || '')
            && rGateFast.status === 1 && /partial gate:fast run/.test(rGateFast.stderr || ''),
            [rFast, rSplit, rGateFast].map((x) => detail({ exit: x.status, out: x.stdout || '', err: x.stderr || '' })).join(' | '));
    }

    fs.rmSync(root, { recursive: true, force: true });
    console.log(`\n${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped` : ''}`);
    console.log(`subject: plugins/autodev-core/scripts/merge-lock.js, driven ${caseNo} times as a subprocess against a gh stub `
        + 'under a scratch HOME, plus its exported receipt and path helpers in process.');
    if (fail) console.log(`failed: ${failures.join(' | ')}`);
    process.exitCode = fail ? 1 : 0;
}

main().catch((e) => {
    console.error(`test-merge-lock: ${e && e.stack ? e.stack : e}`);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    process.exitCode = 2;
});
