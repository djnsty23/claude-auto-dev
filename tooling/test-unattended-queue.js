#!/usr/bin/env node
'use strict';

// Capacity admission (capacity.js) would probe this machine and write its
// machine-wide ledger. Its behaviour is test-capacity-admission.js's subject.
process.env.AUTODEV_CAPACITY = 'off';
// Suite for the queue half of plugins/autodev-core/scripts/unattended-worker.js:
// enqueue, ready (planStarts), launch, verdict, the headless settle that ends in
// `closed`, and the ledger lock.
//
// WHY THIS SUITE EXISTS. `launch` is the first command in this file that starts
// a process with nobody watching, from a cron. Its expensive failures:
//
//   a start whose dependency was never accepted - work built on a failed or
//     unjudged run, which nobody sees until it lands
//   a start past the caps - N workers on one machine, and N gates in one queue
//   a refused launch that leaves no trace - the queue silently stops
//
// So the central case launches a REAL headless-worker.js supervisor against a
// fake `claude` and waits for the report and the exit line it writes, and every
// refusal is paired with the control that the same fixture, fixed, is accepted.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const SUBJECT = path.join(SCRIPTS, 'unattended-worker.js');
const HEADLESS = path.join(SCRIPTS, 'headless-worker.js');
const { planStarts, dependencyState, applyVerdict, pointerPrompt, headlessArgs, parseHeadless, decideSettle, recoverTimedOutStart, withLock } = require(SUBJECT);
const { defaultOutbox } = require(HEADLESS);

let pass = 0, fail = 0, unchecked = 0;
function check(label, ok, detail) {
    if (ok) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (detail === undefined ? '' : '  (' + detail + ')')); }
}
function couldNotCheck(label, why) { unchecked++; console.log('COULD NOT CHECK  ' + label + '  (' + why + ')'); }
const throwsCode = (fn) => { try { fn(); return null; } catch (e) { return e.publicCode || 'internal'; } };

const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'unattended-queue-')));
const home = path.join(scratch, 'home');
fs.mkdirSync(home);
const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_TERMINAL_PROMPT: '0', AUTODEV_LEDGER_LOCK_WAIT_MS: '300',
    AUTODEV_WORKER_OUTBOX: path.join(scratch, 'outbox') };
delete env.CLAUDE_CONFIG_DIR;
// A paid key in the developer's shell would make every launch refuse; the paid-key case below sets its own.
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_BEARER_TOKEN_BEDROCK', 'AUTODEV_ALLOW_PAID_KEY', 'AUTODEV_PAID_KEY_NAMES']) delete env[k];

function cli(args, extraEnv = {}) {
    const r = spawnSync(process.execPath, [SUBJECT, ...args], { encoding: 'utf8', env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* help text or a crash */ }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, json };
}
const code = (r) => (r.json && r.json.error ? r.json.error.code : null);
const val = (r) => (r.json && r.json.ok ? r.json.value : null);
function g(cwd, ...args) {
    return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// A repo with a bare origin holding main, fetched so origin/main resolves.
const origin = path.join(scratch, 'origin.git');
const repo = path.join(scratch, 'repo');
g(scratch, 'init', '--bare', origin);
g(scratch, 'init', repo);
fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
g(repo, 'add', 'README.md');
g(repo, 'commit', '-m', 'init');
g(repo, 'branch', '-M', 'main');
g(repo, 'remote', 'add', 'origin', origin);
g(repo, 'push', '-q', 'origin', 'main');
g(repo, 'fetch', '-q', 'origin');
const ledger = path.join(scratch, 'ledger.json');
const briefFile = path.join(scratch, 'brief.md');
fs.writeFileSync(briefFile, 'MISSION. Add a guide.\n\n## Acceptance criteria\n- AC1: the guide renders\n  check: node -e "process.exit(0)"\n');
const base = ['--repo', repo, '--brief-file', briefFile, '--return', 'coordinator-a1', '--ledger', ledger];
const readLedger = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).records;
const recOf = (id) => readLedger().find((r) => r.taskId === id);

// The fake `claude`: reads the pointer prompt, then the prompt file it names,
// and writes the report the RESULT note in argv asks for. That report sits in the outbox, so what it
// saw goes to a fixed file the suite reads.
const fakeWorker = path.join(scratch, 'fake-worker.js');
fs.writeFileSync(fakeWorker, [
    "const fs = require('fs'), path = require('path');",
    "const prompt = process.argv[process.argv.indexOf('-p') + 1];",
    "const full = fs.readFileSync(/Read (.+?) in full/.exec(prompt)[1], 'utf8');",
    "const m = /the last line of (.+?) is `RESULT (\\S+) /.exec(prompt);",
    "fs.mkdirSync(path.dirname(m[1]), { recursive: true });",
    `fs.writeFileSync(${JSON.stringify(path.join(scratch, 'argv-'))} + m[2] + '.json', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), step0: full.startsWith('STEP 0') }));`,
    "fs.writeFileSync(m[1], 'did the work\\nRESULT ' + m[2] + ' done: fake worker\\n');",
].join('\n'));

try {
    // =======================================================================
    // 1. enqueue: a queued record with the brief copied beside its report.
    // =======================================================================
    const q1 = cli(['enqueue', '--slug', 'guide-a', '--pin', 'README.md', ...base]);
    const r1 = val(q1) && val(q1).record;
    check('enqueue accepts a free slug', q1.status === 0 && r1 && r1.state === 'queued', q1.stdout.slice(0, 200));
    check('enqueue marks the record for the headless channel', r1 && r1.channel === 'headless');
    const readmeAtEnqueue = g(repo, 'rev-parse', 'origin/main:README.md');
    check('enqueue --pin stores the pinned blob at the base', r1 && r1.pins && r1.pins[0].blob === readmeAtEnqueue, JSON.stringify(r1 && r1.pins));
    check('enqueue defaults the worker to dontAsk, never bypassPermissions', r1 && r1.launch.permissionMode === 'dontAsk');
    const qBypass = cli(['enqueue', '--slug', 'guide-bypass', '--permission-mode', 'bypassPermissions', ...base]);
    check('enqueue refuses --permission-mode bypassPermissions as authority-refused', qBypass.status === 1 && /authority-refused/.test(qBypass.stdout), qBypass.stdout.slice(0, 200));
    const briefCopy = r1 && r1.briefFile;
    check('enqueue copies the brief beside the report, so a later edit of the source cannot change a queued task',
        briefCopy && fs.readFileSync(briefCopy, 'utf8').includes('MISSION. Add a guide.') && path.dirname(briefCopy) === path.dirname(r1.report));
    check('enqueue writes no worktree and no branch', !fs.existsSync(path.join(repo, '.claude', 'worktrees', 'guide-a'))
        && spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', 'refs/heads/claude/guide-a']).status !== 0);

    check('enqueue records how many criteria the receipt gate will run', r1 && r1.criteria === 1, JSON.stringify(r1 && r1.criteria));
    const proseBrief = path.join(scratch, 'brief-prose.md');
    fs.writeFileSync(proseBrief, 'MISSION. Add a guide.\n\n## Acceptance\nThe guide renders.\n');
    const proseBase = base.map((a) => (a === briefFile ? proseBrief : a));
    const qProse = cli(['enqueue', '--slug', 'guide-prose', ...proseBase]);
    check('enqueue refuses a brief whose acceptance the receipt gate cannot run, and queues nothing',
        code(qProse) === 'no-criteria' && !readLedger().some((r) => r.slug === 'guide-prose'), qProse.stdout.slice(0, 200));
    const qWaived = cli(['enqueue', '--slug', 'guide-prose', '--without-criteria', 'dated outputs', ...proseBase]);
    check('control: the same brief queues with --without-criteria, and the record keeps the reason',
        qWaived.status === 0 && val(qWaived).record.criteriaWaived === 'dated outputs', qWaived.stdout.slice(0, 200));
    // Retired, so the readiness checks below see only the tasks they set up.
    const retired = cli(['retire', '--task-id', 'worker-guide-prose', '--reason', 'suite fixture', '--ledger', ledger]);
    check('control: the waived fixture task retires', retired.status === 0, retired.stdout.slice(0, 200));

    const long = 'a'.repeat(25);
    check('enqueue refuses a 25-character slug: it becomes the headless code, capped at 24', code(cli(['enqueue', '--slug', long, ...base])) === 'bad-slug');
    const at24 = cli(['enqueue', '--slug', 'b'.repeat(24), ...base]);
    check('control: a 24-character slug is accepted', at24.status === 0, at24.stdout.slice(0, 200));
    check('enqueue refuses an --after naming no record', code(cli(['enqueue', '--slug', 'guide-b', '--after', 'worker-nope', ...base])) === 'unknown-dependency');
    check('enqueue refuses a task that waits on itself', code(cli(['enqueue', '--slug', 'guide-c', '--task-id', 'worker-guide-c', '--after', 'worker-guide-c', ...base])) === 'bad-dependency');
    check('enqueue refuses a slug a queued record already claims', code(cli(['enqueue', '--slug', 'guide-a', '--task-id', 'worker-other', ...base])) === 'ledger-collision');
    check('brief refuses a slug a queued record already claims', code(cli(['brief', '--slug', 'guide-a', '--task-id', 'worker-other2', ...base])) === 'ledger-collision');
    const q2 = cli(['enqueue', '--slug', 'guide-b', '--after', 'worker-guide-a', '--model', 'm-1', '--effort', 'medium', ...base]);
    check('control: --after naming a real record is accepted and stored', q2.status === 0 && val(q2).record.after.join() === 'worker-guide-a', q2.stdout.slice(0, 200));
    check('retire accepts a queued record, freeing its slug', cli(['retire', '--task-id', `worker-${'b'.repeat(24)}`, '--ledger', ledger]).status === 0
        && recOf(`worker-${'b'.repeat(24)}`).state === 'retired');

    // =======================================================================
    // 2. ready: first in, first out, dependencies held back.
    // =======================================================================
    const rd = val(cli(['ready', '--ledger', ledger]));
    check('ready lists the task with no dependency', rd && rd.ready.join() === 'worker-guide-a', JSON.stringify(rd));
    check('ready holds back the task whose dependency has not run', rd && rd.pending.length === 1 && rd.pending[0].taskId === 'worker-guide-b', JSON.stringify(rd && rd.pending));
    const rd0 = val(cli(['ready', '--max-concurrent', '0', '--ledger', ledger]));
    check('ready with no concurrency slot readies nothing and says it is capped', rd0 && rd0.ready.length === 0 && rd0.capped.join() === 'worker-guide-a');
    check('ready refuses a cap that is not a whole number', code(cli(['ready', '--max-per-hour', 'x', '--ledger', ledger])) === 'usage');

    // =======================================================================
    // 3. launch --dry-run: the headless argv, and the ledger untouched.
    // =======================================================================
    const before = fs.readFileSync(ledger, 'utf8');
    const dry = cli(['launch', '--task-id', 'worker-guide-a', '--dry-run', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger]);
    const dv = val(dry);
    check('launch --dry-run succeeds through headless-worker start --dry-run', dry.status === 0 && dv && dv.dryRun === true && dv.headless.spawned === false, dry.stdout.slice(0, 300));
    const argvText = dv ? dv.headless.argv.join(' ') : '';
    check('the headless code is the slug, so the RESULT line both scripts read is one line', dv && dv.headless.code === 'guide-a');
    check('the worker gets dontAsk from the queued record', /--permission-mode dontAsk/.test(argvText) && !/bypassPermissions/.test(argvText), argvText.slice(0, 200));
    check('launch --dry-run leaves the ledger byte-identical', fs.readFileSync(ledger, 'utf8') === before);
    // `[measured 2026-10-08]` launch took --model and dropped it: the worker
    // started on the CLI default while the caller believed it had pinned one.
    const pinned = val(cli(['launch', '--task-id', 'worker-guide-a', '--dry-run', '--dev', '--claude-bin', fakeWorker, '--model', 'm-9', '--effort', 'low', '--ledger', ledger]));
    const pinnedArgv = pinned ? pinned.headless.argv.join(' ') : '';
    check('launch --model and --effort reach the headless argv, overriding the queued values', /--model m-9/.test(pinnedArgv) && /--effort low/.test(pinnedArgv), pinnedArgv.slice(0, 300));
    check('and a dry run with them still leaves the ledger byte-identical', fs.readFileSync(ledger, 'utf8') === before);
    const viaJudge = cli(['launch', '--task-id', 'worker-guide-a', '--dry-run', '--dev', '--claude-bin', fakeWorker, '--headless-worker', HEADLESS, '--ledger', ledger]);
    check('control: every flag brain-judge passes to launch is accepted', viaJudge.status === 0, viaJudge.stdout.slice(0, 200));
    // The worker reads its brief through POINTER.md, so headless-worker sees only the pointer:
    // launch has to name the tool families the brief uses, or the worker loses them.
    const toolList = (v) => { const a = v ? v.headless.argv : []; const i = a.indexOf('--tools'); return i < 0 || a.includes('--disallowedTools') ? '' : a[i + 1]; };
    const heavy = (v) => toolList(v).split(',').filter((t) => /^(Artifact|ArtifactComments|ArtifactData|Workflow)$/.test(t)).join(',');
    check('a brief naming no heavy tool starts its worker without the Artifact tools and Workflow', toolList(dv).includes('Bash') && heavy(dv) === '', toolList(dv));
    const briefBefore = fs.readFileSync(briefCopy, 'utf8');
    fs.writeFileSync(briefCopy, briefBefore + 'Record the result on the board with ArtifactData.' + String.fromCharCode(10));
    const named = val(cli(['launch', '--task-id', 'worker-guide-a', '--dry-run', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger]));
    fs.writeFileSync(briefCopy, briefBefore);
    check('launch passes the tool families the brief names: a brief naming ArtifactData keeps the Artifact tools', heavy(named) === 'Artifact,ArtifactComments,ArtifactData', named ? named.headless.argv.join(' ').slice(-200) : 'no value');
    // A paid key in the env a worker would receive bills per token. launch refuses it before any
    // worktree, prompt file or child exists, naming the variable and never the value.
    const CANARY = 'sk-ant-canary-value-for-the-suite';
    const paidArgs = ['launch', '--task-id', 'worker-guide-a', '--dry-run', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger];
    const paid = cli(paidArgs, { ANTHROPIC_API_KEY: CANARY });
    check('launch refuses a paid key in the env with code paid-key-refused, naming the variable and never its value',
        code(paid) === 'paid-key-refused' && /ANTHROPIC_API_KEY/.test(paid.json.error.message) && !(paid.stdout + paid.stderr).includes(CANARY), paid.stdout.slice(0, 200));
    check('and that refusal leaves the ledger byte-identical', fs.readFileSync(ledger, 'utf8') === before);
    check('paid-key-refused is not a transient launch code: only a person can clear the env, so it counts against the task',
        !require(SUBJECT).TRANSIENT_LAUNCH_CODES.includes('paid-key-refused'));
    cli(['enqueue', '--repo', repo, '--slug', 'guide-p', '--brief-file', briefFile, '--return', 'brain', '--ledger', ledger]);
    const realPaid = ['launch', '--task-id', 'worker-guide-p', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger];
    const paidCodes = [1, 2, 3].map(() => code(cli(realPaid, { ANTHROPIC_API_KEY: CANARY })));
    const paidRec = recOf('worker-guide-p');
    const paidBlocked = val(cli(['ready', '--ledger', ledger])).blocked.find((b) => b.taskId === 'worker-guide-p');
    check('three real launches refused for a paid key count three attempts, and ready then blocks the task for a person',
        paidCodes.every((c) => c === 'paid-key-refused') && paidRec.state === 'queued' && paidRec.lastLaunchError.attempts === 3 && paidRec.lastLaunchError.transient === false
        && paidBlocked && /refused 3 times, last: paid-key-refused/.test(paidBlocked.reason) && !JSON.stringify(paidRec).includes(CANARY), JSON.stringify(paidRec.lastLaunchError));
    cli(['retire', '--task-id', 'worker-guide-p', '--ledger', ledger]);
    check('control: AUTODEV_ALLOW_PAID_KEY=1 lets the same launch through', cli(paidArgs, { ANTHROPIC_API_KEY: CANARY, AUTODEV_ALLOW_PAID_KEY: '1' }).status === 0);
    check('a flag a command never reads is refused as usage, never ignored: status --model',
        code(cli(['status', '--model', 'm', '--ledger', ledger])) === 'usage');
    const stray = cli(['launch', '--task-id', 'worker-guide-a', '--repo', repo, '--dry-run', '--ledger', ledger]);
    check('launch --repo is refused and names the flag, since the record already holds the repo',
        code(stray) === 'usage' && /--repo/.test(stray.json.error.message), stray.stdout.slice(0, 200));
    check('ready --task-id and settle --dev are refused the same way',
        code(cli(['ready', '--task-id', 'x', '--ledger', ledger])) === 'usage' && code(cli(['settle', '--task-id', 'x', '--run-status', 'running', '--dev', '--ledger', ledger])) === 'usage');
    const promptFile = path.join(path.dirname(r1.report), 'PROMPT.md');
    const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : '';
    check('the composed prompt opens with STEP 0 and carries the brief', prompt.startsWith('STEP 0') && prompt.includes('MISSION. Add a guide.'));
    check('a headless prompt names no scheduled task to leave alone', prompt.length > 0 && !prompt.includes('Do not delete scheduled task'));
    // [measured 2026-11-05] clock-smoke-1105 followed PROMPT.md to the ledger REPORT.md under ~/.claude,
    // which dontAsk refuses to Write or Bash-write, so it settled with no report. The worker's paths are its outbox.
    const fwd = (p) => p.replace(/\\/g, '/');
    const outboxReport = fwd(path.join(defaultOutbox('guide-a', r1.report, { AUTODEV_WORKER_OUTBOX: path.join(scratch, 'outbox') }), path.basename(r1.report)));
    check('a headless prompt tells the worker to write its report in its outbox', prompt.includes(`write one report to ${outboxReport}`), outboxReport);
    check('  and never names the ledger report under the config dir, which the worker cannot write', prompt.length > 0 && !prompt.includes(fwd(r1.report)), fwd(r1.report));
    check('control: the scheduled-task prompt still names its task', val(cli(['brief', '--slug', 'sched-a', ...base])).createScheduledTask.prompt.includes('Do not delete scheduled task worker-sched-a'));

    // =======================================================================
    // 4. launch refusals leave a trace and a queued record.
    // =======================================================================
    g(repo, 'branch', 'claude/guide-a', 'main');
    const refused = cli(['launch', '--task-id', 'worker-guide-a', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger]);
    check('launch refuses when the branch appeared after enqueue', code(refused) === 'branch-exists', refused.stdout.slice(0, 200));
    check('a refused launch stays queued with lastLaunchError and an attempt count', recOf('worker-guide-a').state === 'queued'
        && recOf('worker-guide-a').lastLaunchError.code === 'branch-exists' && recOf('worker-guide-a').lastLaunchError.attempts === 1);
    cli(['launch', '--task-id', 'worker-guide-a', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger]);
    check('a second refusal counts a second attempt', recOf('worker-guide-a').lastLaunchError.attempts === 2);
    g(repo, 'branch', '-D', 'claude/guide-a');
    // An unreachable origin is a refusal a later tick clears with no person: it must not use up the attempts.
    cli(['enqueue', '--repo', repo, '--slug', 'guide-t', '--brief-file', briefFile, '--return', 'brain', '--ledger', ledger]);
    const originAside = origin + '.aside';
    fs.renameSync(origin, originAside);
    let transientCode = null;
    try { transientCode = code(cli(['launch', '--task-id', 'worker-guide-t', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger])); }
    finally { fs.renameSync(originAside, origin); }
    const tr = recOf('worker-guide-t');
    check('a transient refusal is logged but never counted toward the attempt cap', transientCode === 'fetch-failed' && tr.state === 'queued'
        && tr.lastLaunchError.transient === true && tr.lastLaunchError.attempts === 0, JSON.stringify(tr.lastLaunchError));
    cli(['retire', '--task-id', 'worker-guide-t', '--ledger', ledger]);
    check('launch refuses a task whose dependency is unmet', code(cli(['launch', '--task-id', 'worker-guide-b', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger])) === 'dependency-unmet');

    // =======================================================================
    // 5. launch: a real supervisor, a fake claude, a report and an exit line.
    // =======================================================================
    // The base moves between enqueue and launch, and so does the pinned file on it.
    fs.writeFileSync(path.join(repo, 'README.md'), 'y\n');
    g(repo, 'commit', '-q', '-am', 'move the base');
    g(repo, 'push', '-q', 'origin', 'main');
    const movedBase = g(repo, 'rev-parse', 'HEAD');
    const movedBlob = g(repo, 'rev-parse', 'HEAD:README.md');
    const live = cli(['launch', '--task-id', 'worker-guide-a', '--model', 'm-live', '--dev', '--claude-bin', fakeWorker, '--ledger', ledger]);
    const lr = val(live) && val(live).record;
    check('launch re-pins at the base the worker starts from, not the one enqueue saw',
        lr && lr.pinBase === movedBase && lr.pins[0].blob === movedBlob && movedBlob !== readmeAtEnqueue, JSON.stringify(lr && { pinBase: lr.pinBase, pins: lr.pins }));
    const livePrompt = lr ? fs.readFileSync(path.join(path.dirname(lr.report), 'PROMPT.md'), 'utf8') : '';
    check('  and the launched prompt names the pinned test', livePrompt.includes('PINNED ACCEPTANCE TESTS: README.md'));
    check('control: with the branch gone, launch starts the worker', live.status === 0 && lr && lr.state === 'started', live.stdout.slice(0, 300));
    const hrun = lr && lr.headless && lr.headless.ledger ? (JSON.parse(fs.readFileSync(lr.headless.ledger, 'utf8')).records || []).filter((x) => x.code === 'guide-a').pop() : null;
    check('launch hands headless-worker the same outbox the prompt names', !!hrun && fwd(path.join(hrun.outbox || '', path.basename(lr.report))) === outboxReport,
        JSON.stringify(hrun && hrun.outbox));
    check('a launched record names its headless run and clears the launch error', lr && lr.headless && lr.headless.code === 'guide-a' && Number.isInteger(lr.headless.pid) && !lr.lastLaunchError);
    check('launch stamps launchedAt, which the per-hour cap counts', lr && typeof lr.launchedAt === 'string');
    check('a live launch with --model records the model it ran on in the ledger', lr && lr.launch && lr.launch.model === 'm-live' && recOf('worker-guide-a').launch.model === 'm-live', JSON.stringify(lr && lr.launch));
    const logFile = lr ? lr.headless.log : '';
    let exited = false;
    for (let i = 0; i < 100 && !exited; i++) { exited = fs.existsSync(logFile) && /CLAUDE_EXIT=0/.test(fs.readFileSync(logFile, 'utf8')); if (!exited) sleep(200); }
    if (!exited) couldNotCheck('the fake worker ran to an exit line', `no CLAUDE_EXIT=0 in ${logFile} after 20 s`);
    else {
        const seen = JSON.parse(fs.readFileSync(path.join(scratch, 'argv-guide-a.json'), 'utf8'));
        check('the worker ran in the repo, where STEP 0 makes its worktree', seen.cwd.toLowerCase() === repo.toLowerCase(), seen.cwd);
        check('the worker read the full prompt through the pointer, STEP 0 first', seen.step0 === true);
        // The supervisor used to drop --report, so the worker was told <log>.report.md while settle read this path.
        const reportText = fs.existsSync(lr.report) ? fs.readFileSync(lr.report, 'utf8') : '';
        check('the worker wrote the RESULT line at the --report path the record names', /RESULT guide-a done: fake worker\s*$/.test(reportText), lr.report);
        const hs = spawnSync(process.execPath, [HEADLESS, 'settle', '--code', 'guide-a'], { encoding: 'utf8', env });
        check('headless-worker settles the run from the same report', hs.status === 0 && /"state":\s*"done"/.test(hs.stdout), hs.stdout.slice(0, 200));
    }
    check('launch refuses a record that is not queued, and writes no launch error onto it',
        code(cli(['launch', '--task-id', 'worker-guide-a', '--ledger', ledger])) === 'bad-state' && !recOf('worker-guide-a').lastLaunchError);
    const rdRun = val(cli(['ready', '--max-concurrent', '1', '--ledger', ledger]));
    check('a started record holds a concurrency slot', rdRun && rdRun.running === 1 && rdRun.slots === 0);

    // =======================================================================
    // 6. settle ends a headless record in closed; verdicts.
    // =======================================================================
    check('verdict refuses a record that has not finished', code(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'accept', '--reason', 'r', '--ledger', ledger])) === 'bad-state');
    const st = val(cli(['settle', '--task-id', 'worker-guide-a', '--run-status', 'succeeded', '--report-read', '--ledger', ledger]));
    check('settle on a headless record closes it', st && st.record.state === 'closed' && st.decision.deleteSafe === true && /closed/.test(st.decision.reason));
    check('deleted refuses a headless record: there is no scheduled task', code(cli(['deleted', '--task-id', 'worker-guide-a', '--ledger', ledger])) === 'bad-state');
    check('a second settle on a closed record is refused as already closed', /already closed/.test(val(cli(['settle', '--task-id', 'worker-guide-a', '--run-status', 'succeeded', '--report-read', '--ledger', ledger])).decision.reason));
    check('the dependent task waits on the verdict once its dependency closed', val(cli(['ready', '--ledger', ledger])).pending.some((p) => /awaits a verdict/.test(p.reason)));
    const v1 = val(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'follow-up', '--reason', 'gate red', '--by', 'judge', '--ledger', ledger]));
    check('a judge verdict is written when none stands', v1 && v1.verdict.applied === true && recOf('worker-guide-a').verdict.decision === 'follow-up');
    const blockedNow = val(cli(['ready', '--ledger', ledger])).blocked.find((b) => b.taskId === 'worker-guide-b');
    check('a follow-up verdict blocks the dependent task for a person', blockedNow && /verdict follow-up/.test(blockedNow.reason), JSON.stringify(blockedNow));
    // guide-a pins README.md, and the fake worker made no branch, so an accept reads
    // could-not-check and is refused. That is the pin check working.
    check('an accept on a pinned record with no result branch is refused as pin-unchecked',
        code(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'accept', '--reason', 'fine', '--by', 'brain', '--ledger', ledger])) === 'pin-unchecked');
    // The branch a real worker would have pushed, with the pinned file untouched.
    g(repo, 'branch', 'claude/guide-a', 'main');
    const v2 = val(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'accept', '--reason', 'fine', '--by', 'judge', '--ledger', ledger]));
    check('a second judge verdict never replaces the first', v2 && v2.verdict.applied === false && recOf('worker-guide-a').verdict.decision === 'follow-up');
    const v3 = val(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'accept', '--reason', 'read it myself', '--accept-without-receipt', 'queue suite: receipts are tested elsewhere', '--ledger', ledger]));
    check('a Brain verdict replaces a judge one and returns what it replaced', v3 && v3.verdict.applied === true && v3.verdict.previous.by === 'judge' && recOf('worker-guide-a').verdict.by === 'brain');
    check('once accepted, the dependent task is ready', val(cli(['ready', '--ledger', ledger])).ready.includes('worker-guide-b'));
    check('verdict refuses an unknown decision', code(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'maybe', '--reason', 'r', '--ledger', ledger])) === 'usage');
    check('verdict refuses a missing reason', code(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'accept', '--ledger', ledger])) === 'usage');
    check('verdict refuses an unknown author', code(cli(['verdict', '--task-id', 'worker-guide-a', '--decision', 'accept', '--reason', 'r', '--by', 'bot', '--ledger', ledger])) === 'usage');

    // =======================================================================
    // 7. The ledger lock.
    // =======================================================================
    const lock = `${ledger}.lock`;
    fs.writeFileSync(lock, '{}');
    check('a write waits on a fresh lock and then refuses', code(cli(['retire', '--task-id', 'worker-guide-b', '--ledger', ledger])) === 'ledger-locked' && recOf('worker-guide-b').state === 'queued');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    check('a lock older than five minutes is a dead writer\'s, and is taken over', cli(['retire', '--task-id', 'worker-guide-b', '--ledger', ledger]).status === 0 && recOf('worker-guide-b').state === 'retired');
    check('a write removes its own lock', !fs.existsSync(lock));
    withLock(ledger, () => { fs.writeFileSync(lock, JSON.stringify({ pid: 1, token: 'another-writer' })); });
    check('a writer whose lock was taken over leaves the new holder\'s lock in place', fs.existsSync(lock) && JSON.parse(fs.readFileSync(lock, 'utf8')).token === 'another-writer');
    fs.rmSync(lock, { force: true });

    // A start that timed out after spawning its supervisor is found in the headless ledger, not refused.
    const hl = path.join(scratch, 'recover-headless.json');
    const spawned = Date.now();
    fs.writeFileSync(hl, JSON.stringify({ version: 1, records: [
        { code: 'rec-a', startedAt: new Date(spawned - 60 * 60 * 1000).toISOString(), pid: 11 },
        { code: 'rec-a', startedAt: new Date(spawned + 2000).toISOString(), pid: 22 },
    ] }));
    const found = recoverTimedOutStart('rec-a', spawned, hl);
    check('a timed-out start whose run is in the headless ledger counts as started', found && found.ok && found.value.supervisorPid === 22 && found.value.recovered === true && found.value.ledger === hl);
    check('control: no run of that code since the spawn means the timeout stands', recoverTimedOutStart('rec-b', spawned, hl) === null && recoverTimedOutStart('rec-a', spawned + 60 * 1000, hl) === null);

    // =======================================================================
    // 8. Pure layer.
    // =======================================================================
    const now = Date.parse('2026-09-28T12:00:00Z');
    const fin = (id, extra) => ({ taskId: id, state: 'closed', runStatus: 'succeeded', ...extra });
    const q = (id, at, after, extra) => ({ taskId: id, state: 'queued', queuedAt: at, after, ...extra });
    const recs = [
        fin('ok', { verdict: { decision: 'accept', by: 'judge' } }), fin('fu', { verdict: { decision: 'follow-up', by: 'judge' } }),
        fin('bad', { runStatus: 'failed' }), fin('nov'), { taskId: 'ret', state: 'retired' },
        q('t1', '2026-09-28T10:00:00Z', ['ok']), q('t0', '2026-09-28T09:00:00Z', []), q('t2', '2026-09-28T11:00:00Z', ['fu']),
        q('t3', '2026-09-28T11:01:00Z', ['bad']), q('t4', '2026-09-28T11:02:00Z', ['nov']), q('t5', '2026-09-28T11:03:00Z', ['ret']),
        q('t6', '2026-09-28T11:04:00Z', ['ghost']), q('t7', '2026-09-28T11:05:00Z', [], { lastLaunchError: { code: 'x', attempts: 3 } }),
        q('t8', '2026-09-28T11:06:00Z', []),
    ];
    const plan = planStarts(recs, { now, maxConcurrent: 2, maxPerHour: 2 });
    check('planStarts takes the oldest queued first', plan.ready.join() === 't0,t1', plan.ready.join());
    check('planStarts caps the rest', plan.capped.join() === 't8', plan.capped.join());
    check('planStarts blocks on follow-up, failed, retired and missing dependencies', ['t2', 't3', 't5', 't6'].every((id) => plan.blocked.some((b) => b.taskId === id)), JSON.stringify(plan.blocked));
    check('planStarts blocks a task refused three times', plan.blocked.some((b) => b.taskId === 't7' && /3 times/.test(b.reason)));
    check('planStarts holds a dependency with no verdict as pending, not blocked', plan.pending.some((p) => p.taskId === 't4'));
    const busy = [...recs, { taskId: 'r1', state: 'started', launchedAt: '2026-09-28T11:30:00Z' }];
    check('one launch in the last hour leaves one slot', planStarts(busy, { now, maxConcurrent: 5, maxPerHour: 2 }).ready.length === 1);
    const stale = [...recs, { taskId: 'r2', state: 'closed', launchedAt: '2026-09-28T10:30:00Z' }, { taskId: 'r3', state: 'closed', launchedAt: '2026-09-29T00:00:00Z' }];
    check('a launch over an hour old, or stamped in the future, spends no slot', planStarts(stale, { now, maxConcurrent: 5, maxPerHour: 2 }).launchedLastHour === 0);
    check('dependencyState reads a queued dependency as pending', dependencyState({ taskId: 'd', state: 'queued' }).state === 'pending');
    check('dependencyState reads no record as blocked', dependencyState(undefined).state === 'blocked');
    check('applyVerdict refuses a queued record', throwsCode(() => applyVerdict({ taskId: 'x', state: 'queued' }, { decision: 'accept', reason: 'r' })) === 'bad-state');
    check('pointerPrompt names the prompt file with forward slashes', pointerPrompt('C:\\a\\PROMPT.md').includes('Read C:/a/PROMPT.md in full'));
    const ha = headlessArgs({ slug: 's', report: 'R', repo: 'P', launch: { model: 'm', effort: 'high', configDir: '~/.c', permissionMode: 'auto' } },
        { pointer: 'PT', log: 'L' }, { 'headless-worker': 'hw.js', 'claude-bin': 'cb', dev: true, 'dry-run': true });
    check('headlessArgs passes every launch option through', ['--model m', '--effort high', '--config-dir ~/.c', '--permission-mode auto', '--claude-bin cb', '--dev', '--dry-run', '--cwd P', '--report R'].every((s) => ha.join(' ').includes(s)), ha.join(' '));
    check('headlessArgs passes the kept tool families as --keep-tools', headlessArgs({ slug: 's', report: 'R', repo: 'P' }, { pointer: 'PT', log: 'L', keepTools: ['Artifact', 'Workflow'] }, {}).join(' ').includes('--keep-tools Artifact,Workflow'));
    check('headlessArgs passes no --keep-tools when the brief names no family', !headlessArgs({ slug: 's', report: 'R', repo: 'P' }, { pointer: 'PT', log: 'L', keepTools: [] }, {}).includes('--keep-tools'));
    check('headlessArgs leaves out options the record does not set', !headlessArgs({ slug: 's', report: 'R', repo: 'P' }, { pointer: 'PT', log: 'L' }, {}).includes('--model'));
    // The phase tag (phase-tag.js) travels from enqueue to headless-worker start --phase.
    check('headlessArgs passes a queued phase as --phase', headlessArgs({ slug: 's', report: 'R', repo: 'P', launch: { phase: 'review' } }, { pointer: 'PT', log: 'L' }, {}).join(' ').includes('--phase review'));
    check('headlessArgs passes no --phase for a record without one or with an unknown one',
        !headlessArgs({ slug: 's', report: 'R', repo: 'P' }, { pointer: 'PT', log: 'L' }, {}).includes('--phase')
        && !headlessArgs({ slug: 's', report: 'R', repo: 'P', launch: { phase: 'Build' } }, { pointer: 'PT', log: 'L' }, {}).includes('--phase'));
    const qPhase = cli(['enqueue', '--slug', 'guide-phase', '--phase', 'verify', ...base]);
    const rPhase = val(qPhase) && val(qPhase).record;
    check('enqueue --phase verify stores it with the launch options', qPhase.status === 0 && rPhase && rPhase.launch.phase === 'verify', qPhase.stdout.slice(0, 200));
    check('enqueue without --phase stores phase null', r1 && r1.launch.phase === null, JSON.stringify(r1 && r1.launch));
    const qBadPhase = cli(['enqueue', '--slug', 'guide-badphase', '--phase', 'Build', ...base]);
    check('enqueue refuses --phase Build as bad-phase', qBadPhase.status === 1 && /bad-phase/.test(qBadPhase.stdout), qBadPhase.stdout.slice(0, 200));
    check('parseHeadless reads a timeout', parseHeadless({ error: { code: 'ETIMEDOUT' } }).code === 'headless-timeout');
    check('parseHeadless reads unparseable output', parseHeadless({ status: 1, stdout: 'boom' }).code === 'headless-unparseable');
    check('parseHeadless reads a refusal', parseHeadless({ status: 1, stdout: '{"ok":false,"error":{"code":"code-active","message":"m"}}' }).code === 'code-active');
    check('parseHeadless reads a start', parseHeadless({ status: 0, stdout: '{"ok":true,"value":{"spawned":true}}' }).value.spawned === true);
    check('decideSettle refuses a queued record', decideSettle({ state: 'queued' }, 'succeeded', true).deleteSafe === false);
} finally {
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* a locked file on Windows; the OS temp cleaner owns it */ }
}

console.log(`\n${pass} passed, ${fail} failed, ${unchecked} could not check`);
process.exitCode = fail ? 1 : 0;
