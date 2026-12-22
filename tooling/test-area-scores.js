#!/usr/bin/env node
'use strict';
// Suite for tooling/area-scores.js.
//
// A score fails silently in three ways: it reads an empty folder as a clean one, it prints
// 10 for a part nobody measured, or it misses the defect it exists to show. Every case
// builds a whole scratch home by hand and runs the real command on it. The passing home is
// asserted first, so a case that breaks one thing proves that one thing.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.join(__dirname, 'area-scores.js');
const AREAS = ['skills', 'sessions', 'guards', 'second-opinion', 'one-pr', 'questions', 'leaks', 'ci-speed'];
const CANARY = 'zebra-quartz-private-words';
const MIN = 6e4, NOW = Date.now();
const iso = (minutesAgo) => new Date(NOW - minutesAgo * MIN).toISOString();

let pass = 0, fail = 0;
function check(label, ok, detail) {
    if (ok) { pass++; console.log(`PASS  ${label}`); } else { fail++; console.log(`FAIL  ${label}${detail === undefined ? '' : `  (${detail})`}`); }
}

const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'area-scores-')));
let homes = 0;

const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const refusal = (id, text) => ({ type: 'user', uuid: `r-${id}`, timestamp: iso(90), message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }] } });
const typed = (id, text, extra = {}) => ({ type: 'user', uuid: `h-${id}`, timestamp: iso(80), origin: { kind: 'human' }, message: { content: text }, ...extra });
const advisorCall = (id, model) => ({ type: 'assistant', timestamp: iso(70), message: { id: `msg_adv${id}`, content: [{ type: 'server_tool_use', id: `s${id}`, name: 'advisor' }], usage: { iterations: [{ type: 'message', model: 'claude-opus-5-6' }, { type: 'advisor_message', model }] } } });
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

// One harness gate run: started this many minutes ago, of this many steps, [name, minutes, exit].
const GATE = [170, 2, [['s0', 60, 0], ['s1', 40, 0]]];

// Everything passes. `c` overrides one part at a time.
function build(c = {}) {
    const home = path.join(scratch, `home${++homes}`), claude = path.join(home, '.claude');
    const v = { turns: 40, open: 3, skills: '- autodev-core:alpha: does one thing\n- beta: does another\n- outside:gamma', rows: [], errors: [refusal('plain', 'Exit code 1')], typed: times(20, (i) => typed(i, `please look at part ${i} of the ${CANARY}`)), merged: 90, dropped: 10, github: 8, lane: 15, runs: [GATE], ghRuns: [], pending: 0, proofs: { 'guards-refuse': true, 'away-replay': true, 'same-tests': true }, proofAge: 60, ...c };
    const boundary = (n, at) => ({ type: 'system', subtype: 'compact_boundary', uuid: `c${n}`, timestamp: iso(at) });
    const turn = (n, at) => ({ type: 'assistant', timestamp: iso(at), message: { id: `msg_${n}`, content: [{ type: 'text', text: 'x' }], usage: {} } });
    const rows = [
        { type: 'attachment', timestamp: iso(400), attachment: { type: 'skill_listing', content: v.skills } },
        boundary(1, 300), ...times(v.turns, (i) => turn(`a${i}`, 299)), turn('a0', 299), boundary(2, 200),
        ...times(v.open, (i) => turn(`b${i}`, 199)), ...v.errors, ...v.typed, ...v.rows,
    ];
    put(path.join(claude, 'projects', 'p1', 's1.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.mkdirSync(path.join(claude, 'skills', 'beta'), { recursive: true });
    put(path.join(claude, 'settings.json'), JSON.stringify({ skillOverrides: v.overrides || {} }));
    put(path.join(claude, 'autodev', 'scorecard', 'proofs.json'), JSON.stringify(Object.fromEntries(Object.entries(v.proofs).map(([k, ok]) => [k, { ok, at: iso(v.proofAge) }]))));
    // The scanner's contract: one line with a count, or silence, and a self test.
    put(path.join(claude, 'scripts', 'scan-transcript-secrets.js'), "const f = require('path').join(require('os').homedir(), '.claude', 'logs', 'secret-pending.json');\nif (process.argv.includes('--pending')) { const n = JSON.parse(require('fs').readFileSync(f, 'utf8')).n; if (n) console.log(`[secrets] ${n} unacknowledged credential finding(s) since then`); }\n");
    if (v.pending !== null) put(path.join(claude, 'logs', 'secret-pending.json'), JSON.stringify({ n: v.pending }));
    const locks = path.join(claude, 'autodev', 'locks'), start = NOW - 180 * MIN, end = new Date(start + v.lane * MIN).toISOString();
    put(path.join(locks, `full-gate.lock.released-${end.slice(11, 13)}${end.slice(14, 16)}`), ['1', 'widgets gate', 'class product', `meta ${JSON.stringify({ admittedUtc: new Date(start).toISOString(), cls: 'product', repo: { origin: 'github.com/acme/widgets' } })}`].join('\n'));
    v.runs.forEach(([ago, of, steps], n) => put(path.join(locks, 'full-gate.runs', `r${n}.steps.jsonl`), steps.flatMap(([step, m, exit], i) => [{ event: 'start', index: i + 1, of, step, startUtc: iso(ago) }, { event: 'end', index: i + 1, of, step, endUtc: iso(ago - m), exit }]).map((r) => JSON.stringify(r)).join('\n')));
    put(path.join(home, 'gh.js'), `const a = process.argv.slice(2).join(' ');\nif (${JSON.stringify(!!v.ghDown)}) process.exit(1);\nconst out = a === 'api user' ? { login: 'acme' } : a.includes('search/issues') ? { total_count: a.includes('is:merged') ? ${v.merged} : ${v.dropped} } : a.includes('repos/acme/widgets/actions') ? { workflow_runs: ${JSON.stringify([...times(3, () => [100, v.github]), ...v.ghRuns].map(([ago, m]) => ({ created_at: iso(ago), updated_at: iso(ago - m) })))} } : null;\nconsole.log(JSON.stringify(out));\n`);
    return home;
}

function run(home, args = ['--days', '30'], subject = SUBJECT) {
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.SECRET_BASELINE;
    delete env.CLAUDE_CONFIG_DIR;
    const r = spawnSync(process.execPath, [subject, ...args, '--json', '--gh', path.join(home, 'gh.js')], { encoding: 'utf8', windowsHide: true, env });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* the checks below report it */ }
    const by = Object.fromEntries(((j && j.areas) || []).map((a) => [a.id, a]));
    return { exit: r.status, by, out: r.stdout + r.stderr, scores: AREAS.map((a) => by[a] && by[a].score).join(' ') };
}
const TEN = AREAS.map(() => 10).join(' ');
const except = (id, score) => AREAS.map((a) => (a === id ? score : 10)).join(' ');
function expectOnly(label, home, id, score, exit) {
    const r = run(home);
    check(label, r.exit === exit && r.scores === except(id, score), `exit ${r.exit}, ${r.scores}`);
    return r;
}

try {
    const all = run(build());
    check('all pass: eight areas at 10, exit 0', all.exit === 0 && all.scores === TEN, `exit ${all.exit}, ${all.scores} ${all.out.slice(0, 300)}`);
    check('each area carries number, target, score and population', AREAS.every((a) => all.by[a] && all.by[a].number !== undefined && Number.isFinite(all.by[a].target) && all.by[a].population && all.by[a].population.what));
    check('no message text and no repository name in the output', !all.out.includes(CANARY) && !all.out.includes('widgets') && all.by.questions.population.n === 20);
    check('the stretch still open at the end of a file is not counted', all.by.sessions.population.n === 1 && all.by.sessions.number === 40, `${all.by.sessions.population.n} ${all.by.sessions.number}`);

    expectOnly('one below: 40 of 100 closed unmerged scores 3, exit 1', build({ merged: 60, dropped: 40 }), 'one-pr', 3, 1);
    expectOnly('under 15 means under: 15 of 100 is not a pass', build({ merged: 85, dropped: 15 }), 'one-pr', 9, 1);
    expectOnly('planted: one unsorted finding drops the leak area to 0, exit 1', build({ pending: 1 }), 'leaks', 0, 1);
    expectOnly('a missing findings list is unknown, not clean', build({ pending: null }), 'leaks', 'unknown', 2);
    expectOnly('half the turns score 5', build({ turns: 20 }), 'sessions', 5, 1);
    expectOnly('one own skill of two without a description scores 5', build({ skills: '- autodev-core:alpha: does one thing\n- beta\n- outside:gamma' }), 'skills', 5, 1);
    expectOnly('a skill set to name only is not asked for a description', build({ skills: '- autodev-core:alpha: does one thing\n- beta', overrides: { beta: 'name-only' } }), 'skills', 10, 0);
    expectOnly('the slowest of three gates counts', build({ github: 40 }), 'ci-speed', 2, 1);

    // A gate that changed inside the window: only the steps it has now count.
    const old = (of, ...names) => [900, of, names.map((n) => [n, 100, 0])];
    expectOnly('a step the gate no longer has is not added to its length', build({ runs: [old(2, 'gone', 's1'), GATE] }), 'ci-speed', 10, 0);
    expectOnly('a step it no longer has does not stand in for one that never passed', build({ runs: [old(2, 'gone', 's1'), [170, 2, [['s0', 60, 1]]]] }), 'ci-speed', 'unknown', 2);
    expectOnly('a gate with fewer steps now does not borrow the old step list', build({ runs: [old(3, 'gone', 's0', 's1'), [170, 2, [['s0', 60, 1]]]] }), 'ci-speed', 'unknown', 2);
    expectOnly('GitHub runs from earlier on the first day are outside the window', build({ ghRuns: times(5, () => [30 * 1440 + 5, 40]) }), 'ci-speed', 10, 0);
    const cut = run(build({ ghRuns: times(5, () => [40, 40]) }), ['--days', '30', '--until', iso(50)]);
    check('GitHub runs from later on the last day are outside the window', cut.by['ci-speed'].population.github === 3, JSON.stringify(cut.by['ci-speed'].population));
    check('a stretch that closes after --until is not in the window', run(build(), ['--days', '30', '--until', iso(250)]).by.sessions.population.n === 0);
    check('a stretch that closes before --until is', run(build(), ['--days', '30', '--until', iso(150)]).by.sessions.population.n === 1);
    expectOnly('a listing with Windows line ends reads the same', build({ skills: '- autodev-core:alpha: does one thing\r\n- beta\r\n- outside:gamma\r\n' }), 'skills', 5, 1);

    const down = run(build({ ghDown: true }));
    check('one source down: its areas are unknown, exit 2', down.exit === 2 && down.by['one-pr'].score === 'unknown' && down.by['ci-speed'].score === 'unknown' && down.by.skills.score === 10, down.scores);
    const both = run(build({ ghDown: true, pending: 4 }));
    check('unknown and below together exit 2', both.exit === 2 && both.by.leaks.score === 0, `exit ${both.exit}`);

    const empty = path.join(scratch, 'empty');
    put(path.join(empty, 'gh.js'), 'process.exit(1);');
    const none = run(empty);
    check('an empty folder is unknown in all eight areas, exit 2', none.exit === 2 && AREAS.every((a) => none.by[a] && none.by[a].score === 'unknown' && none.by[a].number === null), `exit ${none.exit}, ${none.scores}`);

    expectOnly('an unproven yes-or-no part never prints 10', build({ proofs: { 'away-replay': true, 'same-tests': true } }), 'guards', 'unknown', 2);
    expectOnly('a failed yes-or-no part caps the area at 5', build({ proofs: { 'guards-refuse': false, 'away-replay': true, 'same-tests': true } }), 'guards', 5, 1);
    check('a proof older than the window does not count', run(build({ proofAge: 60 * 24 * 40 })).by.guards.score === 'unknown');
    const low = run(build({ proofs: {}, typed: [...times(16, (i) => typed(i, `part ${i}`)), ...times(4, (i) => typed(`g${i}`, 'yes, go ahead'))] }));
    check('an unproven part that cannot change the score leaves it known', low.by.questions.score === 5 && low.by.questions.number === 20, `${low.by.questions.score} ${low.by.questions.number}`);

    const week = run(build(), ['--days', '7']);
    check('a window shorter than the test stops at 9', week.by['one-pr'].score === 9 && week.by.guards.score === 9 && week.by.sessions.score === 10 && week.exit === 1, week.scores);

    const denied = (id, cmd) => refusal(id, `Permission to use Bash with command ${cmd} has been denied.`);
    const guards = run(build({ errors: [
        denied('d1', 'cd app && rm -rf .next'), denied('d1', 'cd app && rm -rf .next'), denied('d2', 'find . -name x -delete'), denied('d3', 'git status --short'),
        refusal('t1', 'PreToolUse:Bash hook error: [command hook 2]: timed out; blocking because onFailure is "block"'),
        refusal('k1', 'PreToolUse:Bash hook error: [command hook 2]: exited with signal 9; blocking because onFailure is "block"'),
        refusal('n1', 'the word rm -rf in the output of a failed command'),
    ] }), ['--days', '30']).by.guards.population;
    check('refusals: deletions, time-outs and crashes, each once, nothing else', guards.n === 6 && guards.deletion === 2 && guards.timeout === 1 && guards.crash === 1, JSON.stringify(guards));

    const busy = run(build({ rows: times(8, (i) => advisorCall(i, 'claude-fable-5')) }));
    check('eight Fable calls in a day are over the limit and cap the area at 5', busy.by['second-opinion'].population.calls === 8 && busy.by['second-opinion'].population.daysOver === 1 && busy.by['second-opinion'].score === 5, JSON.stringify(busy.by['second-opinion']));
    check('a second opinion from another model is not a Fable call', run(build({ rows: times(8, (i) => advisorCall(i, 'claude-opus-5-6')) })).by['second-opinion'].population.calls === 0);

    const people = run(build({ typed: [typed(1, 'look at this'), typed(2, 'ok', { isMeta: true }), typed(3, 'ok', { origin: { kind: 'peer' } }), typed(4, '<system-reminder>note</system-reminder>go')] })).by.questions;
    check('only typed messages count, and a reminder around a go-ahead is stripped', people.population.n === 2 && people.population.approvals === 1, JSON.stringify(people.population));

    const says = (...texts) => run(build({ typed: texts.map((t, i) => typed(i, t)) })).by.questions.population;
    const work = says('a bug in login.ts', 'all tests are failing', 'go to the pricing page', 'merge conflict in main', 'both pages are broken', '1 more thing', '1,200 rows are missing', 'ship date is wrong', 'yes, but the button that opens the panel is still in the wrong place');
    check('a short message that says what is wrong is not an approval', work.n === 9 && work.approvals === 0, JSON.stringify(work));
    const nods = says('Yes', 'yes, deploy it', 'go ahead.', 'ok, merge it', 'a', '1', 'all', 'A, the first one', 'go', 'go with B', 'merge 12 when green', 'merge both PRs', 'keep going', 'approved');
    check('a go-ahead is, also when it names what is approved', nods.n === 14 && nods.approvals === 14, JSON.stringify(nods));

    for (const days of ['Infinity', '1e9', '0', 'x']) {
        const bad = spawnSync(process.execPath, [SUBJECT, '--days', days], { encoding: 'utf8', windowsHide: true });
        check(`--days ${days} is an argument error, exit 2`, bad.status === 2 && bad.stderr.startsWith('area-scores: --days'), `exit ${bad.status}`);
    }
    check('an unknown flag exits 2', spawnSync(process.execPath, [SUBJECT, '--dayz', '7'], { encoding: 'utf8', windowsHide: true }).status === 2);
    const hand = run(build({ pending: 1 }), ['--days', '30'], path.join(__dirname, 'scorecard.js'));
    check('scorecard.js --days hands over with the same verdict', hand.exit === 1 && hand.scores === except('leaks', 0), `exit ${hand.exit}, ${hand.scores}`);
} finally {
    fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail || pass < 40 ? 1 : 0;
