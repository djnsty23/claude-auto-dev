#!/usr/bin/env node
'use strict';

// Capacity admission (capacity.js) would probe this machine and write its
// machine-wide ledger. Its behaviour is test-capacity-admission.js's subject.
process.env.AUTODEV_CAPACITY = 'off';
// A paid key in the developer's shell would make every start refuse (case 34 is the subject). Case 34 sets its own.
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'AWS_BEARER_TOKEN_BEDROCK', 'AUTODEV_ALLOW_PAID_KEY', 'AUTODEV_PAID_KEY_NAMES']) delete process.env[k];
// Tests for plugins/autodev-core/scripts/headless-worker.js, the dispatcher of
// a `claude -p` worker that outlives its caller.
// Run: node tooling/test-headless-worker.js
// Exit 0 all green, 1 on a red assertion, 2 when a child produced no verdict.
//
// EVERY CASE IS A SUBPROCESS RUN OF THE REAL SCRIPT, driven through
// spawn-budget's runBudgeted so a timeout is INDETERMINATE and never a red
// claim about the script. The script itself is required once, for its exported
// constants, and that load runs nothing.
//
// THE FAKE BINARY. `--claude-bin` names a `.js` file, which the script runs
// through process.execPath (its header states the convention). The fake prints
// one line to stdout and one to stderr, dumps its sorted env KEYS, its argv,
// optionally writes a report file, and exits with the code in AUTODEV_FAKE_EXIT. It
// carries a hard self-exit timer so a defect can never leave a worker alive.
//
// THE POLL HAS THREE ENDINGS, NOT TWO. A `start` returns before the worker
// runs, so the suite polls the log. It stops on the CLAUDE_EXIT line (the
// answer), OR when the supervisor pid is dead with no such line (a verdict:
// the supervisor exited without writing it, which is exactly what planted
// defect PD1 does), OR at the budget with the supervisor still alive
// (INDETERMINATE: the machine did not finish, the code is not on trial). The
// second ending is what lets PD1 go RED rather than time out; the third is
// what keeps a slow box from being reported as a bug.
//
// EVERY SUPERVISOR PID IS KILLED BY PID in the finally block, never by
// pattern: a pattern kill matches every peer's run of the same command line.
// Pids come from what `start` printed AND from a scan of every log under
// ROOT (the fake prints its parent pid), so a supervisor spawned behind a
// refusal, which start never prints, is still tracked and the cleanup count
// is right.
//
// Every temp root has a SPACE in its name and every file is utf8 with \n.

const { classify, reason, runBudgeted, tally, exitCode } = require('./spawn-budget.js');
const cpu = require('./cpu-telemetry.js');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'headless-worker.js');
const { HEADLESS_NOTE, PROMPT_MAX } = require(SCRIPT);

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hw test-'));
const HOME = path.join(ROOT, 'home');
const FAKE = path.join(ROOT, 'fake claude.js');
const PROMPT = path.join(ROOT, 'prompt.md');
const DEFAULT_LEDGER = path.join(HOME, '.claude', 'autodev', 'headless-workers.json');
const POLL_MS = 20000;
// Every worker outbox lands under ROOT, never in the machine's shared temp outbox.
process.env.AUTODEV_WORKER_OUTBOX = path.join(ROOT, 'outbox');

const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text.replace(/\r\n/g, '\n'), 'utf8');
};
/**
 * Turn a cache-shaped copy into a recorded install: commit its files to a
 * marketplace clone and name that commit in installed_plugins.json, the way
 * Claude Code records a real install. Returns the commit.
 */
function recordInstall(cfg, inst) {
    const [mkt, plugin, version] = inst.split(/[\\/]+/).slice(-3);
    const clone = path.join(cfg, 'plugins', 'marketplaces', mkt);
    const g = (...a) => {
        const r = require('child_process').spawnSync('git', ['-C', clone, '-c', 'core.autocrlf=false', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...a], { encoding: 'utf8', windowsHide: true });
        if (r.status !== 0) throw new Error('git ' + a.join(' ') + ': ' + r.stderr);
        return r.stdout.trim();
    };
    fs.mkdirSync(clone, { recursive: true });
    g('init', '-q');
    write(path.join(clone, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: mkt, plugins: [{ name: plugin, source: `./plugins/${plugin}` }] }));
    fs.cpSync(inst, path.join(clone, 'plugins', plugin), { recursive: true });
    g('add', '-A');
    g('commit', '-q', '-m', 'fixture release');
    const commit = g('rev-parse', 'HEAD');
    write(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { [`${plugin}@${mkt}`]: [{ scope: 'user', installPath: inst, version, gitCommitSha: commit }] } }));
    return commit;
}

const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

fs.mkdirSync(HOME, { recursive: true });
write(PROMPT, 'Read the brief in brief.md and do what it says.\n');
write(FAKE, [
    "'use strict';",
    'setTimeout(() => process.exit(98), 15000);',
    "const fs = require('fs');",
    "process.stdout.write('FAKE-STDOUT-LINE\\n');",
    "process.stderr.write('FAKE-STDERR-LINE\\n');",
    "process.stdout.write('ENVKEYS=' + JSON.stringify(Object.keys(process.env).sort()) + '\\n');",
    "process.stdout.write('ARGV=' + JSON.stringify(process.argv.slice(2)) + '\\n');",
    "process.stdout.write('PPID=' + process.ppid + '\\n');",
    "process.stdout.write('PHASE=' + JSON.stringify(process.env.AUTODEV_PHASE === undefined ? null : process.env.AUTODEV_PHASE) + '\\n');",
    "if (process.env.AUTODEV_FAKE_REPORT) fs.writeFileSync(process.env.AUTODEV_FAKE_REPORT, process.env.AUTODEV_FAKE_REPORT_TEXT || '', 'utf8');",
    'process.exit(Number(process.env.AUTODEV_FAKE_EXIT || 0));',
].join('\n') + '\n');

let pass = 0;
let fail = 0;
let infra = 0;
const failures = [];
const indeterminate = [];
const supervisors = [];

function check(label, ok, detail) {
    if (ok) pass++;
    else { fail++; failures.push(label); }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}

function indeterminateCase(label, why) {
    infra++;
    indeterminate.push(`${label} (${why})`);
    console.error(`infrastructure: ${label} produced no verdict (${why})`);
}

/**
 * The script as a subprocess. HOME is pinned under ROOT so the default ledger is never the real one.
 * `start` gets --dev, because the suite runs the checkout on purpose. Case 26 drives the refusal
 * without it, and an installed copy through `script`.
 */
function hw(args, env = {}, { dev = true, script = SCRIPT } = {}) {
    const argv = args[0] === 'start' && dev ? [...args, '--dev'] : args;
    const r = runBudgeted(process.execPath, [script, ...argv], {
        encoding: 'utf8',
        cwd: ROOT,
        env: { ...process.env, HOME, USERPROFILE: HOME, ...env },
        timeout: 20000,
        maxTimeout: 300000,
    });
    if (classify(r) === 'infrastructure') indeterminateCase('hw ' + args.slice(0, 2).join(' '), reason(r));
    let json = null;
    try { json = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* not every subcommand prints JSON */ }
    return { exit: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json, verdict: classify(r) === 'verdict' };
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };

/** Start a worker through the fake and remember its supervisor for cleanup. */
function startFake(code, { exit = 0, report = null, reportText = '', extraArgs = [], env = {} } = {}) {
    const log = path.join(ROOT, code, 'worker.log');
    const ledger = path.join(ROOT, code, 'ledger.json');
    const res = hw(['start', '--code', code, '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, ...extraArgs], {
        AUTODEV_FAKE_EXIT: String(exit), ...(report ? { AUTODEV_FAKE_REPORT: report, AUTODEV_FAKE_REPORT_TEXT: reportText } : {}), ...env,
    });
    const pid = res.json && res.json.ok ? res.json.value.supervisorPid : null;
    if (pid) supervisors.push(pid);
    return { res, log, ledger, pid, report: report || log.replace(/\.log$/, '.report.md') };
}

/**
 * Wait for the run to END. Returns { ending, text } where ending is
 * 'exit-line' | 'supervisor-dead' | 'timeout'. Only the third is not a verdict.
 */
function waitForEnd(log, pid) {
    const deadline = Date.now() + POLL_MS;
    for (;;) {
        let text = read(log);
        if (text !== null && /^CLAUDE_EXIT=-?\d+\s*$/m.test(text)) return { ending: 'exit-line', text };
        if (!pidAlive(pid)) {
            sleep(200);
            text = read(log);
            if (text !== null && /^CLAUDE_EXIT=-?\d+\s*$/m.test(text)) return { ending: 'exit-line', text };
            return { ending: 'supervisor-dead', text: text === null ? '' : text };
        }
        if (Date.now() > deadline) return { ending: 'timeout', text: text === null ? '' : text };
        sleep(100);
    }
}

/** Run a fake to completion; a timeout is INDETERMINATE and ends the case with null. */
function completeFake(label, code, opts) {
    const started = startFake(code, opts);
    if (!started.pid) {
        check(`${label}: start returned a supervisor pid`, false, started.res.stdout.slice(0, 200));
        return null;
    }
    const end = waitForEnd(started.log, started.pid);
    if (end.ending === 'timeout') {
        indeterminateCase(`${label}: the worker did not end within ${POLL_MS} ms`, 'supervisor still alive at the budget');
        return null;
    }
    return { ...started, ...end };
}

/**
 * Poll for `ms` and report whether the log ever appeared. A refused start
 * must spawn nothing, and the supervisor opens its log within its first
 * few hundred milliseconds, so a log that shows up during the poll is a
 * worker running behind a refusal.
 */
function logStaysAbsent(log, ms) {
    const deadline = Date.now() + ms;
    const t0 = Date.now();
    for (;;) {
        if (fs.existsSync(log)) return { absent: false, afterMs: Date.now() - t0 };
        if (Date.now() > deadline) return { absent: true, afterMs: null };
        sleep(100);
    }
}

/**
 * Every supervisor pid the logs under ROOT name, tracked unconditionally: the
 * fake prints its parent pid, which is the supervisor, so a supervisor that a
 * refused start spawned anyway is found here and killed in the finally block
 * even though start never printed it.
 */
function trackSupervisorsFromLogs(dir) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { trackSupervisorsFromLogs(full); continue; }
        if (!/\.log$/.test(e.name)) continue;
        const m = (read(full) || '').match(/^PPID=(\d+)$/m);
        if (m && !supervisors.includes(Number(m[1]))) supervisors.push(Number(m[1]));
    }
}

const lastExitLine = (text) => { const m = String(text).match(/CLAUDE_EXIT=(-?\d+)\s*$/); return m ? Number(m[1]) : null; };
const envKeysOf = (text) => { const m = String(text).match(/^ENVKEYS=(\[.*\])$/m); return m ? JSON.parse(m[1]) : null; };

function synthRun(code, { logText, reportText, pid = 1 }) {
    const dir = path.join(ROOT, 'synth ' + code + ' ' + Math.random().toString(36).slice(2, 8));
    const log = path.join(dir, 'w.log');
    const report = path.join(dir, 'w.report.md');
    const ledger = path.join(dir, 'ledger.json');
    if (logText !== null && logText !== undefined) write(log, logText);
    if (reportText !== null && reportText !== undefined) write(report, reportText);
    write(ledger, JSON.stringify({ version: 1, records: [{ code, pid, startedAt: '2026-01-01T00:00:00.000Z', log, report, promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' }] }, null, 2) + '\n');
    return { ledger, log, report };
}

try {
    // 18. The whole cycle sits under a directory whose name carries a space.
    check('18. the temp root carries a space, so every path below exercises quoting', /\s/.test(ROOT) && FAKE.includes(' '), ROOT);

    // 1. --help: instant, no side effect.
    {
        // The budget is the script's own CPU over the empty-node floor,
        // measured inside it (tooling/cpu-telemetry.js), so a loaded machine
        // cannot move it. No CPU record is indeterminate, never zero.
        const { value: res, cpu: c } = cpu.measure(() => hw(['--help']));
        const own = cpu.ownCpuMs(c);
        if (own.ms === null) {
            indeterminateCase('1. --help CPU', own.why);
            check('1. --help exits 0 and prints usage', res.exit === 0 && /Usage: node headless-worker\.js start/.test(res.stdout), `exit ${res.exit}`);
        } else {
            check('1. --help exits 0 within 2 s of CPU and prints usage', res.exit === 0 && own.ms < 2000 && /Usage: node headless-worker\.js start/.test(res.stdout), `exit ${res.exit}, ${Math.round(own.ms)} CPU ms over the node floor`);
        }
        const bare = hw([]);
        check('1. no subcommand prints usage and exits 0', bare.exit === 0 && /Usage:/.test(bare.stdout), `exit ${bare.exit}`);
        check('1. afterwards the default ledger path does not exist', !fs.existsSync(DEFAULT_LEDGER) && !fs.existsSync(path.dirname(DEFAULT_LEDGER)), DEFAULT_LEDGER);
        check('1. and the temp root holds only the fixtures', fs.readdirSync(ROOT).sort().join(',') === ['fake claude.js', 'home', 'prompt.md'].join(','), fs.readdirSync(ROOT).join(','));
    }

    // 2 and 3. start --dry-run.
    {
        const dir = path.join(ROOT, 'dry run');
        const log = path.join(dir, 'w.log');
        const ledger = path.join(dir, 'ledger.json');
        const res = hw(['start', '--code', 'DRY', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run', '--model', 'a-model-id'],
            { CANARY_VALUE_FOR_THE_SUITE: 'canary-value-must-not-print', CLAUDECODE: '1' });
        const v = res.json && res.json.ok ? res.json.value : null;
        const argv = v ? v.argv : [];
        const promptArg = argv[argv.indexOf('-p') + 1] || '';
        check('2. dry-run exits 0 with ok:true', res.exit === 0 && !!v, res.stdout.slice(0, 200));
        check('2. argv carries -p, the prompt text, --permission-mode dontAsk, --output-format stream-json and --verbose',
            argv.includes('-p') && promptArg.includes('Read the brief in brief.md')
            && argv[argv.indexOf('--permission-mode') + 1] === 'dontAsk'
            && argv[argv.indexOf('--output-format') + 1] === 'stream-json' && argv.includes('--verbose'),
            JSON.stringify(argv).slice(0, 200));
        check('2. --model given puts --model <id> in argv', argv[argv.indexOf('--model') + 1] === 'a-model-id');
        check('2. env KEYS name AUTODEV_HEADLESS and AUTODEV_WORKER_CODE, and CLAUDECODE is on the deleted list',
            !!v && v.envSet.includes('AUTODEV_HEADLESS') && v.envSet.includes('AUTODEV_WORKER_CODE') && v.envDeleted.includes('CLAUDECODE'),
            v ? JSON.stringify([v.envSet, v.envDeleted]) : '');
        check('2. no env VALUE reaches the output', !res.stdout.includes('canary-value-must-not-print'));
        check('2. afterwards no log, no ledger, no report and no directory exist', !fs.existsSync(dir) && !fs.existsSync(ledger) && !fs.existsSync(DEFAULT_LEDGER), dir);
        check('3. the HEADLESS_NOTE sentence is appended to the prompt argument',
            promptArg.endsWith(HEADLESS_NOTE + '\n') && /FOREGROUND/.test(HEADLESS_NOTE), promptArg.slice(-80));
        // `[measured 2026-10-29]` five briefs asked headless workers for a push and a pull request the sandbox refuses.
        check('3b. the HEADLESS_NOTE hands push, pull request and merge to the coordinator, even when the brief asks',
            /coordinator's steps even when the brief asks/.test(HEADLESS_NOTE) && /gated commit and put its head SHA and gate receipt in the report/.test(HEADLESS_NOTE));
        // `[measured 2026-11-09]` three product PRs passed a full gate and then took 22 findings from a later review.
        check('3c. the HEADLESS_NOTE orders the review before the one full gate',
            /When the brief changes code/.test(HEADLESS_NOTE) && /own tests with a planted defect, independent review/.test(HEADLESS_NOTE) && /then the repository's one merge-bar gate/.test(HEADLESS_NOTE) && /only reason for a further gate/.test(HEADLESS_NOTE));
        const channels = fs.readFileSync(path.resolve(__dirname, '..', 'plugins/autodev-core/skills/brain/references/dispatch-channels.md'), 'utf8');
        check('3d. the dispatch doc states the same order', /own tests with a planted defect, independent review/.test(channels) && /only reason for a further gate/.test(channels));
        const noModel = hw(['start', '--code', 'DRY', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run']);
        check('2. --model unset means no --model flag at all', noModel.json && !noModel.json.value.argv.includes('--model'));
        check('2. --plugin-dir unset means no --plugin-dir flag at all', noModel.json && !noModel.json.value.argv.includes('--plugin-dir'));
        // --phase (phase-tag.js): set in the worker env and the record, never inherited, never guessed.
        check('2. no --phase: the dry run reports untagged and AUTODEV_PHASE is not set',
            noModel.json && noModel.json.value.phase === 'untagged' && !noModel.json.value.envSet.includes('AUTODEV_PHASE'),
            noModel.json && JSON.stringify([noModel.json.value.phase, noModel.json.value.envSet]));
        const phased = hw(['start', '--code', 'DRY', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run', '--phase', 'verify']);
        check('2. --phase verify reaches the env set and the dry run',
            phased.json && phased.json.ok && phased.json.value.phase === 'verify' && phased.json.value.envSet.includes('AUTODEV_PHASE'),
            phased.stdout.slice(0, 200));
        const inherited = hw(['start', '--code', 'DRY', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run'],
            { AUTODEV_PHASE: 'review' });
        check('2. a launcher\'s own AUTODEV_PHASE does not reach a worker started without --phase',
            inherited.json && inherited.json.ok && !inherited.json.value.envNames.includes('AUTODEV_PHASE') && inherited.json.value.phase === 'untagged',
            inherited.json && JSON.stringify([inherited.json.value.phase, inherited.json.value.envNames.includes('AUTODEV_PHASE')]));
        const { buildEnv } = require(SCRIPT);
        check('2. buildEnv with phase review sets exactly that value',
            buildEnv({ AUTODEV_PHASE: 'build' }, { code: 'X', configDir: null, phase: 'review' }).env.AUTODEV_PHASE === 'review');
        for (const bad of ['Build', 'ship', 'untagged']) {
            const r = hw(['start', '--code', 'DRY', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run', '--phase', bad]);
            check(`2. --phase ${bad} is refused with code usage, never run as build`,
                r.exit === 1 && r.json && r.json.error.code === 'usage' && /--phase must be one of/.test(r.json.error.message), r.stdout.slice(0, 160));
        }
        // A frontier run pins its plugins per task: the flag must reach claude, and a missing tree must stop the start.
        const pinned = hw(['start', '--code', 'DRY', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run', '--plugin-dir', ROOT]);
        const pArgv = pinned.json && pinned.json.ok ? pinned.json.value.argv : [];
        check('2. --plugin-dir <dir> reaches argv as --plugin-dir <resolved dir>', pArgv[pArgv.indexOf('--plugin-dir') + 1] === path.resolve(ROOT), JSON.stringify(pArgv).slice(0, 200));
        const noPin = hw(['start', '--code', 'DRY', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run', '--plugin-dir', path.join(ROOT, 'no such plugins')]);
        check('2. a --plugin-dir that is not a directory is refused as plugin-dir-missing',
            noPin.exit === 1 && noPin.json && noPin.json.error.code === 'plugin-dir-missing', noPin.stdout.slice(0, 160));
        const badCode = hw(['start', '--code', 'bad code!', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run']);
        check('a code outside the pattern is refused with code usage', badCode.exit === 1 && badCode.json && badCode.json.error.code === 'usage', badCode.stdout.slice(0, 120));
        // --prompt-file omitted: resolving '' is the cwd, a directory, so this used to read as an EISDIR under code internal.
        const noPrompt = hw(['start', '--code', 'NOPROMPT', '--log', log, '--claude-bin', FAKE, '--ledger', ledger]);
        check('2. --prompt-file omitted is refused with code usage naming the flag, not internal',
            noPrompt.exit === 1 && noPrompt.json && noPrompt.json.error.code === 'usage' && /--prompt-file/.test(noPrompt.json.error.message), noPrompt.stdout.slice(0, 160));
        check('2. and it spawned nothing: no log, no ledger', !fs.existsSync(log) && !fs.existsSync(ledger));
    }

    // 4, 7, 8 (omitted), 9, 13: one real run through the fake, exit 0, with a planted report.
    const t4 = completeFake('4', 'T4', { exit: 0, report: path.join(ROOT, 'T4', 'worker.report.md'), reportText: 'work notes\nRESULT T4 done: the fake finished its brief.\n', env: { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: path.join(ROOT, 'inherited config') } });
    if (t4) {
        check('4. the log ends with CLAUDE_EXIT=0', t4.ending === 'exit-line' && lastExitLine(t4.text) === 0, `${t4.ending}; tail ${JSON.stringify(t4.text.slice(-40))}`);
        check('4. the log carries the stdout line and the stderr line', t4.text.includes('FAKE-STDOUT-LINE') && t4.text.includes('FAKE-STDERR-LINE'));
        check('4. start returned before the worker ended (the record says running, the supervisor pid is numeric)',
            t4.res.json.value.record.state === 'running' && Number.isInteger(t4.pid));
        const keys = envKeysOf(t4.text) || [];
        check('7. CLAUDECODE and CLAUDE_CODE_ENTRYPOINT are ABSENT from the child env although the parent set them',
            keys.length > 0 && !keys.includes('CLAUDECODE') && !keys.includes('CLAUDE_CODE_ENTRYPOINT'), `${keys.length} keys`);
        check('7. AUTODEV_HEADLESS and AUTODEV_WORKER_CODE are present in the child env',
            keys.includes('AUTODEV_HEADLESS') && keys.includes('AUTODEV_WORKER_CODE'));
        check('8. --config-dir omitted: CLAUDE_CONFIG_DIR is absent from the child env although the parent carried one', !keys.includes('CLAUDE_CONFIG_DIR'));
        const argvLine = (t4.text.match(/^ARGV=(\[.*\])$/m) || [])[1];
        const argv = argvLine ? JSON.parse(argvLine) : [];
        check('4. the fake received the argv the script builds, through a real spawn',
            argv[0] === '-p' && argv[1].includes(HEADLESS_NOTE) && argv.includes('stream-json') && argv.includes('--verbose'), argvLine ? argvLine.slice(0, 80) : 'no ARGV line');
        check('4. the ledger record carries the supervisor pid and the fields of the contract',
            ['code', 'pid', 'startedAt', 'log', 'report', 'promptFile', 'configDir', 'model', 'permissionMode', 'state'].every((k) => k in t4.res.json.value.record)
            && t4.res.json.value.record.pid === t4.pid && t4.res.json.value.record.permissionMode === 'dontAsk');

        // 13. status --json after the run.
        const st = hw(['status', '--ledger', t4.ledger, '--json']);
        const rec = st.json && st.json.ok ? st.json.value.records.find((r) => r.code === 'T4') : null;
        check('13. status --json reports process exited, exit 0, result done, the sentence, unsettled',
            !!rec && rec.process === 'exited' && rec.exit === 0 && rec.result === 'done' && rec.settled === false
            && rec.sentence === 'the fake finished its brief.' && rec.reportExists === true, JSON.stringify(rec));
        check('13. status --json exits 0 and names the ledger and count in its population line',
            st.exit === 0 && st.json.value.population.includes(t4.ledger) && /1 record/.test(st.json.value.population), st.json ? st.json.value.population : '');
        const human = hw(['status', '--ledger', t4.ledger]);
        check('13. status without --json prints both axes on one line per record',
            human.exit === 0 && /T4 pid=\d+ process=exited exit=0 result=done settled=false/.test(human.stdout), human.stdout.slice(0, 160));

        // 9. settle.
        const settled = hw(['settle', '--code', 'T4', '--ledger', t4.ledger]);
        const sv = settled.json && settled.json.ok ? settled.json.value : null;
        check('9. settle returns ok, state done, the sentence and exit 0',
            settled.exit === 0 && !!sv && sv.state === 'done' && sv.sentence === 'the fake finished its brief.' && sv.exit === 0 && typeof sv.settledAt === 'string', settled.stdout.slice(0, 200));
        const after = JSON.parse(read(t4.ledger));
        check('9. the record is marked settled in the ledger', after.records[0].state === 'settled' && after.records[0].result === 'done');
        const again = hw(['settle', '--code', 'T4', '--ledger', t4.ledger]);
        check('9. a second settle finds no unsettled record', again.exit === 1 && again.json.error.code === 'unknown-code');
        const st2 = hw(['status', '--ledger', t4.ledger, '--json']);
        check('13. after settle, status shows settled true while process and result are unchanged',
            st2.json.value.records[0].settled === true && st2.json.value.records[0].process === 'exited' && st2.json.value.records[0].result === 'done');

        // 10. settle with the exit line stripped from THAT run's log, and the control on the real log.
        const stripped = t4.text.replace(/\nCLAUDE_EXIT=-?\d+\s*$/, '\n');
        check('10. control: the stripped log really lacks the exit line while the real one has it',
            !/CLAUDE_EXIT=/.test(stripped) && /CLAUDE_EXIT=0/.test(t4.text));
        const s10 = synthRun('T4', { logText: stripped, reportText: read(t4.report) });
        const notExited = hw(['settle', '--code', 'T4', '--ledger', s10.ledger]);
        check('10. settle while the log has no CLAUDE_EXIT exits 1 with code not-exited',
            notExited.exit === 1 && notExited.json && notExited.json.error.code === 'not-exited', notExited.stdout.slice(0, 160));
        const s10b = synthRun('T4', { logText: t4.text, reportText: read(t4.report) });
        const ok10 = hw(['settle', '--code', 'T4', '--ledger', s10b.ledger]);
        check('10. control: the same report settles once the log from the real run, with its exit line, is used',
            ok10.exit === 0 && ok10.json && ok10.json.ok && ok10.json.value.exit === 0, ok10.stdout.slice(0, 160));
    }

    // 5. exit code 7.
    const t5 = completeFake('5', 'T5', { exit: 7 });
    if (t5) {
        check('5. the log ends with CLAUDE_EXIT=7', t5.ending === 'exit-line' && lastExitLine(t5.text) === 7, `${t5.ending}; tail ${JSON.stringify(t5.text.slice(-40))}`);
        check('5. the report file does not exist when the fake wrote none, and status says result none',
            !fs.existsSync(t5.report) && hw(['status', '--ledger', t5.ledger, '--json']).json.value.records[0].result === 'none');
    }

    // 6. a binary that does not exist.
    {
        // startFake pins --claude-bin to the fake; this case needs a missing one, so it is driven directly.
        const missing = path.join(ROOT, 'no such dir', 'no-such-claude.exe');
        const log = path.join(ROOT, 'T6', 'worker.log');
        const ledger = path.join(ROOT, 'T6', 'ledger.json');
        const res = hw(['start', '--code', 'T6', '--prompt-file', PROMPT, '--log', log, '--claude-bin', missing, '--ledger', ledger]);
        const pid = res.json && res.json.ok ? res.json.value.supervisorPid : null;
        if (pid) supervisors.push(pid);
        if (!pid) check('6. start with a missing binary still returns a supervisor pid', false, res.stdout.slice(0, 200));
        else {
            const end = waitForEnd(log, pid);
            if (end.ending === 'timeout') indeterminateCase('6. the supervisor did not end', 'still alive at the budget');
            else {
                check('6. the log ends with CLAUDE_SPAWN_ERROR= then CLAUDE_EXIT=-1, so a poller is never stranded',
                    /CLAUDE_SPAWN_ERROR=\w+\nCLAUDE_EXIT=-1\s*$/.test(end.text), `${end.ending}; ${JSON.stringify(end.text.slice(-60))}`);
                const st = hw(['status', '--ledger', ledger, '--json']);
                check('6. status reads it as process exited with exit -1', st.json.value.records[0].process === 'exited' && st.json.value.records[0].exit === -1);
            }
        }
    }

    // 8. --config-dir given: present in the child, basename only in the ledger.
    {
        const cfg = path.join(ROOT, 'config dirs', 'worker-config');
        fs.mkdirSync(cfg, { recursive: true });
        const t8 = completeFake('8', 'T8', { extraArgs: ['--config-dir', cfg] });
        if (t8) {
            const keys = envKeysOf(t8.text) || [];
            check('8. --config-dir given: CLAUDE_CONFIG_DIR is present in the child env', keys.includes('CLAUDE_CONFIG_DIR'));
            const rec = JSON.parse(read(t8.ledger)).records[0];
            check('8. the ledger records only the basename of the config dir', rec.configDir === 'worker-config' && !rec.configDir.includes(path.sep), rec.configDir);
        }
    }

    // 11. a report with no RESULT line.
    {
        const s = synthRun('T11', { logText: 'noise\nCLAUDE_EXIT=0\n', reportText: 'notes only, no result line\n' });
        const r = hw(['settle', '--code', 'T11', '--ledger', s.ledger]);
        check('11. settle with a report that has no RESULT line exits 1 with code no-result', r.exit === 1 && r.json && r.json.error.code === 'no-result', r.stdout.slice(0, 160));
        const s2 = synthRun('T11', { logText: 'CLAUDE_EXIT=0\n', reportText: null });
        const r2 = hw(['settle', '--code', 'T11', '--ledger', s2.ledger]);
        check('11. settle with no report file at all is also no-result', r2.exit === 1 && r2.json && r2.json.error.code === 'no-result');
    }

    // 12. RESULT parsing.
    {
        const cases = [
            ['stopped', 'RESULT T12 stopped: blocked on a login.\n', 'stopped', 'blocked on a login.'],
            ['failed', 'RESULT T12 failed: the gate went red.\n', 'failed', 'the gate went red.'],
            ['last wins', 'RESULT T12 failed: first attempt.\nmore notes\nRESULT T12 done: second attempt landed.\n', 'done', 'second attempt landed.'],
        ];
        for (const [label, text, state, sentence] of cases) {
            const s = synthRun('T12', { logText: 'CLAUDE_EXIT=0\n', reportText: 'header\n' + text });
            const r = hw(['settle', '--code', 'T12', '--ledger', s.ledger]);
            check(`12. RESULT ${label} parses`, r.exit === 0 && r.json && r.json.ok && r.json.value.state === state && r.json.value.sentence === sentence, r.stdout.slice(0, 160));
        }
        const other = synthRun('T12', { logText: 'CLAUDE_EXIT=0\n', reportText: 'RESULT T12-OTHER done: a different worker.\nRESULT OTHER done: another one.\n' });
        const r = hw(['settle', '--code', 'T12', '--ledger', other.ledger]);
        check('12. known negative: a RESULT line naming a DIFFERENT code is ignored, so settle refuses no-result',
            r.exit === 1 && r.json && r.json.error.code === 'no-result', r.stdout.slice(0, 160));
        const noSentence = synthRun('T12', { logText: 'CLAUDE_EXIT=0\n', reportText: 'RESULT T12 done:\n' });
        const r3 = hw(['settle', '--code', 'T12', '--ledger', noSentence.ledger]);
        check('12. a RESULT line with no sentence does not parse', r3.exit === 1 && r3.json && r3.json.error.code === 'no-result');
    }

    // 13. liveness: synthetic records and the classifier.
    {
        const dead = runBudgeted(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 20000 });
        const deadPid = dead.pid;
        const dir = path.join(ROOT, 'liveness');
        const ledger = path.join(dir, 'ledger.json');
        // startedAt is NOW for the live records: a record started before this boot is unknown whatever its pid says.
        const boot = Date.now() - os.uptime() * 1000;
        const mk = (code, pid, startedAt = new Date().toISOString()) => ({ code, pid, startedAt, log: path.join(dir, code + '.log'), report: path.join(dir, code + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' });
        write(ledger, JSON.stringify({ version: 1, records: [mk('ALIVE', process.pid), mk('DEAD', deadPid), mk('PREBOOT', process.pid, new Date(boot - 3600 * 1000).toISOString())] }, null, 2) + '\n');
        const st = hw(['status', '--ledger', ledger, '--json']);
        const byCode = Object.fromEntries((st.json ? st.json.value.records : []).map((r) => [r.code, r]));
        const expectedProcess = require(SCRIPT).pidImage(process.pid) === null ? 'unknown' : 'running';
        check('13. a live record reports running only when its image is readable', byCode.ALIVE && byCode.ALIVE.process === expectedProcess && byCode.ALIVE.exit === null, JSON.stringify(byCode.ALIVE));
        check('13. a record whose pid came from an exited child reports process unknown (no exit line, pid gone)',
            classify(dead) === 'verdict' && byCode.DEAD && byCode.DEAD.process === 'unknown', JSON.stringify(byCode.DEAD));
        check('13. a record started an hour BEFORE this boot reports process unknown although its pid (this suite) is alive',
            byCode.PREBOOT && byCode.PREBOOT.process === 'unknown' && byCode.ALIVE && byCode.ALIVE.process === expectedProcess, JSON.stringify(byCode.PREBOOT));
        check('13. all report result none with no report file', byCode.ALIVE && byCode.ALIVE.result === 'none' && byCode.DEAD.result === 'none' && byCode.PREBOOT.result === 'none');
        const one = hw(['status', '--ledger', ledger, '--code', 'DEAD', '--json']);
        check('13. status --code narrows to that code and says so in the population line',
            one.json && one.json.value.records.length === 1 && /3 record\(s\), 1 for DEAD/.test(one.json.value.population), one.json ? one.json.value.population : '');
        const self = hw(['selftest']);
        const c = self.json && self.json.ok ? self.json.value.cases : {};
        check('13. the classifier reads ESRCH as dead and EPERM as ALIVE', self.exit === 0 && c.ESRCH === 'dead' && c.EPERM === 'alive' && c.esrch === 'dead' && c.eperm === 'alive', JSON.stringify(c));
    }

    // 14. status over a missing ledger and over an empty one.
    {
        const missing = hw(['status', '--ledger', path.join(ROOT, 'absent', 'ledger.json')]);
        check('14. status over a missing ledger prints could not read and exits 0', missing.exit === 0 && /^could not read /.test(missing.stdout) && !/0 record/.test(missing.stdout), missing.stdout.slice(0, 120));
        const emptyLedger = path.join(ROOT, 'empty', 'ledger.json');
        write(emptyLedger, '{"version":1,"records":[]}\n');
        const empty = hw(['status', '--ledger', emptyLedger]);
        check('14. status over an empty ledger prints a 0-record population line and exits 0', empty.exit === 0 && /: 0 record\(s\)/.test(empty.stdout) && !/could not read/.test(empty.stdout), empty.stdout.slice(0, 120));
        check('14. the two outputs differ', missing.stdout !== empty.stdout);
        const garbage = path.join(ROOT, 'garbage', 'ledger.json');
        write(garbage, '{not json\n');
        const g = hw(['status', '--ledger', garbage, '--json']);
        check('14. an unparseable ledger is could not read, never 0 records', g.exit === 0 && g.json && g.json.value.readable === false && /could not read/.test(g.json.value.population));
    }

    // 15. a prompt over the cap.
    {
        const long = path.join(ROOT, 'long', 'prompt.md');
        write(long, 'x'.repeat(PROMPT_MAX + 1) + '\n');
        const log = path.join(ROOT, 'long', 'w.log');
        const ledger = path.join(ROOT, 'long', 'ledger.json');
        const r = hw(['start', '--code', 'T15', '--prompt-file', long, '--log', log, '--claude-bin', FAKE, '--ledger', ledger]);
        check('15. a prompt of 8001 characters exits 1 with code prompt-too-long', r.exit === 1 && r.json && r.json.error.code === 'prompt-too-long' && /pointer prompt/.test(r.json.error.message), r.stdout.slice(0, 160));
        check('15. nothing was spawned: no log and no ledger record', !fs.existsSync(log) && !fs.existsSync(ledger));
    }

    // 16. the same code twice while unsettled.
    {
        const first = startFake('T16', { exit: 0 });
        check('16. the first start is accepted', first.res.exit === 0 && !!first.pid);
        const secondLog = path.join(ROOT, 'T16', 'second.log');
        const second = hw(['start', '--code', 'T16', '--prompt-file', PROMPT, '--log', secondLog, '--claude-bin', FAKE, '--ledger', first.ledger]);
        check('16. the second start with the same unsettled code exits 1 with code-active', second.exit === 1 && second.json && second.json.error.code === 'code-active', second.stdout.slice(0, 160));
        check('16. the ledger still holds exactly one T16 record', JSON.parse(read(first.ledger)).records.filter((r) => r.code === 'T16').length === 1);
        const absent16 = logStaysAbsent(secondLog, 2000);
        check('16. the refused start spawned nothing: its log does not exist and stays absent for 2 s',
            absent16.absent, absent16.absent ? '' : `the log appeared ${absent16.afterMs} ms after the refusal, so a worker runs untracked`);
        if (first.pid) waitForEnd(first.log, first.pid);
        // A mkdir under ~/.claude is refused in the worker's mode, so the supervisor makes its scratch dir.
        check('16. the supervisor created the scratch dir <report dir>/<code> for the worker',
            fs.existsSync(path.join(path.dirname(first.report), 'T16')) && fs.statSync(path.join(path.dirname(first.report), 'T16')).isDirectory());
    }

    // 17. ten rapid starts: tmp+rename, never a truncating write.
    {
        const dir = path.join(ROOT, 'ten rapid');
        const ledger = path.join(dir, 'ledger.json');
        const pin = ledger + '.pin';
        const ident = (file) => { try { const s = fs.statSync(file, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return null; } };
        let ok = true;
        let identityChanged = 0;
        let inoUnsupported = false;
        let pinUnsupported = null;
        const details = [];
        const runs = [];
        for (let i = 0; i < 10; i++) {
            // PIN THE OLD FILE BEFORE THE START, or the comparison below reads
            // a reused inode number as "not replaced". A start writes the
            // ledger twice (reserve, then fill in the pid), and each write
            // renames a fresh .tmp over it. The first rename frees the old
            // inode, and ext4 hands a just-freed number to the next file it
            // creates, so the second .tmp can be born with the number the
            // ledger started with. [measured 2026-09-21] every ubuntu CI run
            // from 94a32b3 to 43cfd21 failed here, 9 of 10 (once 8), while
            // windows and macos passed on the same commits. A second hard link
            // keeps the old inode allocated, so its number cannot come back
            // while we compare. A truncating write is still caught: it writes
            // through the very inode the pin holds, so the two stay equal.
            const before = ident(ledger);
            let pinned = false;
            if (before) {
                try { fs.linkSync(ledger, pin); pinned = true; } catch (e) { pinUnsupported = e.code || e.message; }
            }
            const code = `RAPID-${i}`;
            const r = hw(['start', '--code', code, '--prompt-file', PROMPT, '--log', path.join(dir, code + '.log'), '--claude-bin', FAKE, '--ledger', ledger]);
            const pid = r.json && r.json.ok ? r.json.value.supervisorPid : null;
            if (pid) { supervisors.push(pid); runs.push({ log: path.join(dir, code + '.log'), pid }); }
            const after = ident(ledger);
            const old = pinned ? ident(pin) : before;
            if (pinned) fs.unlinkSync(pin);
            if (after && /:0$/.test(after)) inoUnsupported = true;
            if (old !== after) identityChanged++;
            let count = -1;
            try { count = JSON.parse(read(ledger)).records.length; } catch { count = -1; }
            const tmpLeft = fs.existsSync(ledger + '.tmp');
            const lockLeft = fs.existsSync(ledger + '.lock');
            if (r.exit !== 0 || tmpLeft || lockLeft || count !== i + 1) { ok = false; details.push(`#${i}: exit ${r.exit} tmp ${tmpLeft} lock ${lockLeft} count ${count}`); }
        }
        check('17. after each of ten rapid starts no .tmp and no .lock remain and the ledger parses with the expected count', ok, details.join(' | ') || `10 starts, ${JSON.parse(read(ledger)).records.length} records`);
        if (inoUnsupported) indeterminateCase('17. the ledger file was REPLACED on every write', 'this filesystem reports inode 0, so file identity cannot be observed');
        else if (pinUnsupported) indeterminateCase('17. the ledger file was REPLACED on every write', `a hard link to pin the old inode failed (${pinUnsupported}), and without one a reused inode number reads as no change`);
        else check('17. the ledger file was REPLACED on every write (its identity changed), never truncated in place', identityChanged === 10, `${identityChanged} of 10 writes changed the file identity`);
        for (const run of runs) waitForEnd(run.log, run.pid);

        // The lock itself. A FRESH lock held by another writer makes a start
        // wait its budget and refuse, writing nothing; a STALE one (its holder
        // died) is removed and the write proceeds.
        const lock = ledger + '.lock';
        const before = read(ledger);
        write(lock, '');
        const t0 = Date.now();
        const lockedLog = path.join(dir, 'locked.log');
        const held = hw(['start', '--code', 'LOCKED', '--prompt-file', PROMPT, '--log', lockedLog, '--claude-bin', FAKE, '--ledger', ledger]);
        const waited = Date.now() - t0;
        if (held.json && held.json.ok) supervisors.push(held.json.value.supervisorPid);
        check('17. a fresh lock held by another writer makes start wait and refuse with ledger-locked, and the ledger is untouched',
            held.exit === 1 && held.json && held.json.error.code === 'ledger-locked' && waited >= 4000 && read(ledger) === before && fs.existsSync(lock),
            `exit ${held.exit} after ${waited} ms, ${held.stdout.slice(0, 80)}`);
        const absentLocked = logStaysAbsent(lockedLog, 2000);
        check('17. the refused start spawned nothing: its log does not exist and stays absent for 2 s',
            absentLocked.absent, absentLocked.absent ? '' : `the log appeared ${absentLocked.afterMs} ms after the refusal, so a worker runs untracked`);
        const stale = new Date(Date.now() - 10 * 60 * 1000);
        fs.utimesSync(lock, stale, stale);
        const freed = hw(['start', '--code', 'STALE', '--prompt-file', PROMPT, '--log', path.join(dir, 'stale.log'), '--claude-bin', FAKE, '--ledger', ledger]);
        const stalePid = freed.json && freed.json.ok ? freed.json.value.supervisorPid : null;
        if (stalePid) supervisors.push(stalePid);
        check('17. a stale lock is removed and the start proceeds, leaving no lock behind',
            freed.exit === 0 && !!stalePid && !fs.existsSync(lock) && JSON.parse(read(ledger)).records.some((r) => r.code === 'STALE'),
            `exit ${freed.exit}, lock left ${fs.existsSync(lock)}`);
        if (stalePid) waitForEnd(path.join(dir, 'stale.log'), stalePid);
    }

    // 19. Retention: a locked write prunes settled records older than 7 days and keeps younger ones.
    {
        const dir = path.join(ROOT, 'retention');
        const ledger = path.join(dir, 'ledger.json');
        const day = 24 * 3600 * 1000;
        const settledRec = (code, ageMs) => ({ code, pid: 1, startedAt: new Date(Date.now() - ageMs - 60000).toISOString(), log: path.join(dir, code + '.log'), report: path.join(dir, code + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'settled', result: 'done', sentence: 'old.', exit: 0, settledAt: new Date(Date.now() - ageMs).toISOString() });
        const live = { code: 'T19', pid: 1, startedAt: new Date().toISOString(), log: path.join(dir, 'T19.log'), report: path.join(dir, 'T19.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' };
        write(live.log, 'CLAUDE_EXIT=0\n');
        write(live.report, 'RESULT T19 done: settled to trigger a write.\n');
        write(ledger, JSON.stringify({ version: 1, records: [settledRec('OLD8', 8 * day), settledRec('YOUNG6', 6 * day), live] }, null, 2) + '\n');
        const before = hw(['status', '--ledger', ledger, '--json']);
        check('19. control: before any write the ledger reads all three records', before.json && before.json.value.recordsRead === 3, before.json ? String(before.json.value.recordsRead) : '');
        const r = hw(['settle', '--code', 'T19', '--ledger', ledger]);
        const codes = JSON.parse(read(ledger)).records.map((x) => x.code).sort();
        check('19. a settle (a locked write) prunes the 8-day-old settled record and keeps the 6-day-old one',
            r.exit === 0 && codes.join(',') === ['T19', 'YOUNG6'].join(','), `exit ${r.exit}, records ${codes.join(',')}`);
    }

    // ------------------------------------------------------------ 20. a bare name on Windows
    // spawn() without a shell finds only .exe on PATH, and the npm global install
    // puts a .cmd shim there. Pure over an injected exists(), so it runs on every
    // platform and never spawns.
    {
        const { resolveClaudeBin } = require(SCRIPT);
        const exeDir = path.join(ROOT, 'bin exe');
        const shimDir = path.join(ROOT, 'npm shim');
        const bareDir = path.join(ROOT, 'nothing here');
        const present = new Set([
            path.join(exeDir, 'claude.exe'),
            path.join(shimDir, 'claude.cmd'),
            path.join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
        ]);
        const exists = (p) => present.has(p);
        const win = (pathEnv) => resolveClaudeBin('claude', { platform: 'win32', pathEnv, exists });
        check('20. a bare name resolves to <dir>/claude.exe when a PATH entry has it', win([bareDir, exeDir].join(path.delimiter)) === path.join(exeDir, 'claude.exe'), win([bareDir, exeDir].join(path.delimiter)));
        check('20. a PATH entry holding only the npm claude.cmd shim resolves to the .exe under its node_modules',
            win([bareDir, shimDir].join(path.delimiter)) === path.join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'), win([bareDir, shimDir].join(path.delimiter)));
        check('20. the first PATH entry that resolves wins', win([shimDir, exeDir].join(path.delimiter)) === path.join(shimDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
        check('20. no candidate on PATH leaves the bare name unchanged, so the spawn error still reaches the log', win(bareDir) === 'claude', win(bareDir));
        const withSep = path.join(exeDir, 'claude');
        check('20. a name with a separator or an extension is never rewritten',
            resolveClaudeBin(withSep, { platform: 'win32', pathEnv: exeDir, exists }) === withSep
            && resolveClaudeBin('claude.cmd', { platform: 'win32', pathEnv: shimDir, exists }) === 'claude.cmd');
        check('20. on a non-Windows platform the name passes through untouched', resolveClaudeBin('claude', { platform: 'linux', pathEnv: exeDir, exists }) === 'claude');
    }

    // ------------------------------------------------------------ 21. --config-dir must name a directory that exists
    // `[measured 2026-09-21]` `--config-dir .claude-b` resolved against the
    // launcher's cwd, named nothing, and the worker died in 1 s with "Not
    // logged in". hw() runs with cwd ROOT and HOME pinned under ROOT, so a name
    // that exists under HOME and not under ROOT tells the two bases apart.
    {
        const dir = path.join(ROOT, 'T21');
        const name = 'cfg-b';
        fs.mkdirSync(path.join(HOME, name), { recursive: true });
        check('21. control: the name exists as a directory under HOME and not under the launcher cwd',
            fs.statSync(path.join(HOME, name)).isDirectory() && !fs.existsSync(path.join(ROOT, name)));
        const tryStart = (code, cfg, extra = []) => {
            const log = path.join(dir, code + '.log');
            const ledger = path.join(dir, code + '-ledger.json');
            const r = hw(['start', '--code', code, '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--config-dir', cfg, ...extra]);
            if (r.json && r.json.ok && r.json.value.supervisorPid) supervisors.push(r.json.value.supervisorPid);
            return { r, log, ledger, err: r.json && !r.json.ok ? r.json.error : { code: null, message: '' } };
        };

        const missing = path.join(ROOT, 'no such config');
        const m = tryStart('T21M', missing);
        check('21. a missing absolute --config-dir exits 1 with config-dir-missing, one line naming the resolved path and saying it does not exist',
            m.r.exit === 1 && m.err.code === 'config-dir-missing' && m.err.message.includes(missing)
            && /does not exist/.test(m.err.message) && !/\n/.test(m.err.message), m.r.stdout.slice(0, 200));
        const absentM = logStaysAbsent(m.log, 2000);
        check('21. and it recorded nothing and spawned nothing: no ledger, and the log stays absent for 2 s',
            !fs.existsSync(m.ledger) && absentM.absent, absentM.absent ? '' : `the log appeared ${absentM.afterMs} ms after the refusal`);

        const rel = tryStart('T21R', name);
        check('21. a bare relative name is refused with config-dir-relative, naming the ~/ spelling and the home path it would mean',
            rel.r.exit === 1 && rel.err.code === 'config-dir-relative' && rel.err.message.includes(`~/${name}`)
            && rel.err.message.includes(path.join(HOME, name)), rel.r.stdout.slice(0, 200));
        check('21. and it recorded nothing and spawned nothing', !fs.existsSync(rel.ledger) && !fs.existsSync(rel.log));

        const tilde = tryStart('T21T', `~/${name}`, ['--dry-run']);
        check('21. ~/<name> expands to the home directory, not the launcher cwd',
            tilde.r.exit === 0 && tilde.r.json.value.configDir === path.join(HOME, name) && tilde.r.json.value.envSet.includes('CLAUDE_CONFIG_DIR'),
            tilde.r.json && tilde.r.json.ok ? tilde.r.json.value.configDir : tilde.r.stdout.slice(0, 200));
        const bare = tryStart('T21H', '~', ['--dry-run']);
        check('21. a lone ~ is the home directory itself', bare.r.exit === 0 && bare.r.json.value.configDir === HOME,
            bare.r.json && bare.r.json.ok ? bare.r.json.value.configDir : bare.r.stdout.slice(0, 200));

        const tildeMissing = tryStart('T21N', '~/no-such-cfg');
        check('21. ~/<name> that does not exist is refused naming the expanded home path',
            tildeMissing.r.exit === 1 && tildeMissing.err.code === 'config-dir-missing' && tildeMissing.err.message.includes(path.join(HOME, 'no-such-cfg'))
            && !fs.existsSync(tildeMissing.ledger), tildeMissing.r.stdout.slice(0, 200));

        const file = path.join(dir, 'a file not a dir');
        write(file, 'x\n');
        const f = tryStart('T21F', file);
        check('21. a --config-dir that is a file is refused with config-dir-unusable, not a directory',
            f.r.exit === 1 && f.err.code === 'config-dir-unusable' && /not a directory/.test(f.err.message) && !fs.existsSync(f.ledger), f.r.stdout.slice(0, 200));

        const dryMissing = tryStart('T21D', missing, ['--dry-run']);
        check('21. --dry-run refuses a missing --config-dir too, so the preview matches the real start',
            dryMissing.r.exit === 1 && dryMissing.err.code === 'config-dir-missing', dryMissing.r.stdout.slice(0, 200));
    }

    // ------------------------------------------------------------ 22. --effort reaches claude, the supervisor and the ledger
    // The levels are the ones `claude --help` printed on 2.1.278 (2026-09-21),
    // written here as a literal rather than read from the script, so narrowing
    // the script's list turns this red instead of shrinking with it.
    {
        const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
        const dir = path.join(ROOT, 'T22');
        const log = path.join(dir, 'dry.log');
        const ledger = path.join(dir, 'dry-ledger.json');
        const dry = (extra) => hw(['start', '--code', 'T22', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run', ...extra]);
        const wrong = LEVELS.filter((lvl) => {
            const r = dry(['--effort', lvl]);
            const argv = r.json && r.json.ok ? r.json.value.argv : [];
            return !(r.exit === 0 && argv[argv.indexOf('--effort') + 1] === lvl && argv.filter((a) => a === '--effort').length === 1 && r.json.value.effort === lvl);
        });
        check('22. every level claude --help lists is accepted and lands in argv as --effort <level>', wrong.length === 0, wrong.length ? `wrong: ${wrong.join(',')}` : `${LEVELS.length} of ${LEVELS.length}`);

        const none = dry([]);
        const noneArgv = none.json && none.json.ok ? none.json.value.argv : [];
        check('22. --effort omitted leaves argv exactly as it was before the flag existed, plus the authority tail',
            JSON.stringify([noneArgv[0], noneArgv[1], ...noneArgv.slice(3)]) === JSON.stringify([FAKE, '-p', '--permission-mode', 'dontAsk', '--output-format', 'stream-json', '--verbose',
                '--tools', 'Agent,Bash,Edit,Glob,Grep,Read,Skill,TodoWrite,ToolSearch,WebFetch,WebSearch,Write',
                '--permission-prompts', 'none', '--strict-mcp-config', '--settings', noneArgv[noneArgv.indexOf('--settings') + 1]])
            && none.json.value.effort === null, JSON.stringify([noneArgv[0], noneArgv[1], ...noneArgv.slice(3)]));

        for (const bad of ['extreme', 'HIGH']) {
            const r = dry(['--effort', bad]);
            check(`22. --effort ${bad} is refused with code usage, naming the accepted levels`,
                r.exit === 1 && r.json && r.json.error.code === 'usage' && r.json.error.message.includes('low, medium, high, xhigh, max'), r.stdout.slice(0, 200));
        }
        check('22. the refusals and dry runs recorded and spawned nothing', !fs.existsSync(dir));

        // 2p. --phase on the REAL path: the dry runs above return before the
        // ledger write, supervisorFlags and supervise. The launcher carries
        // AUTODEV_PHASE=build, so the child seeing verify proves start passed
        // --phase to the supervisor (supervisorFlags) AND the supervisor set it
        // in the env it built for the child (supervise's buildEnv), which drops
        // the inherited value first.
        const t2p = completeFake('2p', 'T2P', { extraArgs: ['--phase', 'verify'], env: { AUTODEV_PHASE: 'build' } });
        if (t2p) {
            const startRec = t2p.res.json.value.record;
            const ledgerRec = (JSON.parse(read(t2p.ledger) || '{"records":[]}').records || []).find((r) => r.code === 'T2P');
            check('2p. a real start with --phase verify writes phase verify to the ledger record',
                startRec.phase === 'verify' && !!ledgerRec && ledgerRec.phase === 'verify', JSON.stringify([startRec.phase, ledgerRec && ledgerRec.phase]));
            const phaseLine = (t2p.text.match(/^PHASE=(.*)$/m) || [])[1];
            check('2p. the supervised child got AUTODEV_PHASE=verify, not the launcher\'s build: supervisorFlags carried --phase and supervise set it',
                phaseLine === '"verify"', phaseLine === undefined ? 'no PHASE line' : phaseLine);
            const until = Date.now() + 5000;
            while (pidAlive(t2p.pid) && Date.now() < until) sleep(50);
        }
        const t2u = completeFake('2p', 'T2U', { env: { AUTODEV_PHASE: 'build' } });
        if (t2u) {
            const ledgerRec = (JSON.parse(read(t2u.ledger) || '{"records":[]}').records || []).find((r) => r.code === 'T2U');
            const phaseLine = (t2u.text.match(/^PHASE=(.*)$/m) || [])[1];
            check('2p. a real start without --phase records untagged and its child has no AUTODEV_PHASE although the launcher set build',
                !!ledgerRec && ledgerRec.phase === 'untagged' && phaseLine === 'null', JSON.stringify([ledgerRec && ledgerRec.phase, phaseLine]));
            const until = Date.now() + 5000;
            while (pidAlive(t2u.pid) && Date.now() < until) sleep(50);
        }

        const t22 = completeFake('22', 'T22R', { extraArgs: ['--effort', 'max'] });
        if (t22) {
            const argvLine = (t22.text.match(/^ARGV=(\[.*\])$/m) || [])[1];
            const argv = argvLine ? JSON.parse(argvLine) : [];
            check('22. the fake received --effort max through the supervisor, so the supervisor carried the flag',
                argv[argv.indexOf('--effort') + 1] === 'max', argvLine ? argvLine.slice(-120) : 'no ARGV line');
            const rec = JSON.parse(read(t22.ledger)).records[0];
            check('22. the ledger record carries effort max', rec.effort === 'max' && t22.res.json.value.record.effort === 'max', JSON.stringify(rec.effort));
            // The last real run in the file: let its supervisor finish exiting so
            // the cleanup line counts only supervisors a defect left behind.
            const until = Date.now() + 5000;
            while (pidAlive(t22.pid) && Date.now() < until) sleep(50);
        }
        if (t5) check('22. a record started without --effort carries effort null', JSON.parse(read(t5.ledger)).records[0].effort === null);
        const usage = hw(['--help']).stdout;
        check('22. the usage text lists --effort <level> and its five levels', usage.includes('[--effort <level>]') && usage.includes('low|medium|high|xhigh|max'));
    }

    // ------------------------------------------------------------ 31. heavy tools join the profile only when the prompt names them
    // [measured 2026-10-13] the Artifact tools cost 11.4k and Workflow 2.0k of a
    // headless turn 1. The worker gets one explicit --tools list (its profile),
    // never a --disallowedTools exclusion. The names below are literals, so a
    // script that adds a heavy tool unasked, or drops one the prompt names, turns
    // this red.
    {
        const dir = path.join(ROOT, 'T31');
        const log = path.join(dir, 'dry.log');
        const ledger = path.join(dir, 'dry-ledger.json');
        const BASE = 'Agent,Bash,Edit,Glob,Grep,Read,Skill,TodoWrite,ToolSearch,WebFetch,WebSearch,Write';
        const withTools = (...extra) => [...BASE.split(','), ...extra].sort().join(',');
        const promptFile = (name, text) => { const p = path.join(ROOT, `t31-${name}.md`); write(p, text); return p; };
        const dry = (file, extra = []) => hw(['start', '--code', 'T31', '--prompt-file', file, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run', ...extra]);
        const tools = (r) => {
            const argv = r.json && r.json.ok ? r.json.value.argv : [];
            const i = argv.indexOf('--tools');
            return { list: i < 0 ? null : argv[i + 1], count: argv.filter((a) => a === '--tools').length,
                excluded: argv.filter((a) => a === '--disallowedTools').length, value: r.json && r.json.ok ? r.json.value.tools : null };
        };
        const plain = tools(dry(PROMPT));
        check('31. a prompt that names no heavy tool gets the builder profile only, as one --tools list',
            plain.list === BASE && plain.count === 1 && plain.excluded === 0 && JSON.stringify(plain.value) === JSON.stringify(BASE.split(',')), JSON.stringify(plain));
        const named = tools(dry(promptFile('named', 'Update the board with ArtifactData, then report.\n')));
        check('31. a prompt naming ArtifactData adds all three Artifact tools and not Workflow',
            named.list === withTools('Artifact', 'ArtifactComments', 'ArtifactData'), JSON.stringify(named));
        const linked = tools(dry(promptFile('linked', 'Read https://claude.ai/artifact/AbC123 and summarise it.\n')));
        check('31. a prompt linking a claude.ai artifact adds the Artifact tools', linked.list === withTools('Artifact', 'ArtifactComments', 'ArtifactData'), JSON.stringify(linked));
        const flow = tools(dry(promptFile('flow', 'Run the review as a Workflow with two agents.\n')));
        check('31. a prompt naming Workflow adds Workflow and not the Artifact tools', flow.list === withTools('Workflow'), JSON.stringify(flow));
        const lower = tools(dry(promptFile('lower', 'Follow the usual workflow and ship it.\n')));
        check('31. the common noun "workflow" does not add the Workflow tool', lower.list === BASE, JSON.stringify(lower));
        const both = tools(dry(PROMPT, ['--keep-tools', 'all']));
        check('31. --keep-tools all adds all four heavy tools and still no --disallowedTools',
            both.list === withTools('Artifact', 'ArtifactComments', 'ArtifactData', 'Workflow') && both.excluded === 0, JSON.stringify(both));
        const one = tools(dry(PROMPT, ['--keep-tools', 'Workflow']));
        check('31. --keep-tools Workflow adds Workflow only', one.list === withTools('Workflow'), JSON.stringify(one));
        const bad = dry(PROMPT, ['--keep-tools', 'Bash']);
        check('31. --keep-tools with a name outside the heavy set is refused with code usage',
            bad.exit === 1 && bad.json && bad.json.error.code === 'usage' && bad.json.error.message.includes('Artifact, Workflow'), bad.stdout.slice(0, 200));
        const prof = dry(PROMPT, ['--profile', 'nonsense']);
        check('31. an unknown --profile is refused with code usage', prof.exit === 1 && prof.json && prof.json.error.code === 'usage', prof.stdout.slice(0, 200));
        check('31. the dry runs recorded and spawned nothing', !fs.existsSync(dir));
    }

    // ------------------------------------------------------------ 23. the prompt names WHERE a worktree and scratch output go
    // `[measured 2026-09-22]` a brief that said "a new worktree" and `> f.log`
    // left the location to the worker, which put 12 worktrees and 37 scratch
    // files in the directory holding the checkouts. The scratch dir is derived
    // from --report, so the assertion uses a report path the log cannot imply.
    {
        const dir = path.join(ROOT, 'T23');
        const report = path.join(ROOT, 'T23 reports', 'T23.report.md');
        const r = hw(['start', '--code', 'T23', '--prompt-file', PROMPT, '--log', path.join(dir, 'T23.log'), '--report', report,
            '--claude-bin', FAKE, '--ledger', path.join(dir, 'ledger.json'), '--cwd', path.join(ROOT, 'T23 repo'), '--dry-run']);
        const v = r.json && r.json.ok ? r.json.value : null;
        const promptArg = v ? v.argv[v.argv.indexOf('-p') + 1] : '';
        const scratch = path.join(ROOT, 'T23 reports', 'T23');
        const workerReport = v ? v.workerReport : '';
        const workerScratch = path.join(path.dirname(workerReport), 'T23');
        check('23. dry-run reports the scratch dir as <report dir>/<code>', !!v && v.scratchDir === scratch, v ? v.scratchDir : r.stdout.slice(0, 200));
        // [measured 2026-10-30] the CLI refuses a worker's writes under ~/.claude in dontAsk mode, so the
        // worker is told an outbox and the supervisor copies from it to the ledger paths.
        check('23. the worker writes into its outbox, <outbox root>/<code>-<tag>/<report name>, not the ledger path',
            !!v && path.dirname(path.dirname(workerReport)) === process.env.AUTODEV_WORKER_OUTBOX
            && /^T23-[0-9a-f]{8}$/.test(path.basename(path.dirname(workerReport))) && path.basename(workerReport) === 'T23.report.md', workerReport);
        check('23. the prompt pins a worktree to <repo>/.claude/worktrees/<name>', promptArg.includes('<repo>/.claude/worktrees/<name>'), promptArg.slice(-400));
        check('23. the prompt names the outbox scratch dir, in forward slashes, and never the ledger one',
            promptArg.includes(workerScratch.replace(/\\/g, '/')) && !promptArg.includes(scratch.replace(/\\/g, '/')), promptArg.slice(-400));
        check('23. the placement note precedes the headless note, which still ends the prompt',
            promptArg.indexOf('PLACEMENT:') > 0 && promptArg.indexOf('PLACEMENT:') < promptArg.indexOf(HEADLESS_NOTE) && promptArg.endsWith(HEADLESS_NOTE + '\n'));
        check('23. the prompt says to write the report with the Write tool, at the outbox report path',
            promptArg.includes(`WRITING THE REPORT: write the report at ${workerReport.replace(/\\/g, '/')}`) && /with the Write tool/.test(promptArg), promptArg.slice(-900));
        // The run's own guard, as the dry run resolved it, has to let both writes through.
        const wa = require(path.join(path.dirname(SCRIPT), 'worker-authority.js'));
        const repo = path.join(ROOT, 'T23 repo');
        const auth = v ? v.authority : null;
        const write = (file) => (auth ? wa.decide({ tool_name: 'Write', tool_input: { file_path: file, content: 'Release window: `gh repo archive o/r`, then git push.\nRESULT T23 stopped: needs a person' }, cwd: repo }, auth) : null);
        const d = write(workerReport);
        check('23. the run\'s guard allows the Write to the outbox report although its body names gh and git push', !!d && d.decision === 'allow', JSON.stringify(d));
        const ask = write(path.join(workerScratch, 'ask.json'));
        check('23. and the Write to ask.json in the outbox scratch dir', !!ask && ask.decision === 'allow', JSON.stringify(ask));
        const other = write(path.join(ROOT, 'outbox', 'T23-other', 'T23.report.md'));
        check('23. control: another run\'s outbox is outside this run\'s write roots', !!other && other.decision !== 'allow', JSON.stringify(other));
    }
    // ------------------------------------------------------------ 24. settle --lost
    // `[measured 2026-09-22]` four records on one machine could never settle:
    // a reboot killed their supervisors, so no log had a CLAUDE_EXIT line and
    // plain settle refused not-exited forever. --lost settles such a record as
    // result lost, and ONLY when it is provably not running.
    {
        const dir = path.join(ROOT, 'T24');
        const ledger = path.join(dir, 'ledger.json');
        const boot = Date.now() - os.uptime() * 1000;
        const preBoot = new Date(boot - 3600 * 1000).toISOString();
        const dead = runBudgeted(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 20000 });
        const deadPid = dead.pid;
        const mk = (code, pid, startedAt, { logText = 'stream noise, no exit line\n', reportText = null, state = 'running', extra = {} } = {}) => {
            const rec = { code, pid, startedAt, log: path.join(dir, code + '.log'), report: path.join(dir, code + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state, ...extra };
            if (logText !== null) write(rec.log, logText);
            if (reportText !== null) write(rec.report, reportText);
            return rec;
        };
        const now = new Date().toISOString();
        const records = [
            mk('PREDEAD', deadPid, preBoot),
            mk('PREALIVE', process.pid, preBoot),
            mk('PREREPORT', deadPid, preBoot, { reportText: 'notes\nRESULT PREREPORT stopped: blocked before the reboot.\n' }),
            mk('POSTALIVE', process.pid, now),
            mk('POSTDEAD', deadPid, now),
            mk('POSTNOPID', null, now, { state: 'starting' }),
            mk('EXITED', deadPid, preBoot, { logText: 'noise\nCLAUDE_EXIT=0\n', reportText: 'RESULT EXITED done: it finished.\n' }),
            mk('OLDLOST', deadPid, new Date(Date.now() - 9 * 24 * 3600 * 1000).toISOString(), { state: 'settled', extra: { result: 'lost', reason: 'old', settledAt: new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString() } }),
        ];
        write(ledger, JSON.stringify({ version: 1, records }, null, 2) + '\n');
        const recOf = (code) => JSON.parse(read(ledger)).records.find((r) => r.code === code) || null;
        check('24. control: the dead pid came from an exited child and the pre-boot stamp precedes this boot',
            classify(dead) === 'verdict' && Number.isInteger(deadPid) && Date.parse(preBoot) < boot, `pid ${deadPid}, boot ${new Date(boot).toISOString()}`);
        const plain = hw(['settle', '--code', 'PREDEAD', '--ledger', ledger]);
        check('24. control: plain settle on a pre-boot record with no exit line still refuses not-exited and names --lost',
            plain.exit === 1 && plain.json && plain.json.error.code === 'not-exited' && /settle --lost/.test(plain.json.error.message), plain.stdout.slice(0, 200));

        const pre = hw(['settle', '--code', 'PREDEAD', '--lost', '--ledger', ledger]);
        const pv = pre.json && pre.json.ok ? pre.json.value : null;
        const preRec = recOf('PREDEAD');
        check('24. settle --lost settles a pre-boot record with no exit line as state lost, naming the boot in its reason',
            pre.exit === 0 && !!pv && pv.state === 'lost' && /before this boot/.test(pv.reason) && pv.exit === null && typeof pv.settledAt === 'string', pre.stdout.slice(0, 200));
        check('24. the ledger records it as settled with result lost, a reason and settledAt, never done, stopped or failed',
            !!preRec && preRec.state === 'settled' && preRec.result === 'lost' && typeof preRec.reason === 'string' && typeof preRec.settledAt === 'string', JSON.stringify(preRec).slice(0, 200));
        const preAlive = hw(['settle', '--code', 'PREALIVE', '--lost', '--ledger', ledger]);
        check('24. a pre-boot record settles --lost even when its pid is alive now, because a pid from before the boot names a stranger',
            preAlive.exit === 0 && preAlive.json && preAlive.json.ok && preAlive.json.value.state === 'lost', preAlive.stdout.slice(0, 200));
        const preReport = hw(['settle', '--code', 'PREREPORT', '--lost', '--ledger', ledger]);
        const prRec = recOf('PREREPORT');
        check('24. a lost record whose report has a RESULT line keeps its sentence and the report state, and is still result lost',
            preReport.exit === 0 && !!prRec && prRec.result === 'lost' && prRec.sentence === 'blocked before the reboot.' && prRec.reportResult === 'stopped', JSON.stringify(prRec).slice(0, 240));

        const postAlive = hw(['settle', '--code', 'POSTALIVE', '--lost', '--ledger', ledger]);
        check('24. settle --lost REFUSES a record started after this boot whose pid is alive, with not-lost, and leaves it unsettled',
            postAlive.exit === 1 && postAlive.json && !postAlive.json.ok && postAlive.json.error.code === 'not-lost' && recOf('POSTALIVE').state === 'running', postAlive.stdout.slice(0, 200));
        const postNoPid = hw(['settle', '--code', 'POSTNOPID', '--lost', '--ledger', ledger]);
        check('24. settle --lost refuses a post-boot record whose pid was never recorded, since nothing proves it stopped',
            postNoPid.exit === 1 && postNoPid.json && !postNoPid.json.ok && postNoPid.json.error.code === 'not-lost' && recOf('POSTNOPID').state === 'starting', postNoPid.stdout.slice(0, 200));
        const postDead = hw(['settle', '--code', 'POSTDEAD', '--lost', '--ledger', ledger]);
        check('24. settle --lost settles a post-boot record whose pid is dead, naming the dead pid in its reason',
            postDead.exit === 0 && postDead.json && postDead.json.ok && postDead.json.value.state === 'lost' && postDead.json.value.reason.includes(`pid ${deadPid} is dead`), postDead.stdout.slice(0, 200));

        const exited = hw(['settle', '--code', 'EXITED', '--lost', '--ledger', ledger]);
        check('24. settle --lost refuses a record that HAS an exit line, so an ended worker is never filed as lost',
            exited.exit === 1 && exited.json && !exited.json.ok && exited.json.error.code === 'not-lost' && /without --lost/.test(exited.json.error.message) && recOf('EXITED').state === 'running', exited.stdout.slice(0, 200));
        const exitedPlain = hw(['settle', '--code', 'EXITED', '--ledger', ledger]);
        check('24. and plain settle still takes that record down the existing path, as done',
            exitedPlain.exit === 0 && exitedPlain.json && exitedPlain.json.ok && exitedPlain.json.value.state === 'done' && recOf('EXITED').result === 'done', exitedPlain.stdout.slice(0, 200));

        const unknown = hw(['settle', '--code', 'NOSUCH', '--lost', '--ledger', ledger]);
        check('24. settle --lost on an unknown code refuses with unknown-code', unknown.exit === 1 && unknown.json && !unknown.json.ok && unknown.json.error.code === 'unknown-code', unknown.stdout.slice(0, 200));
        const again = hw(['settle', '--code', 'PREDEAD', '--lost', '--ledger', ledger]);
        check('24. a second settle --lost finds no unsettled record', again.exit === 1 && again.json && !again.json.ok && again.json.error.code === 'unknown-code');
        check('24. a lost record settled 8 days ago is pruned by a locked write like any settled one', recOf('OLDLOST') === null);

        const st = hw(['status', '--ledger', ledger, '--json']);
        const byCode = Object.fromEntries((st.json ? st.json.value.records : []).map((r) => [r.code, r]));
        check('24. status --json reports a lost record as settled true, settledAs lost, with its reason',
            !!byCode.PREDEAD && byCode.PREDEAD.settled === true && byCode.PREDEAD.settledAs === 'lost' && /before this boot/.test(byCode.PREDEAD.lostReason || ''), JSON.stringify(byCode.PREDEAD || null).slice(0, 240));
        check('24. status keeps the other results distinct: EXITED settledAs done, POSTALIVE unsettled with settledAs null',
            !!byCode.EXITED && byCode.EXITED.settledAs === 'done' && byCode.EXITED.lostReason === null && !!byCode.POSTALIVE && byCode.POSTALIVE.settled === false && byCode.POSTALIVE.settledAs === null);
        const human = hw(['status', '--ledger', ledger]).stdout;
        check('24. status without --json names a lost record as settledAs=lost with its reason',
            /PREDEAD pid=\d+ process=unknown exit=- result=none settled=true settledAs=lost \(started .* before this boot/.test(human) && !/EXITED[^\n]*settledAs=lost/.test(human), human.slice(0, 400));
        const usage = hw(['--help']).stdout;
        check('24. the usage text lists settle --lost and says when it refuses', usage.includes('settle --code <CODE> [--started-at <iso>] [--lost]') && /settle --lost: [\s\S]*Refused unless/.test(usage));
    }

    // ------------------------------------------------------------ 24b. settle --unreported
    // `[measured 2026-09-24]` two workers stopped on a full disk (ENOSPC), exited
    // 0 and could not write their report. --lost refused them (they have an exit line) and plain
    // settle refused them (no RESULT line), so each record stayed running and
    // start refused its code as code-active. --unreported settles such a record
    // as result unreported, and ONLY once the worker has provably ended.
    {
        const dir = path.join(ROOT, 'T24b');
        const ledger = path.join(dir, 'ledger.json');
        const dead = runBudgeted(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 20000 });
        const deadPid = dead.pid;
        const now = new Date().toISOString();
        const mk = (code, { logText = 'noise\nCLAUDE_EXIT=0\n', reportText = null } = {}) => {
            const rec = { code, pid: deadPid, startedAt: now, log: path.join(dir, code + '.log'), report: path.join(dir, code + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' };
            if (logText !== null) write(rec.log, logText);
            if (reportText !== null) write(rec.report, reportText);
            return rec;
        };
        const records = [
            mk('NOREPORT'),
            mk('NOLINE', { reportText: '# notes\nthe worker wrote this and stopped\n' }),
            mk('HASLINE', { reportText: 'RESULT HASLINE done: it finished.\n' }),
            mk('RUNNING', { logText: 'stream noise, no exit line\n' }),
            mk('WRONGCODE', { reportText: 'RESULT OTHERCODE done: a copied line.\n' }),
            mk('BOTH'),
            mk('EXIT3', { logText: 'noise\nCLAUDE_EXIT=3\n' }),
            // `[measured 2026-10-12]` a retry under a new code wrote its RESULT line into the dead run's report.
            { ...mk('EARLY-0'), startedAt: new Date(Date.parse(now) - 60000).toISOString(), state: 'settled', result: 'done' },
            mk('TAKEN', { logText: 'noise\nCLAUDE_EXIT=1\n', reportText: 'RESULT TAKEN-2 done: the retry wrote here.\n' }),
            mk('EARLY', { logText: 'noise\nCLAUDE_EXIT=1\n', reportText: 'RESULT EARLY-0 done: an earlier run wrote here.\n' }),
            { ...mk('TAKEN-2'), startedAt: new Date(Date.parse(now) + 60000).toISOString(), state: 'settled', result: 'done' },
        ];
        write(ledger, JSON.stringify({ version: 1, records }, null, 2) + '\n');
        const recOf = (code) => JSON.parse(read(ledger)).records.find((r) => r.code === code) || null;
        check('24b. control: the dead pid came from an exited child', classify(dead) === 'verdict' && Number.isInteger(deadPid), `pid ${deadPid}`);

        const plain = hw(['settle', '--code', 'NOREPORT', '--ledger', ledger]);
        check('24b. control: plain settle on an exited record with no report still refuses no-result, and now names --unreported',
            plain.exit === 1 && plain.json && plain.json.error.code === 'no-result' && /does not exist/.test(plain.json.error.message) && /settle --unreported/.test(plain.json.error.message), plain.stdout.slice(0, 240));
        const lost = hw(['settle', '--code', 'NOREPORT', '--lost', '--ledger', ledger]);
        check('24b. control: settle --lost still refuses it, because it has an exit line',
            lost.exit === 1 && lost.json && lost.json.error.code === 'not-lost' && recOf('NOREPORT').state === 'running', lost.stdout.slice(0, 200));

        const nr = hw(['settle', '--code', 'NOREPORT', '--unreported', '--ledger', ledger]);
        const nv = nr.json && nr.json.ok ? nr.json.value : null;
        const nrRec = recOf('NOREPORT');
        check('24b. settle --unreported settles an exited record with no report as state unreported, naming the missing report',
            nr.exit === 0 && !!nv && nv.state === 'unreported' && /exited 0 and .* does not exist/.test(nv.reason) && nv.exit === 0 && nv.sentence === null && typeof nv.settledAt === 'string', nr.stdout.slice(0, 240));
        check('24b. the ledger records result unreported with a reason, never done, stopped or failed',
            !!nrRec && nrRec.state === 'settled' && nrRec.result === 'unreported' && typeof nrRec.reason === 'string' && nrRec.exit === 0, JSON.stringify(nrRec).slice(0, 240));

        const nl = hw(['settle', '--code', 'NOLINE', '--unreported', '--ledger', ledger]);
        check('24b. a report with no RESULT line settles --unreported, and the reason names the missing line, not a missing file',
            nl.exit === 0 && nl.json && nl.json.ok && /has no RESULT NOLINE line/.test(nl.json.value.reason) && !/does not exist/.test(nl.json.value.reason), nl.stdout.slice(0, 240));
        const e3 = hw(['settle', '--code', 'EXIT3', '--unreported', '--ledger', ledger]);
        check('24b. the reason carries the real exit code, 3, rather than assuming 0',
            e3.exit === 0 && e3.json && e3.json.ok && /^exited 3 and /.test(e3.json.value.reason) && recOf('EXIT3').exit === 3, e3.stdout.slice(0, 240));

        const has = hw(['settle', '--code', 'HASLINE', '--unreported', '--ledger', ledger]);
        check('24b. settle --unreported REFUSES a record whose report has its RESULT line, with has-result, and leaves it unsettled',
            has.exit === 1 && has.json && !has.json.ok && has.json.error.code === 'has-result' && /without --unreported/.test(has.json.error.message) && recOf('HASLINE').state === 'running', has.stdout.slice(0, 240));
        const hasPlain = hw(['settle', '--code', 'HASLINE', '--ledger', ledger]);
        check('24b. and plain settle takes that record as done', hasPlain.exit === 0 && hasPlain.json && hasPlain.json.ok && recOf('HASLINE').result === 'done', hasPlain.stdout.slice(0, 200));

        const run = hw(['settle', '--code', 'RUNNING', '--unreported', '--ledger', ledger]);
        check('24b. settle --unreported refuses a record with no exit line, with not-exited naming --lost',
            run.exit === 1 && run.json && !run.json.ok && run.json.error.code === 'not-exited' && /settle --lost/.test(run.json.error.message) && recOf('RUNNING').state === 'running', run.stdout.slice(0, 240));
        const wrong = hw(['settle', '--code', 'WRONGCODE', '--unreported', '--ledger', ledger]);
        check('24b. settle --unreported refuses a report whose RESULT line names another code, so a mislabelled result is corrected, not buried',
            wrong.exit === 1 && wrong.json && !wrong.json.ok && wrong.json.error.code === 'no-result' && /different code/.test(wrong.json.error.message) && /OTHERCODE/.test(wrong.json.error.message) && recOf('WRONGCODE').state === 'running', wrong.stdout.slice(0, 240));
        const taken = hw(['settle', '--code', 'TAKEN', '--unreported', '--ledger', ledger]);
        check('24b. a RESULT line from a later run started under another code settles the dead run as unreported, naming the retry',
            taken.exit === 0 && taken.json && taken.json.ok && taken.json.value.state === 'unreported' && /taken over by the later run TAKEN-2/.test(taken.json.value.reason)
                && recOf('TAKEN').result === 'unreported' && recOf('TAKEN').exit === 1 && recOf('TAKEN-2').result === 'done', taken.stdout.slice(0, 240));
        const early = hw(['settle', '--code', 'EARLY', '--unreported', '--ledger', ledger]);
        check('24b. a RESULT line naming a run that started EARLIER is not a takeover, and still refuses no-result',
            early.exit === 1 && early.json && !early.json.ok && early.json.error.code === 'no-result' && /EARLY-0/.test(early.json.error.message) && recOf('EARLY').state === 'running', early.stdout.slice(0, 240));
        const both = hw(['settle', '--code', 'BOTH', '--lost', '--unreported', '--ledger', ledger]);
        check('24b. --lost with --unreported refuses with usage and settles nothing',
            both.exit === 1 && both.json && !both.json.ok && both.json.error.code === 'usage' && recOf('BOTH').state === 'running', both.stdout.slice(0, 200));

        const again = hw(['settle', '--code', 'NOREPORT', '--unreported', '--ledger', ledger]);
        check('24b. a second settle --unreported finds no unsettled record', again.exit === 1 && again.json && !again.json.ok && again.json.error.code === 'unknown-code');

        const st = hw(['status', '--ledger', ledger, '--json']);
        const byCode = Object.fromEntries((st.json ? st.json.value.records : []).map((r) => [r.code, r]));
        check('24b. status --json reports it as settled true, settledAs unreported, with settleReason and no lostReason',
            !!byCode.NOREPORT && byCode.NOREPORT.settled === true && byCode.NOREPORT.settledAs === 'unreported'
                && /does not exist/.test(byCode.NOREPORT.settleReason || '') && byCode.NOREPORT.lostReason === null, JSON.stringify(byCode.NOREPORT || null).slice(0, 240));
        check('24b. status keeps done apart: HASLINE settledAs done with settleReason null',
            !!byCode.HASLINE && byCode.HASLINE.settledAs === 'done' && byCode.HASLINE.settleReason === null);
        const human = hw(['status', '--ledger', ledger]).stdout;
        check('24b. status without --json names it settledAs=unreported with its reason',
            /NOREPORT pid=\d+ process=exited exit=0 result=none settled=true settledAs=unreported \(exited 0 and /.test(human) && !/HASLINE[^\n]*settledAs=unreported/.test(human), human.slice(0, 400));
        const usage = hw(['--help']).stdout;
        check('24b. the usage text lists settle --unreported and says when it refuses',
            usage.includes('settle --code <CODE> [--started-at <iso>] [--lost] [--unreported]') && /settle --unreported: [\s\S]*Refused while/.test(usage));
    }

    // ------------------------------------------------------------ 24c. a report written into the scratch dir
    // `[measured 2026-09-24]` two workers finished done with green PRs and wrote
    // REPORT.md into <report dir>/<CODE>/, one level below the ledger's path.
    // Plain settle read no report, and --unreported would have filed both as
    // unreported. Settle now finds that file, names it, and never settles past it.
    {
        const dir = path.join(ROOT, 'T24c');
        const ledger = path.join(dir, 'ledger.json');
        const dead = runBudgeted(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 20000 });
        const now = new Date().toISOString();
        const mk = (code, { scratchText = null, reportText = null } = {}) => {
            const rec = { code, pid: dead.pid, startedAt: now, log: path.join(dir, code + '.log'), report: path.join(dir, code + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' };
            write(rec.log, 'noise\nCLAUDE_EXIT=0\n');
            if (reportText !== null) write(rec.report, reportText);
            if (scratchText !== null) write(path.join(dir, code, code + '.report.md'), scratchText);
            return rec;
        };
        const records = [
            mk('MOVED', { scratchText: 'notes\nRESULT MOVED done: PR 96 green.\n' }),
            mk('MOVEDSTOP', { scratchText: 'RESULT MOVEDSTOP stopped: blocked on a key.\n' }),
            mk('SCRATCHNOISE', { scratchText: 'a scratch file with no result line\n' }),
            mk('EMPTYMAIN', { reportText: '# started, never finished\n', scratchText: 'RESULT EMPTYMAIN done: the real one.\n' }),
        ];
        write(ledger, JSON.stringify({ version: 1, records }, null, 2) + '\n');
        const recOf = (code) => JSON.parse(read(ledger)).records.find((r) => r.code === code) || null;
        const moved = path.join(dir, 'MOVED', 'MOVED.report.md');

        const st = hw(['status', '--ledger', ledger, '--json']);
        const byCode = Object.fromEntries((st.json ? st.json.value.records : []).map((r) => [r.code, r]));
        check('24c. status --json names the report found in the scratch dir, while result stays none',
            !!byCode.MOVED && byCode.MOVED.result === 'none' && byCode.MOVED.misplacedReport === moved, JSON.stringify(byCode.MOVED || null).slice(0, 300));
        check('24c. status names it when the ledger path holds a report with no RESULT line too',
            !!byCode.EMPTYMAIN && byCode.EMPTYMAIN.result === 'unparseable' && byCode.EMPTYMAIN.misplacedReport === path.join(dir, 'EMPTYMAIN', 'EMPTYMAIN.report.md'), JSON.stringify(byCode.EMPTYMAIN || null).slice(0, 300));
        check('24c. a scratch file with no RESULT line is not a misplaced report', !!byCode.SCRATCHNOISE && byCode.SCRATCHNOISE.misplacedReport === null);
        const human = hw(['status', '--ledger', ledger]).stdout;
        check('24c. status without --json says the report was found away from the ledger path',
            /MOVED pid=\d+ process=exited exit=0 result=none \(report found away from the ledger path: [^\n]*MOVED\.report\.md\) settled=false/.test(human), human.slice(0, 500));

        const plain = hw(['settle', '--code', 'MOVED', '--ledger', ledger]);
        check('24c. plain settle refuses no-result, names the scratch-dir file and says to move it, and does not offer --unreported',
            plain.exit === 1 && plain.json && plain.json.error.code === 'no-result' && plain.json.error.message.includes(moved)
                && /Move that file to /.test(plain.json.error.message) && !/--unreported/.test(plain.json.error.message) && recOf('MOVED').state === 'running', plain.stdout.slice(0, 300));
        const unrep = hw(['settle', '--code', 'MOVED', '--unreported', '--ledger', ledger]);
        check('24c. settle --unreported REFUSES with misplaced-report, so a finished worker is never filed as unreported',
            unrep.exit === 1 && unrep.json && !unrep.json.ok && unrep.json.error.code === 'misplaced-report' && unrep.json.error.message.includes(moved) && recOf('MOVED').state === 'running', unrep.stdout.slice(0, 300));
        const stopUnrep = hw(['settle', '--code', 'MOVEDSTOP', '--unreported', '--ledger', ledger]);
        check('24c. the refusal holds for a stopped result as well as a done one',
            stopUnrep.exit === 1 && stopUnrep.json && stopUnrep.json.error.code === 'misplaced-report' && recOf('MOVEDSTOP').state === 'running', stopUnrep.stdout.slice(0, 200));
        const emptyUnrep = hw(['settle', '--code', 'EMPTYMAIN', '--unreported', '--ledger', ledger]);
        check('24c. and for a ledger-path report with no RESULT line beside a scratch copy that has one',
            emptyUnrep.exit === 1 && emptyUnrep.json && emptyUnrep.json.error.code === 'misplaced-report' && recOf('EMPTYMAIN').state === 'running', emptyUnrep.stdout.slice(0, 200));
        const noise = hw(['settle', '--code', 'SCRATCHNOISE', '--unreported', '--ledger', ledger]);
        check('24c. control: a scratch file with no RESULT line does not block --unreported',
            noise.exit === 0 && noise.json && noise.json.ok && recOf('SCRATCHNOISE').result === 'unreported', noise.stdout.slice(0, 200));

        fs.renameSync(moved, path.join(dir, 'MOVED.report.md'));
        const after = hw(['settle', '--code', 'MOVED', '--ledger', ledger]);
        check('24c. once the file is moved to the ledger path, plain settle takes it as done with its sentence',
            after.exit === 0 && after.json && after.json.ok && after.json.value.state === 'done' && recOf('MOVED').result === 'done' && recOf('MOVED').sentence === 'PR 96 green.', after.stdout.slice(0, 200));
    }

    // ------------------------------------------------------------ 24d. a rerun at the same code
    // `[measured 2026-09-24]` reruns of ACCESS-ALL and BLOG appended to their
    // first runs' logs and found their first runs' reports, so status said
    // "exited, stopped" while they worked, and a cap that counted reports let
    // three workers run against a limit of one. start now moves the earlier
    // run's files aside, and settle refuses a report older than its run.
    {
        const code = 'RERUN';
        const dir = path.join(ROOT, code);
        const log = path.join(dir, 'worker.log');
        const ledger = path.join(dir, 'ledger.json');
        const report = path.join(dir, 'worker.report.md');
        const scratch = path.join(dir, code);
        const scratchReport = path.join(scratch, 'worker.report.md');
        const askF = path.join(scratch, 'ask.json');
        const answerF = path.join(scratch, 'answer.json');
        const old = new Date(Date.now() - 3600 * 1000);
        write(log, 'first run noise\nCLAUDE_EXIT=0\n');
        write(report, 'RESULT RERUN stopped: the first run hit a full disk.\n');
        write(scratchReport, 'RESULT RERUN done: a stale scratch copy.\n');
        write(askF, JSON.stringify({ question: 'an old question?' }));
        write(answerF, JSON.stringify({ answer: 'an old answer' }));
        for (const p of [log, report, scratchReport, askF, answerF]) fs.utimesSync(p, old, old);
        const prev = { code, pid: 1, startedAt: new Date(old.getTime() - 600000).toISOString(), log, report, promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'settled', result: 'stopped', sentence: 'the first run hit a full disk.', exit: 0, settledAt: old.toISOString() };
        write(ledger, JSON.stringify({ version: 1, records: [prev] }, null, 2) + '\n');

        const dry = hw(['start', '--code', code, '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger, '--dry-run']);
        const would = dry.json && dry.json.ok ? dry.json.value.wouldMoveAside : null;
        check('24d. dry-run names the five files an earlier run left, and moves none of them',
            Array.isArray(would) && would.length === 5 && [log, report, scratchReport, askF, answerF].every((p) => would.includes(path.resolve(p)) && fs.existsSync(p)), JSON.stringify(would));

        const started = startFake(code, { exit: 0 });
        const end = started.pid ? waitForEnd(log, started.pid) : { ending: 'no-pid', text: '' };
        if (end.ending === 'timeout') indeterminateCase('24d', 'the fake did not finish inside the poll budget');
        else {
            const text = end.text;
            const recs = JSON.parse(read(ledger)).records.filter((r) => r.code === code);
            const oldRec = recs.find((r) => r.state === 'settled') || null;
            const newRec = recs.find((r) => r.state !== 'settled') || null;
            const aside = fs.readdirSync(dir).filter((n) => /^worker\.prev-\d{8}T\d{9}Z\.(log|report\.md)$/.test(n) || /^worker\.report\.prev-/.test(n));
            check('24d. the rerun writes a fresh log: one exit line, none of the first run in it',
                end.ending === 'exit-line' && (text.match(/^CLAUDE_EXIT=/gm) || []).length === 1 && !text.includes('first run noise'), text.slice(0, 300));
            check('24d. the first run\'s log and report sit beside it under a .prev-<start stamp> name, contents intact',
                !!oldRec && oldRec.log !== log && /first run noise/.test(read(oldRec.log) || '') && oldRec.report !== report && /first run hit a full disk/.test(read(oldRec.report) || ''),
                JSON.stringify({ aside, oldLog: oldRec && oldRec.log, oldReport: oldRec && oldRec.report }));
            check('24d. the settled record follows its files, and the new record lists all five it moved',
                !!newRec && Array.isArray(newRec.movedAside) && newRec.movedAside.length === 5 && newRec.movedAside.includes(oldRec.log) && newRec.movedAside.includes(oldRec.report)
                    && newRec.log === log && newRec.report === report, JSON.stringify(newRec).slice(0, 300));
            check('24d. the scratch copy and the ask channel moved too, so nothing of the first run is where the rerun looks',
                !fs.existsSync(report) && !fs.existsSync(scratchReport) && !fs.existsSync(askF) && !fs.existsSync(answerF));
            const st = hw(['status', '--ledger', ledger, '--json']);
            const row = st.json ? st.json.value.records.find((r) => r.code === code && !r.settled) : null;
            check('24d. status reads the rerun as result none with no question, never the first run\'s stopped',
                !!row && row.result === 'none' && row.ask === 'none' && row.misplacedReport === null && row.process === 'exited', JSON.stringify(row).slice(0, 300));
            const oldRow = st.json ? st.json.value.records.find((r) => r.code === code && r.settled) : null;
            check('24d. and the first run still reads as itself from the moved files', !!oldRow && oldRow.settledAs === 'stopped' && oldRow.result === 'stopped', JSON.stringify(oldRow).slice(0, 240));
            check('24d. the first run\'s question channel reads superseded by the rerun, never the rerun\'s ask.json',
                !!oldRow && oldRow.ask === 'superseded' && oldRow.askFile === null && !!newRec && oldRow.supersededBy === newRec.startedAt, JSON.stringify(oldRow).slice(0, 240));
            const un = hw(['settle', '--code', code, '--unreported', '--ledger', ledger]);
            check('24d. the rerun that left no report settles --unreported, as itself',
                un.exit === 0 && un.json && un.json.ok && un.json.value.state === 'unreported' && /does not exist/.test(un.json.value.reason), un.stdout.slice(0, 240));
        }

        // Records an older supervisor already appended to: the guard is in settle.
        const dead = runBudgeted(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 20000 });
        const adir = path.join(ROOT, 'T24d');
        const aledger = path.join(adir, 'ledger.json');
        const now = new Date().toISOString();
        const mk = (c, pid, { reportText = null, scratchText = null } = {}) => {
            const rec = { code: c, pid, startedAt: now, log: path.join(adir, c + '.log'), report: path.join(adir, c + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' };
            write(rec.log, 'first run\nCLAUDE_EXIT=0\nsecond run, still working\n');
            if (reportText !== null) { write(rec.report, reportText); fs.utimesSync(rec.report, old, old); }
            if (scratchText !== null) { const p = path.join(adir, c, c + '.report.md'); write(p, scratchText); fs.utimesSync(p, old, old); }
            return rec;
        };
        write(aledger, JSON.stringify({ version: 1, records: [
            mk('APPENDED', dead.pid, { reportText: 'RESULT APPENDED stopped: from the first run.\n' }),
            mk('LIVEAPPEND', process.pid),
            mk('OLDSCRATCH', dead.pid, { scratchText: 'RESULT OLDSCRATCH done: from the first run.\n' }),
        ] }, null, 2) + '\n');
        const arec = (c) => JSON.parse(read(aledger)).records.find((r) => r.code === c) || null;
        const ast = hw(['status', '--ledger', aledger, '--json']);
        const aby = Object.fromEntries((ast.json ? ast.json.value.records : []).map((r) => [r.code, r]));
        check('24d. status reads a report older than its run as result stale, with its sentence withheld',
            !!aby.APPENDED && aby.APPENDED.result === 'stale' && aby.APPENDED.reportStale === true && aby.APPENDED.sentence === null, JSON.stringify(aby.APPENDED || null).slice(0, 240));
        const aplain = hw(['settle', '--code', 'APPENDED', '--ledger', aledger]);
        check('24d. plain settle refuses a report older than its run with stale-report, and leaves the record running',
            aplain.exit === 1 && aplain.json && aplain.json.error.code === 'stale-report' && /earlier run/.test(aplain.json.error.message) && arec('APPENDED').state === 'running', aplain.stdout.slice(0, 240));
        const aun = hw(['settle', '--code', 'APPENDED', '--unreported', '--ledger', aledger]);
        check('24d. settle --unreported refuses it too', aun.exit === 1 && aun.json && aun.json.error.code === 'stale-report' && arec('APPENDED').state === 'running', aun.stdout.slice(0, 200));
        const live = hw(['settle', '--code', 'LIVEAPPEND', '--unreported', '--ledger', aledger]);
        check('24d. settle --unreported refuses while the supervisor pid is alive, since the exit line can be an earlier run\'s',
            live.exit === 1 && live.json && live.json.error.code === 'still-running' && arec('LIVEAPPEND').state === 'running', live.stdout.slice(0, 240));
        check('24d. a scratch copy older than the run is not a misplaced report', !!aby.OLDSCRATCH && aby.OLDSCRATCH.misplacedReport === null && aby.OLDSCRATCH.result === 'none');
    }

    // ------------------------------------------------------------ 24e. settle --started-at names one run
    // `[measured 2026-10-08]` the Brain clock settles by code AND startedAt, and
    // refused to act while settle could only take the newest unsettled record of
    // a code: with two runs of one code, it would have closed the wrong one.
    {
        const dir = path.join(ROOT, 'T24e');
        const ledger = path.join(dir, 'ledger.json');
        const older = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
        const newer = new Date(Date.now() - 3600 * 1000).toISOString();
        const mk = (code, startedAt, tag, extra = {}) => {
            const rec = { code, pid: null, startedAt, log: path.join(dir, `${code}-${tag}.log`), report: path.join(dir, `${code}-${tag}.report.md`), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running', ...extra };
            write(rec.log, 'noise\nCLAUDE_EXIT=0\n');
            write(rec.report, `RESULT ${code} done: the ${tag} run.\n`);
            return rec;
        };
        const records = [
            mk('TWICE', older, 'older'),
            mk('TWICE', newer, 'newer'),
            mk('DONE', older, 'done', { state: 'settled', result: 'done', settledAt: newer }),
        ];
        write(ledger, JSON.stringify({ version: 1, records }, null, 2) + '\n');
        const recs = () => JSON.parse(read(ledger)).records;

        const named = hw(['settle', '--code', 'TWICE', '--started-at', older, '--ledger', ledger]);
        const [o, n] = recs().filter((r) => r.code === 'TWICE');
        check('24e. settle --started-at settles the OLDER of two unsettled runs of one code and leaves the newer running',
            named.exit === 0 && named.json && named.json.ok && o.state === 'settled' && o.sentence === 'the older run.' && n.state === 'running', named.stdout.slice(0, 200));
        const unknown = hw(['settle', '--code', 'TWICE', '--started-at', '2001-01-01T00:00:00.000Z', '--ledger', ledger]);
        check('24e. an unknown startedAt is refused unknown-record and settles nothing',
            unknown.exit === 1 && unknown.json && !unknown.json.ok && unknown.json.error.code === 'unknown-record' && recs()[1].state === 'running', unknown.stdout.slice(0, 200));
        const twice = hw(['settle', '--code', 'TWICE', '--started-at', older, '--ledger', ledger]);
        check('24e. naming a run that is already settled is refused already-settled, never the newer run instead',
            twice.exit === 1 && twice.json && !twice.json.ok && twice.json.error.code === 'already-settled' && recs()[1].state === 'running', twice.stdout.slice(0, 200));
        const settledDone = hw(['settle', '--code', 'DONE', '--started-at', older, '--ledger', ledger]);
        check('24e. a code whose only record is settled is refused already-settled when named by startedAt',
            settledDone.exit === 1 && settledDone.json && settledDone.json.error.code === 'already-settled', settledDone.stdout.slice(0, 200));
        const bare = hw(['settle', '--code', 'TWICE', '--started-at', '--ledger', ledger]);
        check('24e. --started-at with no value is a usage error, not a settle of some record',
            bare.exit === 1 && bare.json && !bare.json.ok && /usage/.test(bare.json.error.code) && recs()[1].state === 'running', bare.stdout.slice(0, 200));
        const plain = hw(['settle', '--code', 'TWICE', '--ledger', ledger]);
        check('24e. control: without --started-at, settle still takes the newest unsettled record',
            plain.exit === 0 && plain.json && plain.json.ok && recs()[1].state === 'settled' && recs()[1].sentence === 'the newer run.', plain.stdout.slice(0, 200));
        const help = hw(['--help']);
        check('24e. --help carries the settle line with --code and --started-at, which is how the Brain clock detects support',
            /settle --code <CODE> \[--started-at <iso>\]/.test(help.stdout), help.stdout.slice(0, 120));
    }

    // ------------------------------------------------------------ 24f. a refused login settles as auth-refused
    // `[measured 2026-10-10]` two workers ran about 50 minutes, then every turn
    // ended in a stream-json result event refusing the login, and the supervisor
    // wrote CLAUDE_EXIT=1. They settled as plain unreported and nothing named the
    // login. One planted log per pattern, each through the real script, plus
    // negatives built from the same refusal text, so a pass is not a matcher that
    // fires on any mention of a subscription.
    {
        const dir = path.join(ROOT, 'T24f');
        const ledger = path.join(dir, 'ledger.json');
        const dead = runBudgeted(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8', timeout: 20000 });
        const now = new Date().toISOString();
        const INCIDENT = 'Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access';
        const FIXTURES = {
            'subscription-disabled': INCIDENT,
            'not-logged-in': 'Not logged in · Please run /login',
            'invalid-api-key': 'Invalid API key · Please run /login',
            'oauth-expired': 'OAuth token has expired. Please obtain a new token or refresh your existing token.',
            'run-login': 'Please run /login to sign in again.',
            'auth-failed': 'Failed to authenticate: OAuth session expired and could not be refreshed',
        };
        const ev = (o) => JSON.stringify(o);
        const init = ev({ type: 'system', subtype: 'init', session_id: 's1', cwd: dir, model: 'm' });
        const result = (text, isError = true) => ev({ type: 'result', subtype: 'success', is_error: isError, num_turns: 1, result: text, session_id: 's1' });
        const said = (text) => ev({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        const mk = (code, lines, { exit = 1, reportText = null, staleReport = false } = {}) => {
            const rec = { code, pid: dead.pid, startedAt: now, log: path.join(dir, code + '.log'), report: path.join(dir, code + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' };
            write(rec.log, [init, ...lines, ...(exit === null ? [] : [`CLAUDE_EXIT=${exit}`])].join('\n') + '\n');
            if (reportText !== null) write(rec.report, reportText);
            if (staleReport) { const old = new Date(Date.now() - 3600 * 1000); fs.utimesSync(rec.report, old, old); }
            return rec;
        };
        const ids = Object.keys(FIXTURES);
        const codeOf = (id) => ('AR-' + id).slice(0, 24);
        const records = [
            ...ids.map((id) => mk(codeOf(id), [said('working on it'), result(FIXTURES[id])])),
            mk('AR-UNREP', [result(INCIDENT)]),
            mk('AR-STALE', [result(INCIDENT)], { reportText: 'RESULT AR-STALE done: an earlier run.\n', staleReport: true }),
            mk('AR-HASLINE', [result(INCIDENT)], { reportText: 'RESULT AR-HASLINE done: it wrote its report first.\n' }),
            mk('AR-NOEXIT', [result(INCIDENT)], { exit: null }),
            // Planted negatives: the incident text in prose, a refusal followed by a run that worked, and a quoted one.
            mk('NEG-PROSE', [result(`Done. The settings page banner read "${INCIDENT}", and I documented it.`, false)], { exit: 0 }),
            mk('NEG-PROSE-U', [result(`Checked the subscription notice: ${INCIDENT}`, false)], { exit: 0 }),
            mk('NEG-EARLIER', [result(INCIDENT), said('retrying'), result('All three steps done and verified.', false)], { exit: 0 }),
            mk('NEG-QUOTED', [said(result(INCIDENT))], { exit: 0 }),
        ];
        write(ledger, JSON.stringify({ version: 1, records }, null, 2) + '\n');
        const recOf = (code) => JSON.parse(read(ledger)).records.find((r) => r.code === code) || null;
        const { AUTH_REFUSAL_PATTERNS } = require(SCRIPT);
        check('24f. control: the exported pattern list has one fixture here per pattern, and the dead pid is real',
            AUTH_REFUSAL_PATTERNS.length === ids.length && AUTH_REFUSAL_PATTERNS.every((p) => ids.includes(p.id)) && Number.isInteger(dead.pid), AUTH_REFUSAL_PATTERNS.map((p) => p.id).join());

        const pre = hw(['status', '--ledger', ledger, '--json']);
        const preBy = Object.fromEntries((pre.json ? pre.json.value.records : []).map((r) => [r.code, r]));
        check('24f. before settle, status names the refusal on an exited run and on no planted negative',
            !!preBy['AR-UNREP'] && preBy['AR-UNREP'].authRefused === INCIDENT && ['NEG-PROSE', 'NEG-EARLIER', 'NEG-QUOTED'].every((c) => preBy[c] && preBy[c].authRefused === null)
                && preBy['AR-NOEXIT'] && preBy['AR-NOEXIT'].authRefused === null, JSON.stringify(preBy['AR-UNREP'] || null).slice(0, 240));

        for (const id of ids) {
            const code = codeOf(id);
            const r = hw(['settle', '--code', code, '--ledger', ledger]);
            const v = r.json && r.json.ok ? r.json.value : null;
            const rec = recOf(code);
            check(`24f. plain settle files ${id} as auth-refused, with the refusal text as its reason and the pattern that matched`,
                r.exit === 0 && !!v && v.state === 'auth-refused' && v.reason === FIXTURES[id] && v.pattern === id && v.exit === 1
                    && rec.state === 'settled' && rec.result === 'auth-refused' && rec.reason === FIXTURES[id] && rec.authPattern === id, r.stdout.slice(0, 240));
        }
        const un = hw(['settle', '--code', 'AR-UNREP', '--unreported', '--ledger', ledger]);
        check('24f. settle --unreported files a refused run as auth-refused, never unreported',
            un.exit === 0 && un.json && un.json.ok && un.json.value.state === 'auth-refused' && recOf('AR-UNREP').result === 'auth-refused' && recOf('AR-UNREP').reason === INCIDENT, un.stdout.slice(0, 240));
        const stale = hw(['settle', '--code', 'AR-STALE', '--ledger', ledger]);
        check('24f. a stale report is an earlier run\'s word, so the refusal settles the run instead of stale-report',
            stale.exit === 0 && stale.json && stale.json.ok && stale.json.value.state === 'auth-refused', stale.stdout.slice(0, 240));
        const has = hw(['settle', '--code', 'AR-HASLINE', '--ledger', ledger]);
        check('24f. a report with this run\'s RESULT line is the worker\'s word and wins over the refusal',
            has.exit === 0 && has.json && has.json.ok && has.json.value.state === 'done' && recOf('AR-HASLINE').result === 'done', has.stdout.slice(0, 240));
        const noexit = hw(['settle', '--code', 'AR-NOEXIT', '--ledger', ledger]);
        check('24f. a refusal with no exit line is not an ended run: plain settle still refuses not-exited',
            noexit.exit === 1 && noexit.json && noexit.json.error.code === 'not-exited' && recOf('AR-NOEXIT').state === 'running', noexit.stdout.slice(0, 240));

        const prose = hw(['settle', '--code', 'NEG-PROSE', '--ledger', ledger]);
        check('24f. planted negative: a normal result quoting the refusal in prose is NOT auth-refused (plain settle refuses no-result)',
            prose.exit === 1 && prose.json && prose.json.error.code === 'no-result' && recOf('NEG-PROSE').state === 'running', prose.stdout.slice(0, 240));
        const proseU = hw(['settle', '--code', 'NEG-PROSE-U', '--unreported', '--ledger', ledger]);
        check('24f. planted negative: a result mentioning "subscription" in prose settles --unreported as unreported',
            proseU.exit === 0 && proseU.json && proseU.json.ok && proseU.json.value.state === 'unreported' && recOf('NEG-PROSE-U').result === 'unreported', proseU.stdout.slice(0, 240));
        const earlier = hw(['settle', '--code', 'NEG-EARLIER', '--unreported', '--ledger', ledger]);
        check('24f. planted negative: a refusal followed by a result that worked reads the LAST result, so unreported',
            earlier.exit === 0 && earlier.json && earlier.json.ok && earlier.json.value.state === 'unreported', earlier.stdout.slice(0, 240));
        const quoted = hw(['settle', '--code', 'NEG-QUOTED', '--unreported', '--ledger', ledger]);
        check('24f. planted negative: a result event quoted inside a message is not a result event, so unreported',
            quoted.exit === 0 && quoted.json && quoted.json.ok && quoted.json.value.state === 'unreported', quoted.stdout.slice(0, 240));

        const st = hw(['status', '--ledger', ledger, '--json']);
        const by = Object.fromEntries((st.json ? st.json.value.records : []).map((r) => [r.code, r]));
        check('24f. status --json reports settledAs auth-refused with the refusal as settleReason, and no lostReason',
            !!by['AR-UNREP'] && by['AR-UNREP'].settledAs === 'auth-refused' && by['AR-UNREP'].settleReason === INCIDENT && by['AR-UNREP'].lostReason === null
                && by['NEG-PROSE-U'].settledAs === 'unreported', JSON.stringify(by['AR-UNREP'] || null).slice(0, 240));
        const human = hw(['status', '--ledger', ledger]).stdout;
        check('24f. status without --json names it settledAs=auth-refused with the refusal text',
            human.includes('AR-UNREP pid=') && /AR-UNREP [^\n]*settledAs=auth-refused \(Your organization has disabled/.test(human) && !/NEG-PROSE-U[^\n]*auth-refused/.test(human), human.slice(0, 300));
        const usage = hw(['--help']).stdout;
        check('24f. the usage text says a refused login settles as auth-refused, plain or --unreported', /settle, auth-refused: /.test(usage) && /its own\s+result, never done, stopped, failed or unreported/.test(usage.replace(/\n\s+/g, ' ')));
    }

    // ------------------------------------------------------------ 25. a worker asks by file and keeps working
    // `[measured 2026-09-22]` workers asked by exiting, so every question cost a
    // relaunch. The prompt must name ask.json and answer.json in the scratch
    // dir and forbid exiting to ask, and status must show the question as open
    // until answer.json lands, including when ask.json does not parse.
    {
        const dir = path.join(ROOT, 'T25');
        const report = path.join(dir, 'T25.report.md');
        const r = hw(['start', '--code', 'T25', '--prompt-file', PROMPT, '--log', path.join(dir, 'T25.log'), '--report', report,
            '--claude-bin', FAKE, '--ledger', path.join(dir, 'dry.json'), '--dry-run']);
        const v = r.json && r.json.ok ? r.json.value : null;
        const promptArg = v ? v.argv[v.argv.indexOf('-p') + 1] : '';
        const askFile = path.join(dir, 'T25', 'ask.json');
        const answerFile = path.join(dir, 'T25', 'answer.json');
        const workerScratch = v ? path.join(path.dirname(v.workerReport), 'T25') : '';
        const slash = (p) => p.replace(/\\/g, '/');
        check('25. the prompt names ask.json and answer.json in the outbox scratch dir',
            !!v && promptArg.includes(slash(path.join(workerScratch, 'ask.json'))) && promptArg.includes(slash(path.join(workerScratch, 'answer.json'))), promptArg.slice(-900));
        check('25. the prompt forbids exiting to ask and says to keep working', /never exit to ask/.test(promptArg) && /Keep working on everything that does not depend on it/.test(promptArg));
        check('25. the prompt still fits under PROMPT_MAX with every note', promptArg.length < PROMPT_MAX, String(promptArg.length));

        const ledger = path.join(dir, 'ledger.json');
        write(ledger, JSON.stringify({ version: 1, records: [{ code: 'T25', pid: 0, startedAt: new Date().toISOString(), log: path.join(dir, 'T25.log'), report, state: 'running' }] }));
        const ask = () => { const s = hw(['status', '--ledger', ledger, '--json']); return s.json && s.json.ok ? s.json.value.records[0] : {}; };
        const none = ask();
        check('25. no ask.json reads as ask none', none.ask === 'none' && none.askFile === askFile, JSON.stringify(none).slice(0, 200));
        write(askFile, JSON.stringify({ question: 'Seeded data or production?', options: [{ label: 'Seeded (Recommended)' }] }));
        const open = ask();
        check('25. ask.json without answer.json reads as open, with the question', open.ask === 'open' && open.question === 'Seeded data or production?', JSON.stringify(open).slice(0, 200));
        check('25. the human status line shows ask=open', /ask=open/.test(hw(['status', '--ledger', ledger]).stdout));
        write(answerFile, JSON.stringify({ label: 'Seeded (Recommended)' }));
        check('25. answer.json beside it reads as answered', ask().ask === 'answered');
        fs.rmSync(answerFile);
        write(askFile, '{ not json');
        check('25. an ask.json that does not parse is unreadable, never none', ask().ask === 'unreadable');

        const real = startFake('T25B');
        if (real.pid) waitForEnd(real.log, real.pid);
        const rec = (JSON.parse(read(real.ledger) || '{"records":[]}').records || [])[0] || {};
        // The record holds the child's process.cwd(), which the OS reports resolved: on macOS
        // /var/folders is a symlink to /private/var/folders, so ROOT and the record name one
        // directory by two spellings. Compare what each resolves to, not the strings.
        const onDisk = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
        check('25. a started record carries the cwd the worker ran in', typeof rec.cwd === 'string' && onDisk(rec.cwd) !== null && onDisk(rec.cwd) === onDisk(ROOT), `${rec.cwd} vs ${ROOT}`);
    }

    // 26. Workers run installed code. `[measured 2026-09-23]` after an install,
    // 11 of 12 workers ran this script from a worktree, and no record said so.
    {
        const dir = path.join(ROOT, 'T26');
        const ledger = path.join(dir, 'ledger.json');
        const log = path.join(dir, 'T26.log');
        const base = ['start', '--code', 'T26', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger];
        const refused = hw(base, {}, { dev: false });
        check('26. start from a checkout without --dev exits 1 with code not-installed and names --dev',
            refused.exit === 1 && !!refused.json && !refused.json.ok && refused.json.error.code === 'not-installed' && refused.json.error.message.includes('--dev'), refused.stdout.slice(0, 200));
        check('26. the refusal records nothing and spawns nothing', !fs.existsSync(ledger) && read(log) === null);
        const dryRefused = hw([...base, '--dry-run'], {}, { dev: false });
        check('26. the dry run refuses what the real start would', dryRefused.exit === 1 && !!dryRefused.json && !dryRefused.json.ok && dryRefused.json.error.code === 'not-installed');

        const repoVersion = JSON.parse(read(path.join(path.dirname(SCRIPT), '..', '.claude-plugin', 'plugin.json'))).version;
        const dry = hw([...base, '--dry-run']);
        const dv = dry.json && dry.json.ok ? dry.json.value : {};
        check('26. a --dev dry run names the checkout script, its version, installed=false and dev=true',
            dv.installed === false && dv.dev === true && dv.version === repoVersion && path.resolve(dv.script || '.') === SCRIPT, JSON.stringify({ installed: dv.installed, dev: dv.dev, version: dv.version }));

        // An installed copy: the same two files under <config>/plugins/cache/<marketplace>/autodev-core/<version>.
        const inst = path.join(ROOT, 'cfg', 'plugins', 'cache', 'autodev', 'autodev-core', '9.9.9');
        write(path.join(inst, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'autodev-core', version: '9.9.9' }));
        fs.mkdirSync(path.join(inst, 'scripts'), { recursive: true });
        for (const f of ['headless-worker.js', 'claude-paths.js', 'capacity.js', 'where-to-run.js', 'gate-records.js', 'plugin-integrity.js', 'execution-budget.js', 'worker-profiles.js', 'worker-authority.js', 'worker-authority.json', 'paid-key-guard.js', 'usage-limit-hold.js', 'ledger-lock.js', 'gate-identity.js', 'phase-tag.js', 'trusted-git.js']) fs.copyFileSync(path.join(path.dirname(SCRIPT), f), path.join(inst, 'scripts', f));
        const instScript = path.join(inst, 'scripts', 'headless-worker.js');
        // A cache-shaped path alone is no longer enough: with no install record
        // and no marketplace commit to compare against, the copy is DENIED.
        const unrecorded = hw([...base, '--dry-run'], {}, { dev: false, script: instScript });
        check('26. a cache-shaped copy with no install record is refused with integrity-denied',
            unrecorded.exit === 1 && !!unrecorded.json && !unrecorded.json.ok && unrecorded.json.error.code === 'integrity-denied', unrecorded.stdout.slice(0, 240));
        const commit = recordInstall(path.join(ROOT, 'cfg'), inst);
        const installed = hw([...base, '--dry-run'], {}, { dev: false, script: instScript });
        const iv = installed.json && installed.json.ok ? installed.json.value : {};
        check('26. the installed copy starts without --dev and names version 9.9.9',
            installed.exit === 0 && iv.installed === true && iv.dev === false && iv.version === '9.9.9', installed.stdout.slice(0, 200));
        check('26. the dry run names the integrity verdict, the commit and the launcher hash',
            !!iv.integrity && iv.integrity.verdict === 'ALLOWED' && iv.integrity.commit === commit && !!iv.integrity.launcher && iv.integrity.launcher.expected === iv.integrity.launcher.actual,
            JSON.stringify(iv.integrity || null).slice(0, 240));
        fs.appendFileSync(path.join(inst, 'scripts', 'capacity.js'), '\n// tampered\n');
        const tampered = hw([...base, '--dry-run'], {}, { dev: false, script: instScript });
        check('26. one changed byte in a loaded file is refused with integrity-denied before anything is reserved',
            tampered.exit === 1 && !!tampered.json && !tampered.json.ok && tampered.json.error.code === 'integrity-denied' && /capacity\.js/.test(tampered.json.error.message) && !fs.existsSync(ledger),
            tampered.stdout.slice(0, 240));

        const real = startFake('T26B');
        if (real.pid) waitForEnd(real.log, real.pid);
        const rec = (JSON.parse(read(real.ledger) || '{"records":[]}').records || [])[0] || {};
        check('26. a started record names the version and script that ran, and dev',
            rec.version === repoVersion && path.resolve(rec.script || '.') === SCRIPT && rec.dev === true, JSON.stringify({ version: rec.version, dev: rec.dev }));
        const st = hw(['status', '--ledger', real.ledger]);
        check('26. the status line names the version and (dev)', st.stdout.includes(`version=${repoVersion}(dev)`), st.stdout.slice(0, 240));
    }

    // 27. The ledger code travels into the prompt verbatim. `[measured 2026-09-23]`
    // reports ended `RESULT DESIGN done:` for the ledger code W2-DESIGN, because the
    // prompt said `RESULT <CODE>` and the worker picked a code of its own.
    {
        const dir = path.join(ROOT, 'T27');
        const report = path.join(dir, 'W2-DESIGN.report.md');
        const r = hw(['start', '--code', 'W2-DESIGN', '--prompt-file', PROMPT, '--log', path.join(dir, 'W2-DESIGN.log'), '--report', report,
            '--claude-bin', FAKE, '--ledger', path.join(dir, 'dry.json'), '--dry-run']);
        const v = r.json && r.json.ok ? r.json.value : null;
        const promptArg = v ? v.argv[v.argv.indexOf('-p') + 1] : '';
        check('27. the prompt names the report and its RESULT line with the exact ledger code',
            promptArg.includes('RESULT W2-DESIGN done|stopped|failed: <one sentence>') && !!v
            && promptArg.includes(`RESULT: the last line of ${v.workerReport.replace(/\\/g, '/')}`), promptArg.slice(-1400));
        check('27. no placeholder code is left, and the ask note ends RESULT W2-DESIGN stopped',
            !/<CODE>/.test(promptArg) && promptArg.includes('RESULT W2-DESIGN stopped'));
        const denied = ['Production Deploy', 'Secret-Store Writes', 'Production Reads', 'Modify Shared Resources'];
        check('27. the prompt names the four classifier-denied action classes and a Release window, before the HEADLESS note',
            denied.every((c) => promptArg.includes(c)) && promptArg.indexOf('Release window') > 0
            && promptArg.indexOf('Release window') < promptArg.indexOf(HEADLESS_NOTE) && promptArg.endsWith(HEADLESS_NOTE + '\n'));
        check('27. the prompt still fits under PROMPT_MAX', promptArg.length < PROMPT_MAX, String(promptArg.length));
    }

    // 28. A RESULT line for another code is reported as that, not as a bare unparseable.
    {
        const s = synthRun('W2-DESIGN', { logText: 'CLAUDE_EXIT=0\n', reportText: 'notes\nRESULT DESIGN done: the design landed.\n' });
        const st = hw(['status', '--ledger', s.ledger, '--json']);
        const rec = st.json && st.json.ok ? st.json.value.records[0] : {};
        check('28. status keeps result unparseable and names the code it found',
            rec.result === 'unparseable' && rec.resultCodeFound === 'DESIGN', JSON.stringify(rec).slice(0, 200));
        check('28. the human status line says RESULT line found for a different code',
            /result=unparseable \(RESULT line found for a different code: DESIGN\)/.test(hw(['status', '--ledger', s.ledger]).stdout));
        const r = hw(['settle', '--code', 'W2-DESIGN', '--ledger', s.ledger]);
        check('28. settle refuses no-result and names the other code', r.exit === 1 && !!r.json && !r.json.ok && r.json.error.code === 'no-result'
            && /RESULT line found for a different code/.test(r.json.error.message) && r.json.error.message.includes('RESULT DESIGN'), r.stdout.slice(0, 260));
        const plain = synthRun('W2-PLAIN', { logText: 'CLAUDE_EXIT=0\n', reportText: 'no result line here\n' });
        const p = hw(['status', '--ledger', plain.ledger, '--json']);
        const prec = p.json && p.json.ok ? p.json.value.records[0] : {};
        check('28. a report with no RESULT line at all names no other code', prec.result === 'unparseable' && prec.resultCodeFound === null);
    }
    // 29. A supervisor pid that another image holds, within this boot. `[measured 2026-09-24]`
    // pid 62756 had been reused by msedgewebview2.exe, kill(pid, 0) answered alive,
    // and the ledger kept the worker as running. Pure over injected lookups first,
    // then through the CLI and the real lookup.
    {
        const { pidImage, supervisorLiveness, isSupervisorImage, lostReason, recordStatus } = require(SCRIPT);
        const out = (stdout, status = 0) => () => ({ status, stdout });
        check('29. pidImage reads the image from a tasklist CSV row for that pid',
            pidImage(62756, out('"msedgewebview2.exe","62756","Console","1","45,000 K"\r\n'), 'win32') === 'msedgewebview2.exe');
        check('29. pidImage answers null for no match, a row for another pid, a failed run and a non-pid',
            pidImage(62756, out('INFO: No tasks are running which match the specified criteria.\r\n'), 'win32') === null
            && pidImage(62756, out('"node.exe","6275","Console","1","1 K"\r\n'), 'win32') === null
            && pidImage(62756, out('', 1), 'win32') === null
            && pidImage(0, out('"node.exe","0"\r\n'), 'win32') === null);
        check('29. pidImage reads a posix ps comm path as its basename', pidImage(5, out('/usr/local/bin/node\n'), 'linux') === 'node');
        const rec = { pid: process.pid, supervisorImage: 'node.exe' };
        check('29. another image is reused, the supervisor image and an unreadable one stay alive',
            supervisorLiveness(rec, { image: () => 'msedgewebview2.exe' }) === 'reused'
            && supervisorLiveness(rec, { image: () => 'node.exe' }) === 'alive'
            && supervisorLiveness(rec, { image: () => null }) === 'unknown');
        check('29. a record written before supervisorImage existed expects node',
            isSupervisorImage({}, 'node.exe') && isSupervisorImage({}, 'node') && !isSupervisorImage({}, 'msedgewebview2.exe'));
        const boot = Date.now() - os.uptime() * 1000;
        const now = { ...rec, code: 'REUSED', startedAt: new Date().toISOString(), log: path.join(ROOT, 'no-such.log'), report: path.join(ROOT, 'no-such.report.md') };
        const why = lostReason(now, boot, () => 'alive', () => 'msedgewebview2.exe');
        check('29. lostReason proves a reused pid lost and names both images', /is now msedgewebview2\.exe, not the supervisor \(node\.exe\)/.test(why || ''), why);
        check('29. lostReason under the supervisor image is not proof', lostReason(now, boot, () => 'alive', () => 'node.exe') === null);
        check('29. recordStatus reads a reused pid as process unknown', recordStatus(now, boot, () => 'msedgewebview2.exe').process === 'unknown');

        // This suite's own pid, recorded as if its supervisor had been another image.
        const dir = path.join(ROOT, 'reused');
        const ledger = path.join(dir, 'ledger.json');
        const own = path.basename(process.execPath).toLowerCase();
        const mk = (code, supervisorImage) => ({ code, pid: process.pid, supervisorImage, startedAt: new Date().toISOString(), log: path.join(dir, code + '.log'), report: path.join(dir, code + '.report.md'), promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default', state: 'running' });
        write(ledger, JSON.stringify({ version: 1, records: [mk('STRANGER', 'claude-supervisor.exe'), mk('OWNIMAGE', own)] }, null, 2) + '\n');
        const st = hw(['status', '--ledger', ledger, '--json']);
        const byCode = Object.fromEntries((st.json && st.json.ok ? st.json.value.records : []).map((r) => [r.code, r]));
        check('29. status: a live pid under another image is unknown, and the control under its own image is running',
            !!byCode.STRANGER && byCode.STRANGER.process === 'unknown' && !!byCode.OWNIMAGE && byCode.OWNIMAGE.process === 'running',
            JSON.stringify([byCode.STRANGER && byCode.STRANGER.process, byCode.OWNIMAGE && byCode.OWNIMAGE.process]));
        const lost = hw(['settle', '--code', 'STRANGER', '--lost', '--ledger', ledger]);
        check('29. settle --lost settles the reused pid and names the image that holds it',
            lost.exit === 0 && !!lost.json && lost.json.ok && lost.json.value.state === 'lost'
            && lost.json.value.reason.includes(`is now ${own}, not the supervisor (claude-supervisor.exe)`), lost.stdout.slice(0, 240));
        const ctl = hw(['settle', '--code', 'OWNIMAGE', '--lost', '--ledger', ledger]);
        check('29. control: settle --lost still refuses a pid its own image holds',
            ctl.exit === 1 && !!ctl.json && !ctl.json.ok && ctl.json.error.code === 'not-lost', ctl.stdout.slice(0, 200));
        const self = hw(['selftest']);
        check('29. selftest reads its own image', self.exit === 0 && !!self.json && self.json.ok && self.json.value.cases.ownImage === own,
            JSON.stringify(self.json && self.json.value && self.json.value.cases));
    }

    // ------------------------------------------------------------ 30. runs from before start moved files aside
    // `[measured 2026-09-24]` 17 of 182 live records had a later run at their
    // code, from before start moved an earlier run's files aside. All 17 shared
    // the later run's report path and 15 its log, and every run at a code shares
    // the scratch dir. So status gave each earlier record the later run's
    // question, result and exit. A later record at the code and scratch dir now
    // supersedes the earlier one, and a shared path is read as the later run's.
    {
        const dir = path.join(ROOT, 'T30');
        const ledger = path.join(dir, 'ledger.json');
        const log = path.join(dir, 'LEGACY.log');
        const report = path.join(dir, 'LEGACY.report.md');
        const t = (h) => new Date(Date.now() - h * 3600 * 1000).toISOString();
        const base = { promptFile: PROMPT, configDir: null, model: null, permissionMode: 'default' };
        const first = { ...base, code: 'LEGACY', pid: 1, startedAt: t(3), log, report, state: 'settled', result: 'stopped', sentence: 'the first run stopped.', exit: 3, settledAt: t(2.5) };
        const noExit = { ...base, code: 'LEGACY', pid: 1, startedAt: t(2), log, report, state: 'settled', result: 'lost', reason: 'before this boot', settledAt: t(1.5) };
        const last = { ...base, code: 'LEGACY', pid: 1, startedAt: t(1), log, report, state: 'settled', result: 'done', sentence: 'PR 7 green.', exit: 0, settledAt: t(0.5) };
        const otherDir = path.join(dir, 'elsewhere');
        const control = { ...base, code: 'LEGACY', pid: 1, startedAt: t(0.2), log: path.join(otherDir, 'LEGACY.log'), report: path.join(otherDir, 'LEGACY.report.md'), state: 'settled', result: 'stopped', exit: 0, settledAt: t(0.1) };
        write(log, 'CLAUDE_EXIT=0\n');
        write(report, 'RESULT LEGACY done: PR 7 green.\n');
        write(path.join(dir, 'LEGACY', 'ask.json'), JSON.stringify({ question: 'Which base, on the last run?' }));
        write(control.log, 'CLAUDE_EXIT=0\n');
        write(control.report, 'RESULT LEGACY stopped: a run in another report dir.\n');
        write(path.join(otherDir, 'LEGACY', 'ask.json'), JSON.stringify({ question: 'Its own question?' }));
        write(ledger, JSON.stringify({ version: 1, records: [first, noExit, last, control] }, null, 2) + '\n');
        const st = hw(['status', '--ledger', ledger, '--json']);
        const rows = st.json && st.json.ok ? st.json.value.records : [];
        const [r1, r2, r3, r4] = rows;
        check('30. status reads all four records', rows.length === 4, JSON.stringify(rows.map((r) => r.startedAt)));
        check('30. an earlier run that shares the later run\'s report reads result superseded, with no sentence and no report path',
            !!r1 && r1.result === 'superseded' && r1.sentence === null && r1.report === null && r1.settledAs === 'stopped', JSON.stringify(r1).slice(0, 300));
        check('30. and keeps the exit settle recorded, not the later run\'s exit line', !!r1 && r1.exit === 3 && r1.process === 'exited' && r1.log === null, JSON.stringify(r1).slice(0, 300));
        check('30. with no recorded exit it reads exit none and process unknown, never the later run\'s 0',
            !!r2 && r2.exit === null && r2.process === 'unknown' && r2.result === 'superseded', JSON.stringify(r2).slice(0, 300));
        check('30. both earlier runs read ask superseded by the last one, with no question',
            [r1, r2].every((r) => !!r && r.ask === 'superseded' && r.question === null && r.askFile === null) && !!r1 && r1.supersededBy === last.startedAt && r2.supersededBy === last.startedAt,
            JSON.stringify([r1 && r1.supersededBy, r2 && r2.supersededBy]));
        check('30. the last run reads its own report, exit and open question',
            !!r3 && r3.result === 'done' && r3.exit === 0 && r3.ask === 'open' && r3.question === 'Which base, on the last run?' && r3.supersededBy === null, JSON.stringify(r3).slice(0, 300));
        check('30. control: the same code under another report dir is not superseded by it, nor supersedes it',
            !!r4 && r4.supersededBy === null && r4.ask === 'open' && r4.question === 'Its own question?' && r4.result === 'stopped', JSON.stringify(r4).slice(0, 300));
        const lines = hw(['status', '--ledger', ledger]).stdout.split('\n').filter((l) => l.startsWith('LEGACY '));
        check('30. the status lines show ask=open twice, once per scratch dir, and name who superseded the earlier two',
            lines.length === 4 && lines.filter((l) => / ask=open\b/.test(l)).length === 2
            && lines.slice(0, 2).every((l) => / ask=superseded\b/.test(l) && / result=superseded\b/.test(l) && l.includes(`supersededBy=${last.startedAt}`)),
            JSON.stringify(lines));
    }

    // 32. A start whose earlier run files cannot be moved aside refuses, puts back what moved, and
    // cancels the attempt it reserved in the execution budget, so the reservation is not charged.
    // A preload makes every rename to a ".prev-" name fail with EPERM, as a locked file does on Windows.
    {
        const dir = path.join(ROOT, 'ASIDE');
        fs.mkdirSync(dir, { recursive: true });
        const log = path.join(dir, 'worker.log');
        const ledger = path.join(dir, 'ledger.json');
        const budgetLedger = path.join(dir, 'budget.json');
        fs.writeFileSync(log, 'an earlier run\n', 'utf8');
        const preload = path.join(dir, 'rename-fails.js');
        fs.writeFileSync(preload, [
            "const fs = require('fs');",
            'const real = fs.renameSync;',
            "fs.renameSync = (from, to) => { if (String(to).includes('.prev-')) { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; } return real(from, to); };",
        ].join('\n') + '\n', 'utf8');
        const res = hw(['start', '--code', 'ASIDE', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger,
            '--attempt-id', 'aside-1', '--budget-ledger', budgetLedger],
        { NODE_OPTIONS: `--require "${preload.split(path.sep).join('/')}"` });
        const err = res.json && res.json.ok === false ? res.json.error : null;
        check('32. a move-aside that fails refuses the start with move-aside-failed, naming the rename error',
            !!err && err.code === 'move-aside-failed' && /EPERM/.test(err.message), JSON.stringify(res.json).slice(0, 300));
        check('32. the earlier run file is still where it was', fs.existsSync(log) && fs.readFileSync(log, 'utf8') === 'an earlier run\n');
        let attempt = null;
        try { attempt = JSON.parse(fs.readFileSync(budgetLedger, 'utf8')).attempts['aside-1'] || null; } catch { /* reported below */ }
        check('32. the budget reservation is cancelled, charged nothing, and says why',
            !!attempt && attempt.state === 'cancelled' && attempt.charged && attempt.charged.usd === 0 && /moved aside/.test(attempt.reason || ''),
            JSON.stringify(attempt).slice(0, 300));
        let rec = [];
        try { rec = JSON.parse(fs.readFileSync(ledger, 'utf8')).records || []; } catch { /* no ledger written is also no record */ }
        check('32. no worker record is left for the refused start', !rec.some((r) => r.code === 'ASIDE'), JSON.stringify(rec).slice(0, 200));
    }

    // 33. The outbox. `[measured 2026-10-30]` the CLI refused 40 of 48 workers' report writes under
    // ~/.claude, and five that wrote <worktree>.REPORT.md instead were never read. A worker now writes
    // into an outbox its supervisor copies to the ledger, and a report left in a known fallback place
    // is adopted at the run's end. Each run goes through the real supervisor and the fake binary.
    {
        const dir = path.join(ROOT, 'T33');
        const outboxOf = (code) => path.join(dir, 'outbox', code);
        const run = (code, { writes = null, text = '', cwd = dir } = {}) => {
            const report = path.join(dir, 'reports', `${code}.md`);
            const s = startFake(code, { report: writes, reportText: text, extraArgs: ['--report', report, '--outbox', outboxOf(code), '--cwd', cwd, '--budget-ledger', path.join(dir, 'budget', `${code}.json`)] });
            const end = s.pid ? waitForEnd(s.log, s.pid) : { ending: 'no-start', text: s.res.stdout };
            return { ...s, report, end };
        };
        const settleOf = (s, code) => hw(['settle', '--code', code, '--ledger', s.ledger]);

        // A: the worker writes its outbox report, and the ledger path holds the same text at the end.
        const a = run('OBOX', { writes: path.join(outboxOf('OBOX'), 'OBOX.md'), text: 'Did the work.\nRESULT OBOX done: copied from the outbox.\n' });
        check('33. a report written to the outbox lands at the ledger path before the exit line',
            a.end.ending === 'exit-line' && read(a.report) === 'Did the work.\nRESULT OBOX done: copied from the outbox.\n', JSON.stringify({ ending: a.end.ending, report: read(a.report) }));
        check('33. a synced report is a copy, not an adoption', !/REPORT_ADOPTED=/.test(a.end.text), a.end.text.slice(-300));
        const sa = settleOf(a, 'OBOX');
        check('33. it settles done with the outbox sentence', sa.json && sa.json.ok && sa.json.value.state === 'done' && sa.json.value.sentence === 'copied from the outbox.', sa.stdout.slice(0, 300));

        // B: the worker wrote <cwd>/.claude/worktrees/<code>.REPORT.md, the place five refused workers chose.
        const repo = path.join(dir, 'repo B');
        const sibling = path.join(repo, '.claude', 'worktrees', 'SIBREP.REPORT.md');
        fs.mkdirSync(path.dirname(sibling), { recursive: true });
        const b = run('SIBREP', { writes: sibling, text: 'RESULT SIBREP done: written beside the worktree.\n', cwd: repo });
        check('33. a report beside the worktree is adopted, and the log names it before the exit line',
            b.end.ending === 'exit-line' && new RegExp(`REPORT_ADOPTED=${sibling.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\nCLAUDE_EXIT=0`).test(b.end.text), b.end.text.slice(-300));
        const sb = settleOf(b, 'SIBREP');
        check('33. the adopted report settles done', sb.json && sb.json.ok && sb.json.value.state === 'done', sb.stdout.slice(0, 300));

        // C: a fallback file whose RESULT line names another code is not this run's report.
        const repoC = path.join(dir, 'repo C');
        const wrongCode = path.join(repoC, '.claude', 'worktrees', 'WRONGC.REPORT.md');
        fs.mkdirSync(path.dirname(wrongCode), { recursive: true });
        const c = run('WRONGC', { writes: wrongCode, text: 'RESULT OTHER done: another worker.\n', cwd: repoC });
        check('33. control: a fallback file with another code is not adopted, and the ledger path stays empty',
            c.end.ending === 'exit-line' && !/REPORT_ADOPTED=/.test(c.end.text) && read(c.report) === null, c.end.text.slice(-200));

        // D: an outbox report left by an earlier run is moved aside, never copied as this run's.
        const staleFile = path.join(outboxOf('STALEOB'), 'STALEOB.md');
        write(staleFile, 'RESULT STALEOB done: an earlier run.\n');
        const past = new Date(Date.now() - 3600 * 1000);
        fs.utimesSync(staleFile, past, past);
        const d = run('STALEOB');
        const aside = fs.existsSync(outboxOf('STALEOB')) ? fs.readdirSync(outboxOf('STALEOB')).filter((n) => /^STALEOB\.prev-.*\.md$/.test(n)) : [];
        check('33. an earlier run\'s outbox report is moved aside and never reaches the ledger path',
            d.end.ending === 'exit-line' && read(d.report) === null && !fs.existsSync(staleFile) && aside.length === 1, JSON.stringify({ aside, report: read(d.report) }));

        // E: with no supervisor to adopt it, status still names the fallback report and settle refuses past it.
        const repoE = path.join(dir, 'repo E');
        const lostSibling = path.join(repoE, '.claude', 'worktrees', 'NOSUP.REPORT.md');
        write(lostSibling, 'RESULT NOSUP done: nobody adopted me.\n');
        const ledgerE = path.join(dir, 'ledger-e.json');
        const logE = path.join(dir, 'NOSUP.log');
        write(logE, 'CLAUDE_EXIT=0\n');
        write(ledgerE, JSON.stringify({ version: 1, records: [{ code: 'NOSUP', pid: 0, startedAt: new Date(Date.now() - 60000).toISOString(), log: logE, report: path.join(dir, 'reports', 'NOSUP.md'), cwd: repoE, state: 'running' }] }));
        const st = hw(['status', '--ledger', ledgerE, '--json']);
        const recE = st.json && st.json.ok ? st.json.value.records[0] : {};
        check('33. status names a report beside the worktree as misplaced', recE.misplacedReport === lostSibling, JSON.stringify(recE).slice(0, 300));
        const unrep = hw(['settle', '--code', 'NOSUP', '--ledger', ledgerE, '--unreported']);
        check('33. settle --unreported refuses it with misplaced-report', unrep.json && unrep.json.ok === false && unrep.json.error.code === 'misplaced-report', unrep.stdout.slice(0, 300));

        // F: while a run is live, ask.json travels to the ledger and answer.json back to the worker.
        const H = require(SCRIPT);
        const o = { code: 'ASKOB', report: path.join(dir, 'reports', 'ASKOB.md'), outbox: outboxOf('ASKOB') };
        const w = H.workerPaths(o);
        const since = Date.now();
        write(path.join(w.scratch, 'ask.json'), '{"question":"Seeded or production?"}');
        const seen = new Map();
        const copied = H.syncOutbox(o, since, seen);
        check('33. syncOutbox copies ask.json from the outbox to the ledger scratch dir',
            read(path.join(dir, 'reports', 'ASKOB', 'ask.json')) === '{"question":"Seeded or production?"}' && copied.length === 1, JSON.stringify(copied));
        check('33. an unchanged file is not copied twice', H.syncOutbox(o, since, seen).length === 0);
        write(path.join(dir, 'reports', 'ASKOB', 'answer.json'), '{"label":"Seeded"}');
        H.syncOutbox(o, since, seen);
        check('33. answer.json travels back to the outbox scratch dir', read(path.join(w.scratch, 'answer.json')) === '{"label":"Seeded"}');
        // An outbox report older than the run is an earlier run's, even when nothing moved it aside.
        const old = { code: 'OLDOB', report: path.join(dir, 'reports', 'OLDOB.md'), outbox: outboxOf('OLDOB') };
        const oldReport = H.workerPaths(old).report;
        write(oldReport, 'RESULT OLDOB done: an earlier run\n');
        const before = new Date(Date.now() - 60000);
        fs.utimesSync(oldReport, before, before);
        const oldCopied = H.syncOutbox(old, Date.now(), new Map());
        check('33. syncOutbox skips an outbox report written before the run started',
            oldCopied.length === 0 && !fs.existsSync(old.report), JSON.stringify(oldCopied));
        check('33. control: the same report touched now is copied', (fs.utimesSync(oldReport, new Date(), new Date()), H.syncOutbox(old, Date.now() - 500, new Map())).length === 1);
    }
    // 34. A paid key in the env the worker would receive bills per token, not the subscription.
    // start refuses it, dry run included, naming the variable and never the value, with nothing
    // reserved or spawned. AUTODEV_ALLOW_PAID_KEY=1 is the explicit opt-in.
    {
        const dir = path.join(ROOT, 'paid key');
        const log = path.join(dir, 'w.log');
        const ledger = path.join(dir, 'ledger.json');
        const base = ['start', '--code', 'PAIDK', '--prompt-file', PROMPT, '--log', log, '--claude-bin', FAKE, '--ledger', ledger];
        const CANARY = 'sk-ant-canary-value-for-the-suite';
        const dry = hw([...base, '--dry-run'], { ANTHROPIC_API_KEY: CANARY });
        check('34. a dry run with ANTHROPIC_API_KEY set is refused with code paid-key-refused, naming the variable',
            dry.exit === 1 && dry.json && dry.json.ok === false && dry.json.error.code === 'paid-key-refused' && /ANTHROPIC_API_KEY/.test(dry.json.error.message), dry.stdout.slice(0, 200));
        check('34. the refusal never prints the key value', !(dry.stdout + dry.stderr).includes(CANARY));
        const bedrock = hw([...base, '--dry-run'], { CLAUDE_CODE_USE_BEDROCK: '1' });
        check('34. CLAUDE_CODE_USE_BEDROCK=1 is refused too', bedrock.exit === 1 && bedrock.json && bedrock.json.error && bedrock.json.error.code === 'paid-key-refused' && /CLAUDE_CODE_USE_BEDROCK/.test(bedrock.json.error.message));
        const real = hw(base, { ANTHROPIC_AUTH_TOKEN: CANARY });
        check('34. a real start is refused before anything is reserved or spawned', real.exit === 1 && real.json && real.json.error && real.json.error.code === 'paid-key-refused' && !fs.existsSync(ledger) && read(log) === null, real.stdout.slice(0, 200));
        const allowed = hw([...base, '--dry-run'], { ANTHROPIC_API_KEY: CANARY, AUTODEV_ALLOW_PAID_KEY: '1' });
        check('34. AUTODEV_ALLOW_PAID_KEY=1 lets the dry run through, and the budget reads it as api billing',
            allowed.exit === 0 && allowed.json && allowed.json.ok && allowed.json.value.budget.billing === 'api', allowed.stdout.slice(0, 200));
        const off = hw([...base, '--dry-run'], { CLAUDE_CODE_USE_VERTEX: '0' });
        check('34. a flag set to 0 is not a paid key', off.exit === 0 && off.json && off.json.ok, off.stdout.slice(0, 200));
        const dropped = hw([...base, '--dry-run'], { OPENAI_API_KEY: CANARY });
        check('34. a paid name the allowlist drops never reaches the child, so it does not block the start', dropped.exit === 0 && dropped.json && dropped.json.ok, dropped.stdout.slice(0, 200));
    }
} finally {
    // Kill by pid, never by pattern; a dead pid is the expected answer here.
    // The logs are scanned first so a supervisor that start never printed
    // (one spawned behind a refusal) is tracked and killed too.
    trackSupervisorsFromLogs(ROOT);
    let killed = 0;
    for (const pid of supervisors) { try { process.kill(pid); killed++; } catch { /* already gone */ } }
    sleep(300);
    try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a handle may still be closing; leave it to the OS temp cleanup */ }
    console.log(`\ncleanup: ${supervisors.length} supervisor pid(s) tracked, ${killed} still alive at the end and killed by pid`);
}

console.log(`\n${tally(pass, fail, infra)}`);
console.log(`subject: ${path.relative(path.resolve(__dirname, '..'), SCRIPT)}, driven as a subprocess ${pass + fail} assertion(s) over 34 numbered cases; `
    + 'every worker ran through a fake binary under a temp root whose name carries a space.');
if (fail) console.log(`failed: ${failures.join(' | ')}`);
if (infra) console.log(`indeterminate: ${indeterminate.join(' | ')}`);
process.exitCode = exitCode(fail, infra);
