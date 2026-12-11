#!/usr/bin/env node
// Suite for plugins/autodev-core/scripts/fleet-notify.js
//
// This is the one script in the fleet set that reaches a human directly: every
// pass can put a Windows toast on the screen. That makes both failure modes
// expensive and neither of them loud.
//
//   TOO MANY   a notifier that repeats itself gets muted, and a muted notifier
//              is worse than none because it also stops you checking manually.
//              The dedup key is sessionId + askedAt, so a rescan of the same
//              open panel must be silent.
//   TOO FEW    a session that unblocks and later re-blocks must notify again.
//              That needs the state PRUNED, and persisted, on a pass where
//              nothing fired. Returning early there without writing was a real
//              bug — the subject's own comment records it — and nothing about
//              the symptom is visible: the toast that never arrives leaves no
//              trace anywhere.
//
// The re-block fixture below re-uses the ORIGINAL askedAt on purpose. With a
// fresh timestamp the re-block notifies whether or not the prune persisted, so
// the assertion would pass against exactly the bug it exists to catch.
//
// METHOD. Every case drives the subject as a SUBPROCESS through a tiny driver
// written into the fixture tree, which calls the script's own `setNotifier`
// seam and counts what it was handed. Nothing here requires the subject into
// this process: STATE, the transcript root and the desktop session store are
// all resolved at module load from the environment, so they have to reach a
// child's env to be redirected.
//
// HERMETIC BY CONSTRUCTION. Each case gets its own fixture HOME holding its own
// transcripts and its own desktop session records, so no assertion depends on
// this machine's live sessions, and a quiet day cannot turn the suite green by
// accident. AUTODEV_FLEET_STATE deliberately points somewhere the default
// HOME-relative path would NOT resolve to, and the default path is asserted
// absent: if the override were ignored the suite fails loudly rather than
// writing into the live notifier's dedup memory.
//
// A WORKER'S ASK is the second thing that notifies: an ask.json under runs/ or
// beside a headless worker's report. The page (fleet-view.js) already showed
// those, so the case that matters is the two DISAGREEING. The ask section runs
// the page's own `list --json` over the same fixture and compares the ask files
// it shows with the ones the notifier recorded, file for file.
//
// FOUR THINGS ARE NOT PINNED HERE, deliberately, so nobody reads this file as
// full coverage of the script:
//   - the real toast. Delivery goes through powershell + toast.ps1 and firing
//     one to prove a test passed is precisely the noise the min-age threshold
//     exists to prevent. `--dry` is exercised instead, which is the same
//     toast() function up to the last call.
//   - `--test`, for the same reason.
//   - `--watch`, which only wraps pass() in a try/catch on a timer.
//   - the non-Windows stderr branch of toast(), and main()'s missing-toast.ps1
//     guard. Both key on values a child process cannot be given a different
//     answer for (process.platform, a file that ships beside the script).
//
// Run: node tooling/test-fleet-notify.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'fleet-notify.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-notify-'));
const DRIVER = path.join(ROOT, 'drive-notify.js');
const VIEW = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'fleet-view.js');
const HW = require(path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'headless-worker.js'));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
    console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${name}${cond ? '' : ' - ' + detail}`);
    if (cond) passed++; else failed++;
}

// --- fixture construction ------------------------------------------------

// A fresh HOME per case. The transcript root, the heartbeat store and (via
// APPDATA) the desktop session store all hang off it.
function makeHome(name) {
    const home = path.join(ROOT, name);
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'proj'), { recursive: true });
    fs.mkdirSync(path.join(home, 'appdata', 'Claude', 'claude-code-sessions'), { recursive: true });
    return home;
}

const transcript = (home, id) => path.join(home, '.claude', 'projects', 'proj', id + '.jsonl');
// NOT under `home/.claude/fleet` — see the header. The default would resolve
// there, so pointing the override elsewhere is what makes it observable.
const stateFile = (home) => path.join(home, 'state', '.notified.json');
const markerFile = (home) => path.join(home, 'state', '.notify-last-run.json');
const defaultStateFile = (home) => path.join(home, '.claude', 'fleet', '.notified.json');

// Realistic session ids: eight of one hex digit, in the UUID shape the rest of
// the fleet tooling expects.
const sid = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

/** Append an unanswered AskUserQuestion — i.e. block the session. */
function block(home, id, { at, callId = 'tu_1', question = null, options = 0 } = {}) {
    const questions = question === null ? [] : [{
        question,
        header: 'Ship',
        multiSelect: false,
        options: Array.from({ length: options }, (_, i) => ({ label: 'opt' + i, description: 'd' + i })),
    }];
    fs.appendFileSync(transcript(home, id), JSON.stringify({
        sessionId: id, cwd: '/fixture/project', gitBranch: 'main', timestamp: at,
        type: 'assistant',
        message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: callId, name: 'AskUserQuestion', input: { questions } }],
        },
    }) + '\n', 'utf8');
}

/** Append the tool_result that answers a panel — i.e. unblock the session. */
function answer(home, id, callId) {
    fs.appendFileSync(transcript(home, id), JSON.stringify({
        sessionId: id, cwd: '/fixture/project', timestamp: new Date().toISOString(),
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: 'ok' }] },
    }) + '\n', 'utf8');
}

/** A desktop session record, which is where a toast's title comes from. */
function desktop(home, id, title) {
    fs.writeFileSync(
        path.join(home, 'appdata', 'Claude', 'claude-code-sessions', 'local_' + id + '.json'),
        JSON.stringify({
            sessionId: 'local_' + id, cliSessionId: id, title,
            isArchived: false, lastActivityAt: Date.now(), originCwd: '/fixture/project',
        }) + '\n', 'utf8');
}

const autodev = (home) => path.join(home, '.claude', 'autodev');

/** A runs/ job its launcher still calls running, with an open ask.json. */
function runAsk(home, job, q) {
    const dir = path.join(autodev(home), 'runs', job, '2026-09-24T00-00-00-000Z');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({
        job, cwd: '/fixture/project', state: 'running', started: minutesAgo(5),
    }) + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'ask.json'), JSON.stringify(q) + '\n', 'utf8');
    return path.join(dir, 'ask.json');
}

/**
 * A headless worker that asked and then stopped, which is what the ask note
 * tells one to do when nothing independent is left. Its ask.json lives in the
 * scratch dir named by its code, beside its report.
 */
function headlessAsk(home, code, q, startedAt = minutesAgo(5)) {
    const wdir = path.join(home, 'workers');
    fs.mkdirSync(path.join(wdir, code), { recursive: true });
    const rec = {
        code, pid: 0, startedAt, cwd: '/fixture/project', state: 'running',
        log: path.join(wdir, code + '.jsonl'), report: path.join(wdir, code + '.report.md'), promptFile: path.join(wdir, code + '.md'),
    };
    fs.writeFileSync(rec.promptFile, `# ${code} brief\n`, 'utf8');
    fs.writeFileSync(rec.log, 'CLAUDE_EXIT=0\n', 'utf8');
    fs.writeFileSync(rec.report, `RESULT ${code} stopped: waiting on an answer\n`, 'utf8');
    const ledger = path.join(autodev(home), 'headless-workers.json');
    const cur = readJson(ledger) || { version: 1, records: [] };
    cur.records.push(rec);
    fs.mkdirSync(autodev(home), { recursive: true });
    fs.writeFileSync(ledger, JSON.stringify(cur) + '\n', 'utf8');
    fs.writeFileSync(path.join(wdir, code, 'ask.json'), JSON.stringify(q) + '\n', 'utf8');
    return path.join(wdir, code, 'ask.json');
}

// --- driving the subject -------------------------------------------------

// The quota tripwire is OFF for every case that does not write a stub for it,
// so no fixture pass reads this machine's transcripts or its tripwire state.
const quotaStub = (home) => path.join(home, 'stub-tripwire.js');
const quotaState = (home) => path.join(home, 'state', 'quota-tripwire-state.json');

function envFor(home, extra = {}) {
    const env = { ...process.env };
    // AUTODEV_FLEET_DIR would move the heartbeat store out of the fixture.
    // The other two would point the clock check at the live runtime.
    for (const k of Object.keys(env)) if (/^(AUTODEV_FLEET_DIR|AUTODEV_RUNTIME_DIR|BRAIN_CLOCK_CLAUDE_DIR)$/i.test(k)) delete env[k];
    return Object.assign(env, {
        HOME: home,
        USERPROFILE: home,
        APPDATA: path.join(home, 'appdata'),
        AUTODEV_FLEET_STATE: stateFile(home),
        AUTODEV_QUOTA_TRIPWIRE: fs.existsSync(quotaStub(home)) ? quotaStub(home) : 'off',
        AUTODEV_QUOTA_STATE: quotaState(home),
        AUTODEV_FLEET_CONFIG_DIRS: '',
    }, extra);
}

// mode: 'count' records what the notifier was handed; 'throw' records it and
// then fails, standing in for a toast the OS refused; 'real' installs no
// notifier at all and so runs the shipped toast() — which is why the driver
// refuses that mode without --dry.
const drive = (home, mode, flags = [], extra = {}) => spawnSync(
    process.execPath, [DRIVER, SUBJECT, mode, ...flags],
    { encoding: 'utf8', env: envFor(home, extra), windowsHide: true },
);

const outOf = (r) => (r.stdout || '');
const toastsIn = (r) => outOf(r).split('\n').filter((l) => l.startsWith('TOAST|'))
    .map((l) => { const p = l.slice(6).split('|'); return { title: p[0], body: p.slice(1).join('|') }; });
const firedIn = (r) => { const m = outOf(r).match(/^FIRED (\d+)$/m); return m ? Number(m[1]) : NaN; };
const popIn = (r) => {
    const m = outOf(r).match(/(\d+) transcripts, (\d+) blocked, (\d+) asking, (\d+) new/);
    return m ? { transcripts: +m[1], blocked: +m[2], asking: +m[3], fresh: +m[4] } : null;
};
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const summarise = (r) => `exit=${r.status} out=${JSON.stringify(outOf(r).slice(0, 240))}`
    + ` err=${JSON.stringify((r.stderr || '').slice(0, 160))}`;

function run() {
    fs.writeFileSync(DRIVER, [
        '// written by tooling/test-fleet-notify.js — one pass, no real toasts.',
        "const nl = String.fromCharCode(10);",
        'const subject = require(process.argv[2]);',
        'const mode = process.argv[3];',
        "if (mode === 'real' && !process.argv.includes('--dry')) {",
        "    process.stderr.write('refusing the shipped notifier without --dry' + nl);",
        '    process.exit(3);',
        '}',
        "if (mode !== 'real') {",
        '    subject.setNotifier((title, body) => {',
        "        process.stdout.write('TOAST|' + title + '|' + body + nl);",
        "        if (mode === 'throw') throw new Error('the OS refused this toast');",
        '    });',
        '}',
        'const fired = subject.pass();',
        "process.stdout.write('FIRED ' + fired + nl);",
        '',
    ].join('\n'), 'utf8');

    // =====================================================================
    console.log('\n=== one panel notifies exactly once, and the rescan is silent ===');
    // =====================================================================
    const A = sid('1');
    const hDedup = makeHome('dedup');
    const askedA = minutesAgo(60);
    desktop(hDedup, A, 'alpha');
    block(hDedup, A, { at: askedA, callId: 'tu_1', question: 'Ship the release?', options: 2 });

    const d1 = drive(hDedup, 'count');
    check('a blocked panel older than min-age fires exactly one toast',
        d1.status === 0 && firedIn(d1) === 1 && toastsIn(d1).length === 1, summarise(d1));
    check('the pass prints the population it scanned, not just a verdict',
        JSON.stringify(popIn(d1)) === JSON.stringify({ transcripts: 1, blocked: 1, asking: 0, fresh: 1 }),
        `got ${JSON.stringify(popIn(d1))}`);
    check('the toast is titled with the session title from the desktop record',
        (toastsIn(d1)[0] || {}).title === 'alpha', `got ${JSON.stringify((toastsIn(d1)[0] || {}).title)}`);
    check('the body carries the question and how many options it offers',
        (toastsIn(d1)[0] || {}).body === 'Ship the release?  (2 options)',
        `got ${JSON.stringify((toastsIn(d1)[0] || {}).body)}`);
    check('the session is named on stdout as notified',
        /^ {2}notified: alpha$/m.test(outOf(d1)), `out=${JSON.stringify(outOf(d1).slice(0, 240))}`);

    check('state is written where AUTODEV_FLEET_STATE points',
        fs.existsSync(stateFile(hDedup)), `no file at ${stateFile(hDedup)}`);
    check('and NOT at the HOME-relative default the override replaced',
        !fs.existsSync(defaultStateFile(hDedup)), `${defaultStateFile(hDedup)} was written`);
    check('the state keys the session on the askedAt of the panel that fired',
        (readJson(stateFile(hDedup)) || {})[A] === askedA,
        `got ${JSON.stringify(readJson(stateFile(hDedup)))}, want ${askedA}`);

    const m1 = readJson(markerFile(hDedup)) || {};
    check('a run marker records the population of the pass that fired',
        m1.blocked === 1 && m1.fresh === 1 && m1.transcripts === 1 && m1.dry === false,
        `got ${JSON.stringify(m1)}`);
    // A slow pass names its slow step from the marker, without a re-run.
    check('and the milliseconds each step took',
        ['scan', 'asks', 'quota', 'clock', 'total'].every((k) => Number.isInteger((m1.ms || {})[k]) && m1.ms[k] >= 0)
        && m1.ms.total >= m1.ms.scan, `got ${JSON.stringify(m1.ms)}`);

    const d2 = drive(hDedup, 'count');
    check('re-scanning the same open panel notifies nothing',
        d2.status === 0 && firedIn(d2) === 0 && toastsIn(d2).length === 0, summarise(d2));
    check('and the silent pass still reports the session as blocked',
        JSON.stringify(popIn(d2)) === JSON.stringify({ transcripts: 1, blocked: 1, asking: 0, fresh: 0 }),
        `got ${JSON.stringify(popIn(d2))}`);
    check('a still-blocked session is NOT pruned out of the state',
        (readJson(stateFile(hDedup)) || {})[A] === askedA,
        `got ${JSON.stringify(readJson(stateFile(hDedup)))}`);

    const m2 = readJson(markerFile(hDedup)) || {};
    check('the marker is rewritten on a pass that fired nothing',
        m2.fresh === 0 && m2.blocked === 1 && Date.parse(m2.at) >= Date.parse(m1.at),
        `first=${JSON.stringify(m1)} second=${JSON.stringify(m2)}`);

    // A NEW panel in the same session: same sessionId, different askedAt. A
    // dedup keyed on the session alone would stay silent here and look correct
    // in every assertion above.
    answer(hDedup, A, 'tu_1');
    const askedA2 = minutesAgo(45);
    block(hDedup, A, { at: askedA2, callId: 'tu_2', question: 'Deploy now?', options: 3 });
    const d3 = drive(hDedup, 'count');
    check('a NEW panel in the same session notifies again',
        firedIn(d3) === 1 && (toastsIn(d3)[0] || {}).body === 'Deploy now?  (3 options)', summarise(d3));
    check('and the state moves to the new askedAt rather than keeping the old one',
        (readJson(stateFile(hDedup)) || {})[A] === askedA2,
        `got ${JSON.stringify(readJson(stateFile(hDedup)))}, want ${askedA2}`);

    // =====================================================================
    console.log('\n=== a panel younger than min-age fires nothing ===');
    // =====================================================================
    const B = sid('2');
    const hAge = makeHome('minage');
    block(hAge, B, { at: minutesAgo(1), callId: 'tu_1', question: 'Pick a colour?', options: 4 });

    const a1 = drive(hAge, 'count');
    check('a panel one minute old notifies nothing',
        a1.status === 0 && firedIn(a1) === 0 && toastsIn(a1).length === 0, summarise(a1));
    // Without this the case above is indistinguishable from a probe that saw
    // no sessions at all.
    check('and the same pass still SEES it as blocked, so the threshold is the reason',
        JSON.stringify(popIn(a1)) === JSON.stringify({ transcripts: 1, blocked: 1, asking: 0, fresh: 0 }),
        `got ${JSON.stringify(popIn(a1))}`);
    check('nothing is recorded for a panel that was held back',
        !fs.existsSync(stateFile(hAge)) || !((readJson(stateFile(hAge)) || {})[B]),
        `state=${JSON.stringify(readJson(stateFile(hAge)))}`);

    const a2 = drive(hAge, 'count', ['--min-age', '0']);
    check('the SAME panel fires once the threshold is lowered to zero',
        firedIn(a2) === 1 && toastsIn(a2).length === 1, summarise(a2));
    check('a session with no desktop record falls back to a generic title',
        (toastsIn(a2)[0] || {}).title === 'A session is waiting',
        `got ${JSON.stringify((toastsIn(a2)[0] || {}).title)}`);

    // =====================================================================
    console.log('\n=== unblocking prunes the state, even on a pass that fires nothing ===');
    // =====================================================================
    const C = sid('3');
    const hRe = makeHome('reblock');
    const askedC = minutesAgo(90);
    desktop(hRe, C, 'gamma');
    block(hRe, C, { at: askedC, callId: 'tu_1', question: 'Merge it?', options: 2 });

    const r1 = drive(hRe, 'count');
    check('the first block notifies', firedIn(r1) === 1, summarise(r1));

    answer(hRe, C, 'tu_1');
    const r2 = drive(hRe, 'count');
    check('once answered the session is no longer counted blocked',
        JSON.stringify(popIn(r2)) === JSON.stringify({ transcripts: 1, blocked: 0, asking: 0, fresh: 0 }),
        `got ${JSON.stringify(popIn(r2))}`);
    check('the prune is PERSISTED although nothing fired on that pass',
        JSON.stringify(readJson(stateFile(hRe))) === '{}',
        `state=${JSON.stringify(readJson(stateFile(hRe)))}`);
    check('the marker records that quiet pass too',
        (readJson(markerFile(hRe)) || {}).blocked === 0,
        `marker=${JSON.stringify(readJson(markerFile(hRe)))}`);

    // Same askedAt as the original panel. If the prune had not been written,
    // the key would still match and this would be silent.
    block(hRe, C, { at: askedC, callId: 'tu_2', question: 'Merge it?', options: 2 });
    const r3 = drive(hRe, 'count');
    check('re-blocking notifies again even at the ORIGINAL askedAt',
        firedIn(r3) === 1 && (toastsIn(r3)[0] || {}).title === 'gamma', summarise(r3));
    check('and the re-block is recorded, so the pass after it is silent again',
        (readJson(stateFile(hRe)) || {})[C] === askedC,
        `state=${JSON.stringify(readJson(stateFile(hRe)))}`);

    // =====================================================================
    console.log('\n=== more than three at once collapses into one summary ===');
    // =====================================================================
    const hMany = makeHome('many');
    const manyTitles = ['m-one', 'm-two', 'm-three', 'm-four'];
    ['4', '5', '6', '7'].forEach((c, i) => {
        const id = sid(c);
        desktop(hMany, id, manyTitles[i]);
        block(hMany, id, { at: minutesAgo(30 + i), callId: 'tu_1', question: 'Q' + i, options: 2 });
    });

    const s1 = drive(hMany, 'count');
    check('four waiting sessions produce ONE toast, not four',
        firedIn(s1) === 1 && toastsIn(s1).length === 1, summarise(s1));
    check('the summary title counts every one of them',
        (toastsIn(s1)[0] || {}).title === '4 sessions are waiting on you',
        `got ${JSON.stringify((toastsIn(s1)[0] || {}).title)}`);
    const named = ((toastsIn(s1)[0] || {}).body || '').match(/^(\S+), (\S+), (\S+) and 1 more\. Open the fleet board\.$/);
    check('the summary names three of them and says how many it left out',
        !!named && new Set(named.slice(1, 4)).size === 3 && named.slice(1, 4).every((n) => manyTitles.includes(n)),
        `body=${JSON.stringify((toastsIn(s1)[0] || {}).body)}`);
    check('all four are recorded by the summary, so the next pass is silent',
        Object.keys(readJson(stateFile(hMany)) || {}).length === 4 && firedIn(drive(hMany, 'count')) === 0,
        `state=${JSON.stringify(readJson(stateFile(hMany)))}`);

    const hThree = makeHome('three');
    ['8', '9', 'a'].forEach((c, i) => {
        block(hThree, sid(c), { at: minutesAgo(30 + i), callId: 'tu_1', question: 'T' + i, options: 1 });
    });
    const s2 = drive(hThree, 'count');
    check('exactly three stay individual — the summary is the boundary, not the rule',
        firedIn(s2) === 3 && toastsIn(s2).length === 3
        && !toastsIn(s2).some((t) => /sessions are waiting on you/.test(t.title)),
        summarise(s2));

    // =====================================================================
    console.log('\n=== --dry says what would fire and remembers nothing ===');
    // =====================================================================
    const D = sid('b');
    const hDry = makeHome('dry');
    desktop(hDry, D, 'delta');
    block(hDry, D, { at: minutesAgo(60), callId: 'tu_1', question: 'Publish?', options: 2 });

    // mode 'real' runs the shipped toast(); --dry is what stops it reaching
    // powershell, and the driver refuses to run this mode without it.
    const y1 = drive(hDry, 'real', ['--dry']);
    check('--dry prints what it would have sent, through the shipped toast()',
        y1.status === 0 && outOf(y1).includes('[dry] delta :: Publish?  (2 options)'), summarise(y1));
    check('--dry writes no state',
        !fs.existsSync(stateFile(hDry)), `state=${JSON.stringify(readJson(stateFile(hDry)))}`);
    check('--dry still leaves a run marker, flagged as a dry run',
        (readJson(markerFile(hDry)) || {}).dry === true,
        `marker=${JSON.stringify(readJson(markerFile(hDry)))}`);

    const y2 = drive(hDry, 'count');
    check('so a real pass afterwards still notifies',
        firedIn(y2) === 1 && (toastsIn(y2)[0] || {}).title === 'delta', summarise(y2));

    // =====================================================================
    console.log('\n=== a toast that fails is retried, not swallowed ===');
    // =====================================================================
    const E = sid('c');
    const hFail = makeHome('fail');
    desktop(hFail, E, 'epsilon');
    block(hFail, E, { at: minutesAgo(60), callId: 'tu_1', question: 'Retry?', options: 2 });

    const f1 = drive(hFail, 'throw');
    check('a failing notifier is still ATTEMPTED', toastsIn(f1).length === 1, summarise(f1));
    check('and the pass reports nothing fired rather than claiming success',
        firedIn(f1) === 0, summarise(f1));
    check('and it exits 0 — a failed toast must not take the watch loop down',
        f1.status === 0, summarise(f1));
    check('no state is written for a toast that never landed',
        !fs.existsSync(stateFile(hFail)) || !((readJson(stateFile(hFail)) || {})[E]),
        `state=${JSON.stringify(readJson(stateFile(hFail)))}`);

    const f2 = drive(hFail, 'count');
    check('so the next pass retries the same panel',
        firedIn(f2) === 1 && (toastsIn(f2)[0] || {}).title === 'epsilon', summarise(f2));

    // =====================================================================
    console.log('\n=== the unknown cases fall to the safe side ===');
    // =====================================================================
    const F = sid('d');
    const hBad = makeHome('badtime');
    block(hBad, F, { at: 'not-a-timestamp', callId: 'tu_1' });

    const b1 = drive(hBad, 'count');
    check('an unparseable askedAt notifies rather than being held back by min-age',
        firedIn(b1) === 1 && toastsIn(b1).length === 1, summarise(b1));
    check('a panel carrying no questions still toasts, with a placeholder body',
        (toastsIn(b1)[0] || {}).body === 'a question',
        `got ${JSON.stringify((toastsIn(b1)[0] || {}).body)}`);
    check('the raw askedAt is what gets recorded, so it dedups on the next pass',
        (readJson(stateFile(hBad)) || {})[F] === 'not-a-timestamp' && firedIn(drive(hBad, 'count')) === 0,
        `state=${JSON.stringify(readJson(stateFile(hBad)))}`);

    const hQuiet = makeHome('quiet');
    const q1 = drive(hQuiet, 'count');
    check('an empty fleet prints a zero population instead of nothing at all',
        q1.status === 0 && JSON.stringify(popIn(q1)) === JSON.stringify({ transcripts: 0, blocked: 0, asking: 0, fresh: 0 }),
        summarise(q1));
    check('and still writes a marker, so a quiet run is distinguishable from no run',
        (readJson(markerFile(hQuiet)) || {}).transcripts === 0,
        `marker=${JSON.stringify(readJson(markerFile(hQuiet)))}`);

    // =====================================================================
    console.log('\n=== asks across two explicitly selected config dirs ===');
    const multiA = makeHome('account-one');
    const multiB = makeHome('account-two');
    const dirA = path.join(multiA, '.claude');
    const dirB = path.join(multiB, '.claude');
    runAsk(multiA, 'shared-job', { question: 'First account?' });
    runAsk(multiB, 'shared-job', { question: 'Second account?' });
    const multiFlags = ['--config-dir', dirA, '--config-dir', dirB];
    const multi = drive(multiA, 'count', multiFlags);
    check('both accounts reach the existing notifier with their directory labels', multi.status === 0 && firedIn(multi) === 2
        && [dirA, dirB].every((dir) => toastsIn(multi).some((t) => t.title.includes(dir))), summarise(multi));
    const multiAgain = drive(multiA, 'count', multiFlags);
    check('both account asks deduplicate on the next pass', multiAgain.status === 0 && firedIn(multiAgain) === 0
        && (popIn(multiAgain) || {}).asking === 2, summarise(multiAgain));
    const missingConfig = path.join(ROOT, 'missing-config');
    fs.writeFileSync(stateFile(multiA), '{}');
    const survivor = drive(multiA, 'real', ['--dry', '--config-dir', missingConfig, '--config-dir', dirB]);
    check('an unreadable first config never hides the second ask', survivor.status === 0 && outOf(survivor).includes('Second account?'), summarise(survivor));
    check('the marker names the unreadable config and the readable control', ((readJson(markerFile(multiA)) || {}).askSources || []).some((p) => p.includes(missingConfig) && /COULD NOT READ/.test(p))
        && ((readJson(markerFile(multiA)) || {}).askSources || []).some((p) => p.includes(dirB) && /1 run/.test(p)), summarise(survivor));
    const envMulti = drive(multiA, 'count', [], { AUTODEV_FLEET_CONFIG_DIRS: JSON.stringify([dirA, dirB]) });
    check('the notifier also accepts the same env list', envMulti.status === 0 && (popIn(envMulti) || {}).asking === 2, summarise(envMulti));
    const cliMulti = spawnSync(process.execPath, [SUBJECT, '--dry', ...multiFlags], { encoding: 'utf8', env: envFor(makeHome('cli-multi')), timeout: 30000 });
    check('the real CLI dry run surfaces both asks without sending a toast', cliMulti.status === 0
        && outOf(cliMulti).includes('First account?') && outOf(cliMulti).includes('Second account?'), summarise(cliMulti));

    console.log('\n=== a worker ask notifies once, and the page shows the same asks ===');
    // =====================================================================
    const hAsk = makeHome('asks');
    const runAskFile = runAsk(hAsk, 'job-seed',
        { question: 'Seeded or production?', options: [{ label: 'Seeded (Recommended)' }, { label: 'Production' }] });
    const wAskFile = headlessAsk(hAsk, 'W-ASK', { question: 'Which base?' });

    const k1 = drive(hAsk, 'count');
    check('two open asks fire two toasts, although both were written seconds ago',
        k1.status === 0 && firedIn(k1) === 2 && toastsIn(k1).length === 2, summarise(k1));
    check('the pass counts them as asking, apart from blocked panels',
        JSON.stringify(popIn(k1)) === JSON.stringify({ transcripts: 0, blocked: 0, asking: 2, fresh: 2 }),
        `got ${JSON.stringify(popIn(k1))}`);
    const byTitle = Object.fromEntries(toastsIn(k1).map((t) => [t.title, t.body]));
    check('each toast names the worker and carries its question and option count',
        byTitle['job-seed is asking'] === 'Seeded or production?  (2 options)' && byTitle['W-ASK is asking'] === 'Which base?',
        `got ${JSON.stringify(byTitle)}`);
    const st1 = readJson(stateFile(hAsk)) || {};
    // U11: the stamp is the ask's decision and input version (owner-asks.js),
    // never its mtime, so rewriting the same question does not re-raise it.
    check('each ask is recorded under its own file, stamped with its decision and input version',
        /^runs:job-seed@[0-9a-f]{16}$/.test(st1['ask:' + runAskFile] || '')
        && /^headless-worker:W-ASK@[0-9a-f]{16}$/.test(st1['ask:' + wAskFile] || ''),
        `state=${JSON.stringify(st1)}`);
    const km = readJson(markerFile(hAsk)) || {};
    check('the marker counts the asks and says what each source read',
        km.asking === 2 && Array.isArray(km.askSources) && km.askSources.length === 2
        && /^runs: 1 run\(s\) read under /.test(km.askSources[0]) && /: 1 record\(s\)$/.test(km.askSources[1]),
        `marker=${JSON.stringify(km)}`);

    // The page is fleet-view's own CLI over the same HOME, not a second reading
    // of the fixture: agreement is between the two programs, file for file.
    const page = spawnSync(process.execPath,
        [VIEW, 'list', '--json', '--home', hAsk, '--appdata', path.join(hAsk, 'appdata')],
        { encoding: 'utf8', env: envFor(hAsk), windowsHide: true });
    let pageAsks = null;
    try { pageAsks = JSON.parse(page.stdout).rows.filter((r) => r.question).map((r) => r.askFile).sort(); } catch { /* stays null */ }
    const notified = Object.keys(st1).filter((k) => k.startsWith('ask:')).map((k) => k.slice(4)).sort();
    check('the page shows exactly the asks the notifier recorded, file for file',
        notified.length === 2 && JSON.stringify(pageAsks) === JSON.stringify(notified),
        `page=${JSON.stringify(pageAsks)} notified=${JSON.stringify(notified)} exit=${page.status}`);

    const k2 = drive(hAsk, 'count');
    check('re-scanning the same two asks notifies nothing',
        firedIn(k2) === 0 && (popIn(k2) || {}).asking === 2, summarise(k2));

    fs.writeFileSync(path.join(path.dirname(runAskFile), 'answer.json'), JSON.stringify({ label: 'Production' }) + '\n', 'utf8');
    const k3 = drive(hAsk, 'count');
    const st3 = readJson(stateFile(hAsk)) || {};
    check('an answered ask stops counting, and its key is pruned on a pass that fired nothing',
        firedIn(k3) === 0 && (popIn(k3) || {}).asking === 1
        && !(('ask:' + runAskFile) in st3) && (('ask:' + wAskFile) in st3),
        `${summarise(k3)} state=${JSON.stringify(st3)}`);

    fs.writeFileSync(wAskFile, JSON.stringify({ question: 'Which base, now that main moved?' }) + '\n', 'utf8');
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(wAskFile, later, later);
    const k4 = drive(hAsk, 'count');
    check('a worker that rewrites its ask notifies again, with the new question',
        firedIn(k4) === 1 && (toastsIn(k4)[0] || {}).body === 'Which base, now that main moved?', summarise(k4));

    // =====================================================================
    console.log('\n=== a rerun at the same code is one ask, owned by the newest run ===');
    // =====================================================================
    // Every record at one code shares one scratch directory, so the rerun's
    // ask.json is also what the earlier record there reads. [measured 2026-09-24]
    // the live ledger held 15 codes with more than one record, one of them three.
    const hRerun = makeHome('rerun');
    headlessAsk(hRerun, 'W-RE', { question: 'First run?' }, minutesAgo(90));
    const reAskFile = headlessAsk(hRerun, 'W-RE', { question: 'Which base, on the rerun?' }, minutesAgo(5));
    const re1 = drive(hRerun, 'count');
    check('two records sharing one ask.json fire ONE toast and count ONE ask',
        firedIn(re1) === 1 && (popIn(re1) || {}).asking === 1
        && (toastsIn(re1)[0] || {}).body === 'Which base, on the rerun?', summarise(re1));
    const rePage = spawnSync(process.execPath,
        [VIEW, 'list', '--json', '--home', hRerun, '--appdata', path.join(hRerun, 'appdata')],
        { encoding: 'utf8', env: envFor(hRerun), windowsHide: true });
    let reRows = null;
    try { reRows = JSON.parse(rePage.stdout).rows.filter((r) => r.code === 'W-RE'); } catch { /* stays null */ }
    const newest = (reRows || []).map((r) => r.key).sort().pop();
    const asking = (reRows || []).filter((r) => r.question);
    check('the page shows the question on the newest run only, never on the one before it',
        Array.isArray(reRows) && reRows.length === 2 && asking.length === 1
        && asking[0].askFile === reAskFile && asking[0].key === newest,
        `rows=${JSON.stringify((reRows || []).map((r) => ({ key: r.key, q: !!r.question, actions: r.actions })))}`);
    // Both records name one report too, as every run from before start moved
    // files aside does. The report is the newest run's, so the earlier row
    // shows none of it and offers no relaunch of a run that was superseded.
    const reReport = path.join(hRerun, 'workers', 'W-RE.report.md');
    fs.writeFileSync(reReport, 'RESULT W-RE stopped: https://github.com/o/r/pull/7 waits on the answer.\n', 'utf8');
    let rePr = null;
    try {
        rePr = JSON.parse(spawnSync(process.execPath,
            [VIEW, 'list', '--json', '--home', hRerun, '--appdata', path.join(hRerun, 'appdata')],
            { encoding: 'utf8', env: envFor(hRerun), windowsHide: true }).stdout).rows.filter((r) => r.code === 'W-RE');
    } catch { /* stays null */ }
    const reNew = (rePr || []).find((r) => r.key === newest) || {};
    const reOld = (rePr || []).find((r) => r.key !== newest) || {};
    check('the earlier row shows no PR and offers no relaunch, while the newest row shows both',
        reOld.superseded === true && reOld.pr === null && !(reOld.actions || []).includes('relaunch') && /^superseded/.test(reOld.result || '')
        && reNew.superseded === false && reNew.pr === 'https://github.com/o/r/pull/7' && (reNew.actions || []).includes('relaunch'),
        `old=${JSON.stringify({ s: reOld.superseded, pr: reOld.pr, result: reOld.result, a: reOld.actions })} new=${JSON.stringify({ s: reNew.superseded, pr: reNew.pr, a: reNew.actions })}`);

    // =====================================================================
    console.log('\n=== an ask a rerun moved aside neither toasts nor counts ===');
    // =====================================================================
    // headless-worker start renames the previous run's files, ask.json among
    // them, before the rerun spawns. This drives that shipped move, not a copy
    // of its naming, and then asks whether the renamed ask is still read.
    const hAside = makeHome('aside');
    const oldAsk = headlessAsk(hAside, 'W-MV', { question: 'Old question?' }, minutesAgo(90));
    const mv1 = drive(hAside, 'count');
    check('before the rerun, the first run\'s ask toasts once',
        firedIn(mv1) === 1 && (toastsIn(mv1)[0] || {}).body === 'Old question?', summarise(mv1));
    const ledgerFile = path.join(autodev(hAside), 'headless-workers.json');
    const mvLedger = readJson(ledgerFile);
    const prior = mvLedger.records[0];
    const rerunAt = new Date().toISOString();
    const moved = HW.moveAside(HW.priorRunFiles({ log: prior.log, report: prior.report, code: 'W-MV' }), rerunAt.replace(/[-:.]/g, ''));
    const to = new Map(moved.map((m) => [m.from, m.to]));
    for (const k of ['log', 'report']) if (to.has(path.resolve(prior[k]))) prior[k] = to.get(path.resolve(prior[k]));
    mvLedger.records.push({ ...prior, startedAt: rerunAt, log: path.join(hAside, 'workers', 'W-MV.jsonl'), report: path.join(hAside, 'workers', 'W-MV.report.md') });
    fs.writeFileSync(ledgerFile, JSON.stringify(mvLedger) + '\n', 'utf8');
    const asideAsk = (moved.find((m) => m.from === path.resolve(oldAsk)) || {}).to;
    check('the rerun moved the old ask aside, and the renamed file is still on disk',
        !!asideAsk && fs.existsSync(asideAsk) && !fs.existsSync(oldAsk), `moved=${JSON.stringify(moved.map((m) => path.basename(m.to)))}`);
    const mv2 = drive(hAside, 'count');
    const mvState = readJson(stateFile(hAside)) || {};
    check('the renamed ask neither toasts nor counts, and its key is pruned',
        firedIn(mv2) === 0 && (popIn(mv2) || {}).asking === 0 && !Object.keys(mvState).some((k) => k.startsWith('ask:')),
        `${summarise(mv2)} state=${JSON.stringify(mvState)}`);
    let mvRows = null;
    try {
        mvRows = JSON.parse(spawnSync(process.execPath,
            [VIEW, 'list', '--json', '--home', hAside, '--appdata', path.join(hAside, 'appdata')],
            { encoding: 'utf8', env: envFor(hAside), windowsHide: true }).stdout).rows.filter((r) => r.code === 'W-MV');
    } catch { /* stays null */ }
    check('the page shows no question on either run once the old ask is moved aside',
        Array.isArray(mvRows) && mvRows.length === 2 && mvRows.every((r) => !r.question),
        `rows=${JSON.stringify((mvRows || []).map((r) => ({ key: r.key, q: r.question })))}`);
    fs.writeFileSync(oldAsk, JSON.stringify({ question: 'New question?' }) + '\n', 'utf8');
    const mv3 = drive(hAside, 'count');
    check('the rerun\'s own ask, at the same path, toasts with its own question',
        firedIn(mv3) === 1 && (toastsIn(mv3)[0] || {}).body === 'New question?', summarise(mv3));

    // =====================================================================
    console.log('\n=== panels and asks share one summary threshold ===');
    // =====================================================================
    const hMix = makeHome('mixed');
    ['e', 'f'].forEach((c, i) => {
        const id = sid(c);
        desktop(hMix, id, 'panel-' + i);
        block(hMix, id, { at: minutesAgo(40 + i), callId: 'tu_1', question: 'P' + i, options: 2 });
    });
    runAsk(hMix, 'job-x', { question: 'X?' });
    headlessAsk(hMix, 'W-Y', { question: 'Y?' });
    const x1 = drive(hMix, 'count');
    check('two panels plus two asks is four, so ONE summary toast',
        firedIn(x1) === 1 && toastsIn(x1).length === 1
        && (toastsIn(x1)[0] || {}).title === '4 sessions are waiting on you', summarise(x1));
    check('and all four are recorded, so the next pass is silent',
        Object.keys(readJson(stateFile(hMix)) || {}).length === 4 && firedIn(drive(hMix, 'count')) === 0,
        `state=${JSON.stringify(readJson(stateFile(hMix)))}`);

    // =====================================================================
    console.log('\n=== an unreadable ledger costs the asks, never the panels ===');
    // =====================================================================
    const hBadLedger = makeHome('badledger');
    fs.mkdirSync(autodev(hBadLedger), { recursive: true });
    fs.writeFileSync(path.join(autodev(hBadLedger), 'headless-workers.json'), '{not json', 'utf8');
    const G = sid('0');
    desktop(hBadLedger, G, 'zeta');
    block(hBadLedger, G, { at: minutesAgo(60), callId: 'tu_1', question: 'Still here?', options: 2 });
    const g1 = drive(hBadLedger, 'count');
    check('a ledger that does not parse still lets a blocked panel notify',
        g1.status === 0 && firedIn(g1) === 1 && (toastsIn(g1)[0] || {}).title === 'zeta', summarise(g1));
    check('and the marker names the source it could not read',
        ((readJson(markerFile(hBadLedger)) || {}).askSources || []).some((p) => /^headless-worker: COULD NOT READ/.test(p)),
        `marker=${JSON.stringify(readJson(markerFile(hBadLedger)))}`);

    quotaCases();
}

// --- the quota tripwire ----------------------------------------------------

// A stub standing in for quota-tripwire.js. Each pass it prints what
// quota-stub.json says, writes the firedAt it is told into the --state file
// it was handed, and logs its argv, so the call is observable as well as
// its effect.
function tripwire(home, { stdout = '', firedAt = null, exit = 0 } = {}) {
    fs.writeFileSync(path.join(home, 'quota-stub.json'), JSON.stringify({ stdout, firedAt, exit }), 'utf8');
    if (fs.existsSync(quotaStub(home))) return;
    fs.writeFileSync(quotaStub(home), [
        "const fs = require('fs'), path = require('path');",
        "const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'quota-stub.json'), 'utf8'));",
        "fs.appendFileSync(path.join(__dirname, 'quota-argv.txt'), process.argv.slice(2).join(' ') + String.fromCharCode(10));",
        "const at = process.argv.indexOf('--state');",
        'fs.mkdirSync(path.dirname(process.argv[at + 1]), { recursive: true });',
        'fs.writeFileSync(process.argv[at + 1], JSON.stringify({ firedAt: cfg.firedAt }));',
        'if (cfg.stdout) process.stdout.write(cfg.stdout + String.fromCharCode(10));',
        'process.exit(cfg.exit);',
        '',
    ].join('\n'), 'utf8');
}
const ALERT = 'QUOTA TRIPWIRE  PREP HANDOVER  42 min to 100%  |  window $9,000 of $10,000 ceiling (90.0%)'
    + '  |  burn $2.4/min over 60 min (7 samples)';
const diagLine = (code, detail) => `QUOTA TRIPWIRE DIAGNOSTIC  code=${code}  cannot compute minutes-to-100%: ${detail}`
    + '  |  silence from this tripwire is NOT evidence of headroom';
const quotaIn = (r) => { const m = outOf(r).match(/ new, quota (.+)$/m); return m ? m[1].trim() : null; };
// This week's diagnostic stamp. The Monday is found by stepping back a day at
// a time, not by the subject's arithmetic, so a wrong formula there cannot
// agree with itself here.
const weekStamp = (code) => {
    const d = new Date();
    while (d.getDay() !== 1) d.setDate(d.getDate() - 1);
    return code + ' week of ' + [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};

function quotaCases() {
    // =====================================================================
    console.log('\n=== the quota tripwire: silence is silent, a threshold line toasts once ===');
    // =====================================================================
    const hQ = makeHome('quota');
    tripwire(hQ);
    const q0 = drive(hQ, 'count');
    check('a silent tripwire fires nothing and the pass says it was silent',
        q0.status === 0 && firedIn(q0) === 0 && quotaIn(q0) === 'silent', summarise(q0));
    const argv0 = (fs.readFileSync(path.join(hQ, 'quota-argv.txt'), 'utf8').trim().split('\n')[0] || '');
    check('the tripwire runs once, reports every diagnostic, and uses the state the notifier reads',
        argv0 === `--once --diag-repeat-minutes 0 --state ${quotaState(hQ)}`, `argv=${JSON.stringify(argv0)}`);

    const T1 = Date.now() - 60000;
    tripwire(hQ, { stdout: ALERT, firedAt: T1 });
    const q1 = drive(hQ, 'count');
    check('a PREP HANDOVER line fires one toast',
        firedIn(q1) === 1 && toastsIn(q1).length === 1 && quotaIn(q1) === 'alert', summarise(q1));
    check('titled for what to do, with the projection as the body',
        (toastsIn(q1)[0] || {}).title === 'Quota: prep handover'
        && /^42 min to 100% {2}\| {2}window \$9,000 of \$10,000/.test((toastsIn(q1)[0] || {}).body || ''),
        `got ${JSON.stringify(toastsIn(q1)[0])}`);
    check('recorded under the tripwire\'s own firedAt',
        (readJson(stateFile(hQ)) || {})['quota:alert'] === String(T1), `state=${JSON.stringify(readJson(stateFile(hQ)))}`);
    check('and the marker says what the tripwire reported',
        (readJson(markerFile(hQ)) || {}).quota === 'alert', `marker=${JSON.stringify(readJson(markerFile(hQ)))}`);

    tripwire(hQ, { firedAt: T1 });
    const q2 = drive(hQ, 'count');
    check('the pass after, with the tripwire disarmed and quiet, fires nothing',
        firedIn(q2) === 0 && quotaIn(q2) === 'silent', summarise(q2));
    check('and keeps the alert recorded while the tripwire still holds it',
        (readJson(stateFile(hQ)) || {})['quota:alert'] === String(T1), `state=${JSON.stringify(readJson(stateFile(hQ)))}`);

    tripwire(hQ, { firedAt: null });
    drive(hQ, 'count');
    check('a re-armed tripwire prunes the alert key',
        !('quota:alert' in (readJson(stateFile(hQ)) || {})), `state=${JSON.stringify(readJson(stateFile(hQ)))}`);
    const T2 = Date.now();
    tripwire(hQ, { stdout: ALERT, firedAt: T2 });
    check('so the next crossing toasts again', firedIn(drive(hQ, 'count')) === 1, 'no toast on the second crossing');

    // =====================================================================
    console.log('\n=== a refused quota toast is retried after the one-shot line is gone ===');
    // =====================================================================
    const hQF = makeHome('quota-fail');
    const T3 = Date.now() - 120000;
    tripwire(hQF, { stdout: ALERT, firedAt: T3 });
    const f1 = drive(hQF, 'throw');
    check('the alert toast is attempted, and nothing is recorded when it fails',
        toastsIn(f1).length === 1 && firedIn(f1) === 0 && !('quota:alert' in (readJson(stateFile(hQF)) || {})),
        `${summarise(f1)} state=${JSON.stringify(readJson(stateFile(hQF)))}`);
    tripwire(hQF, { firedAt: T3 });
    const f2 = drive(hQF, 'count');
    check('the next pass toasts it from the tripwire\'s firedAt although no line was printed',
        firedIn(f2) === 1 && (toastsIn(f2)[0] || {}).title === 'Quota: prep handover'
        && (toastsIn(f2)[0] || {}).body === `the tripwire fired at ${new Date(T3).toISOString()}. Run quota-tripwire.js --status`,
        summarise(f2));

    // =====================================================================
    console.log('\n=== a diagnostic toasts at most once per code per week ===');
    // =====================================================================
    const hD = makeHome('quota-diag');
    tripwire(hD, { stdout: diagLine('calibration-stale', 'the last two calibration points predate this window') });
    const g1 = drive(hD, 'count');
    check('a diagnostic that needs a human fires one toast',
        firedIn(g1) === 1 && quotaIn(g1) === 'diagnostic calibration-stale', summarise(g1));
    check('naming the code and the reason, without the boilerplate after it',
        (toastsIn(g1)[0] || {}).title === 'Quota tripwire cannot project'
        && (toastsIn(g1)[0] || {}).body === 'code=calibration-stale: the last two calibration points predate this window',
        `got ${JSON.stringify(toastsIn(g1)[0])}`);
    check('recorded as the code and this week\'s local Monday',
        (readJson(stateFile(hD)) || {})['quota:diag'] === weekStamp('calibration-stale'),
        `state=${JSON.stringify(readJson(stateFile(hD)))} want ${weekStamp('calibration-stale')}`);
    check('the same diagnostic on the next pass is silent', firedIn(drive(hD, 'count')) === 0, 'toasted twice');
    tripwire(hD, { stdout: diagLine('no-ceiling', 'no ceiling set') });
    const g1b = drive(hD, 'count');
    check('a DIFFERENT diagnostic the same week toasts, it is a new problem',
        firedIn(g1b) === 1 && (toastsIn(g1b)[0] || {}).body === 'code=no-ceiling: no ceiling set', summarise(g1b));
    tripwire(hD);
    drive(hD, 'count');
    check('a quiet pass keeps this week\'s key rather than pruning it',
        (readJson(stateFile(hD)) || {})['quota:diag'] === weekStamp('no-ceiling'), `state=${JSON.stringify(readJson(stateFile(hD)))}`);
    tripwire(hD, { stdout: diagLine('no-ceiling', 'no ceiling set') });
    check('so a diagnostic that clears and returns the same week stays silent',
        firedIn(drive(hD, 'count')) === 0, 'toasted after a quiet pass');

    const st = readJson(stateFile(hD)) || {};
    st['quota:diag'] = 'no-ceiling week of 2000-01-03';
    fs.writeFileSync(stateFile(hD), JSON.stringify(st), 'utf8');
    const g2 = drive(hD, 'count');
    check('the same code under an earlier week\'s key toasts again',
        firedIn(g2) === 1 && (toastsIn(g2)[0] || {}).body === 'code=no-ceiling: no ceiling set', summarise(g2));
    st['quota:diag'] = 'no-ceiling week of 2000-01-03';
    fs.writeFileSync(stateFile(hD), JSON.stringify(st), 'utf8');
    tripwire(hD);
    drive(hD, 'count');
    check('and an earlier week\'s key is pruned on a quiet pass',
        !('quota:diag' in (readJson(stateFile(hD)) || {})), `state=${JSON.stringify(readJson(stateFile(hD)))}`);

    const hS = makeHome('quota-selfclear');
    tripwire(hS, { stdout: diagLine('insufficient-samples', 'have 1 sample(s) of window cost, need 2') });
    const s1 = drive(hS, 'count');
    check('insufficient-samples clears itself on the next pass, so it never toasts',
        firedIn(s1) === 0 && quotaIn(s1) === 'diagnostic insufficient-samples'
        && !('quota:diag' in (readJson(stateFile(hS)) || {})), summarise(s1));
    tripwire(hS, { stdout: diagLine('span-too-short', 'newest two samples span 0.5 min, need 2') });
    check('nor does span-too-short', firedIn(drive(hS, 'count')) === 0, 'span-too-short toasted');

    const hX = makeHome('quota-crash');
    tripwire(hX, { exit: 3 });
    const x1 = drive(hX, 'count');
    check('a tripwire that dies without a line is a diagnostic, never silence',
        firedIn(x1) === 1 && quotaIn(x1) === 'diagnostic tripwire-run-failed'
        && /^code=tripwire-run-failed: exit 3/.test((toastsIn(x1)[0] || {}).body || ''), summarise(x1));

    // =====================================================================
    console.log('\n=== a quota toast never folds into the waiting summary ===');
    // =====================================================================
    const hMixQ = makeHome('quota-mixed');
    ['4', '5', '6', '7'].forEach((c, i) => {
        block(hMixQ, sid(c), { at: minutesAgo(30 + i), callId: 'tu_1', question: 'Q' + i, options: 2 });
    });
    tripwire(hMixQ, { stdout: ALERT, firedAt: Date.now() });
    const m1 = drive(hMixQ, 'count');
    const titles = toastsIn(m1).map((t) => t.title).sort();
    check('four panels and an alert are two toasts: the alert, and a summary of the four',
        firedIn(m1) === 2 && JSON.stringify(titles) === JSON.stringify(['4 sessions are waiting on you', 'Quota: prep handover']),
        summarise(m1));

    // =====================================================================
    console.log('\n=== --dry leaves the tripwire alone ===');
    // =====================================================================
    const hQD = makeHome('quota-dry');
    tripwire(hQD, { stdout: ALERT, firedAt: Date.now() });
    const y1 = drive(hQD, 'real', ['--dry']);
    check('--dry does not run the tripwire, whose state a run would advance',
        y1.status === 0 && quotaIn(y1) === 'not run under --dry' && !fs.existsSync(path.join(hQD, 'quota-argv.txt')),
        summarise(y1));

    // =====================================================================
    console.log('\n=== the shipped tripwire, end to end ===');
    // =====================================================================
    // The real quota-tripwire.js and quota-burn.js, over a fixture config dir
    // with no transcripts and no calibration: it cannot project, and says so.
    const hR = makeHome('quota-real');
    const realTripwire = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'quota-tripwire.js');
    const r1 = drive(hR, 'count', [], { AUTODEV_QUOTA_TRIPWIRE: realTripwire, CLAUDE_CONFIG_DIR: path.join(hR, '.claude') });
    check('the shipped tripwire with no calibration toasts no-ceiling',
        firedIn(r1) === 1 && quotaIn(r1) === 'diagnostic no-ceiling'
        && /^code=no-ceiling: no ceiling set/.test((toastsIn(r1)[0] || {}).body || ''), summarise(r1));
    check('and wrote its sample into the state the notifier pointed it at',
        ((readJson(quotaState(hR)) || {}).samples || []).length === 1, `state=${JSON.stringify(readJson(quotaState(hR)))}`);
}

/** The operating layer's files, as the launcher and the clock write them. null removes one. */
function clock(home, { current, refusal, passAt, notifiedAt, awakeSince } = {}) {
    const put = (f, v) => {
        if (v === undefined) return;
        fs.mkdirSync(path.dirname(f), { recursive: true });
        if (v === null) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v));
    };
    const rt = path.join(autodev(home), 'runtime');
    put(path.join(rt, 'current.json'), current);
    put(path.join(rt, 'launch-state.json'), refusal === undefined ? undefined : refusal === null ? {} : { lastRefusal: refusal });
    put(path.join(autodev(home), 'brain-clock', 'last.json'), passAt && { at: passAt, status: 'ok' });
    // The notifier's own previous pass, so the machine reads as awake since then.
    put(markerFile(home), notifiedAt && { at: notifiedAt, awakeSince });
}
const clockIn = (r) => { const m = outOf(r).match(/^ {2}clock: (.+)$/m); return m ? m[1].trim() : null; };
const ACTIVE = { version: '8.0.0', activatedAt: '2026-01-01T00:00:00.000Z' };
const AWAKE = () => ({ notifiedAt: minutesAgo(2), awakeSince: minutesAgo(300) });

function clockCases() {
    // =====================================================================
    console.log('\n=== the clock: a refused launch or a missed pass toasts once a day ===');
    // =====================================================================
    const hN = makeHome('clock-none');
    const n1 = drive(hN, 'count');
    check('no operating layer on this machine is silent', n1.status === 0 && firedIn(n1) === 0 && clockIn(n1) === 'not installed', summarise(n1));
    clock(hN, { passAt: minutesAgo(9000), ...AWAKE() });
    check('old passes with nothing active and no refusal are silent', firedIn(drive(hN, 'count')) === 0, 'it fired');

    const hH = makeHome('clock-ok');
    clock(hH, { current: ACTIVE, refusal: null, passAt: minutesAgo(14), ...AWAKE() });
    const h1 = drive(hH, 'count');
    check('a pass 14 minutes ago is healthy and silent', firedIn(h1) === 0 && clockIn(h1) === 'ok', summarise(h1));

    const hF = makeHome('clock-refused');
    const reason = 'release-mismatch: changed: brain-judge.js';
    clock(hF, { current: ACTIVE, refusal: reason, passAt: minutesAgo(1) });
    const f0 = drive(hF, 'throw');
    check('a refused toast leaves the day unmarked', firedIn(f0) === 0 && !(readJson(stateFile(hF)) || {}).clock, summarise(f0));
    const f1 = drive(hF, 'count');
    check('a refused launch toasts at once, with the reason',
        firedIn(f1) === 1 && (toastsIn(f1)[0] || {}).title === 'The Brain clock is not running'
        && ((toastsIn(f1)[0] || {}).body || '').includes(reason), summarise(f1));
    check('and the marker records it', (readJson(markerFile(hF)) || {}).clock === 'refused', JSON.stringify(readJson(markerFile(hF))));
    check('the next pass of the day is silent', firedIn(drive(hF, 'count')) === 0, 'it fired');
    clock(hF, { refusal: 'manifest-changed: another reason' });
    check('another reason the same day is silent', firedIn(drive(hF, 'count')) === 0, 'it fired');
    clock(hF, { refusal: null });
    drive(hF, 'count');
    clock(hF, { refusal: reason });
    check('a refusal that clears and returns the same day is silent', firedIn(drive(hF, 'count')) === 0, 'it fired');
    fs.writeFileSync(stateFile(hF), JSON.stringify({ clock: '2026-01-01' }));
    check('the same reason on a later day toasts again', firedIn(drive(hF, 'count')) === 1, 'it did not fire');
    fs.writeFileSync(stateFile(hF), '{}');
    clock(hF, { current: null });
    check('a refusal with nothing active still toasts', firedIn(drive(hF, 'count')) === 1, 'it did not fire');

    const hS = makeHome('clock-stale');
    clock(hS, { current: ACTIVE, refusal: null, passAt: minutesAgo(16), ...AWAKE() });
    const s1 = drive(hS, 'count');
    check('no pass for 16 minutes toasts with no refusal recorded',
        firedIn(s1) === 1 && clockIn(s1) === 'stale' && /no pass for 16 minutes/.test((toastsIn(s1)[0] || {}).body || ''), summarise(s1));
    check('once', firedIn(drive(hS, 'count')) === 0, 'it fired');

    const hP = makeHome('clock-never');
    clock(hP, { current: ACTIVE, ...AWAKE() });
    const p1 = drive(hP, 'count');
    check('an active release with no pass on record toasts', firedIn(p1) === 1 && clockIn(p1) === 'stale', summarise(p1));
    const hB = makeHome('clock-broken');
    clock(hB, { current: ACTIVE, ...AWAKE() });
    fs.mkdirSync(path.join(autodev(hB), 'brain-clock'), { recursive: true });
    fs.writeFileSync(path.join(autodev(hB), 'brain-clock', 'last.json'), '{"at":');
    check('and so does an unreadable one', firedIn(drive(hB, 'count')) === 1, 'it did not fire');

    // A machine that slept: the clock and the notifier both missed their passes.
    const hW = makeHome('clock-woke');
    clock(hW, { current: ACTIVE, refusal: null, passAt: minutesAgo(480), notifiedAt: minutesAgo(480), awakeSince: minutesAgo(900) });
    const w1 = drive(hW, 'count');
    check('the first pass after a sleep is silent, so the clock gets its turn', firedIn(w1) === 0 && clockIn(w1) === 'waiting after a sleep', summarise(w1));
    const woke = Date.parse((readJson(markerFile(hW)) || {}).awakeSince);
    check('and it records when the machine woke', Date.now() - woke < 60000, JSON.stringify(readJson(markerFile(hW))));
    clock(hW, { notifiedAt: minutesAgo(2), awakeSince: minutesAgo(16) });
    check('a clock still stopped 16 minutes after waking toasts', firedIn(drive(hW, 'count')) === 1, 'it did not fire');

    const hD = makeHome('clock-dry');
    clock(hD, { current: ACTIVE, refusal: reason });
    const dr = drive(hD, 'real', ['--dry']);
    check('--dry prints the toast and records nothing', /\[dry\] The Brain clock is not running/.test(outOf(dr)) && !fs.existsSync(stateFile(hD)), summarise(dr));
}

try {
    run();
    clockCases();
} catch (e) {
    check('the suite ran to completion', false, `crashed: ${e && e.stack ? e.stack.split('\n')[0] : e}`);
} finally {
    try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Windows file locks */ }
}

const total = passed + failed;
console.log(`\ntest-fleet-notify: ${failed ? `FAIL (${failed} of ${total})` : `PASS (${total} assertions)`}\n`);
process.exit(failed ? 1 : 0);
