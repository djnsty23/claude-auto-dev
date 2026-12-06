#!/usr/bin/env node
// Tests for the goal loop (plugins/autodev-core/scripts/goal-loop.js).
//
// The defect it closes: a goal outlived the session working on it, and nothing
// kept asking whether it was done, so its backlog was forgotten. Every case
// drives the real CLI as a child process in a private goals directory, with a
// private session store, missions directory, fixed clock and a `gh` shim, so no
// case reads or writes the operator's state or the network.
//
// Run: node tooling/test-goal-loop.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'goal-loop.js');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-loop-test-')));
const GOALS = path.join(TMP, 'goals');
const STORE = path.join(TMP, 'store');
const ORG = path.join(STORE, 'acct-1', 'org-1');
const MISSIONS = path.join(TMP, 'missions');
const GH = path.join(TMP, 'gh-shim.js');
const PR_FILE = path.join(TMP, 'pr-state.json');
fs.mkdirSync(ORG, { recursive: true });
fs.mkdirSync(MISSIONS, { recursive: true });

// The shim answers `gh pr view N --repo R --json ...` from a file the test controls.
fs.writeFileSync(GH, [
    "const fs = require('fs');",
    `const map = JSON.parse(fs.readFileSync(${JSON.stringify(PR_FILE)}, 'utf8'));`,
    "const a = process.argv.slice(2); const key = a[a.indexOf('--repo') + 1] + '#' + a[2];",
    "if (!map[key]) { process.stderr.write('no such pr'); process.exit(1); }",
    'process.stdout.write(JSON.stringify(map[key]));',
].join('\n'));
fs.writeFileSync(PR_FILE, '{}');

const NOW = '2026-06-10T12:00:00.000Z';
const HOUR = 3600e3;
const at = (hoursAgo) => new Date(Date.parse(NOW) - hoursAgo * HOUR).toISOString();

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
    if (ok) { passed++; console.log(`ok ${name}`); } else { failed++; console.log(`FAIL ${name}${detail ? ' | ' + detail : ''}`); }
    return ok;
}

function run(args, now = NOW, extra = {}) {
    const env = {
        ...process.env, AUTODEV_GOALS_DIR: GOALS, CLAUDE_SESSION_STORE: STORE, AUTODEV_MISSIONS_DIR: MISSIONS,
        GOAL_LOOP_GH: GH, GOAL_LOOP_NOW: now, ...extra,
    };
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}
const goal = (id) => JSON.parse(fs.readFileSync(path.join(GOALS, id + '.json'), 'utf8'));
function setGoal(id, patch) {
    const g = goal(id);
    Object.assign(g, patch);
    fs.writeFileSync(path.join(GOALS, id + '.json'), JSON.stringify(g));
}
function addGoal(id, conds, extra = []) {
    const r = run(['add', id, '--title', `Fixture goal ${id}`, '--stale-hours', '24', ...extra]);
    if (r.code !== 0) throw new Error(`add ${id}: ${r.err}`);
    for (const c of conds) {
        const x = run(['condition', id, 'add', '--spec', JSON.stringify(c)]);
        if (x.code !== 0) throw new Error(`condition ${id}: ${x.err}`);
    }
}
const node = (code) => ({ kind: 'command', argv: ['node', '-e', code], expect: { exit: 0 } });
const MET_CMD = { kind: 'command', argv: ['node', '-e', "console.log('READY')"], expect: { exit: 0, line: 'READY' }, quality: true };
const UNMET_CMD = node('process.exit(3)');

try {
    // 1. A met command condition and an unmet one, judged from the exit code and the exact line.
    addGoal('alpha', [MET_CMD, UNMET_CMD]);
    let r = run(['check', 'alpha']);
    let g = goal('alpha');
    check('met-command', g.done_when[0].last.result === 'met', JSON.stringify(g.done_when[0].last));
    check('unmet-command', g.done_when[1].last.result === 'unmet' && /exit 3/.test(g.done_when[1].last.evidence), JSON.stringify(g.done_when[1].last));
    check('check-id-exit-1-when-unmet', r.code === 1, `exit ${r.code}`);
    // The expected line must be a whole line, not a substring: "NOT READY" is not READY.
    addGoal('alpha-line', [{ kind: 'command', argv: ['node', '-e', "console.log('NOT READY')"], expect: { exit: 0, line: 'READY' } }]);
    r = run(['check', 'alpha-line']);
    check('line-must-match-whole-line', r.code === 1 && goal('alpha-line').done_when[0].last.result === 'unmet', r.out);
    // A command that cannot run is "could not tell", never met.
    addGoal('alpha-missing', [{ kind: 'command', argv: [path.join(TMP, 'no-such-binary.exe')] }]);
    r = run(['check', 'alpha-missing']);
    // Exit 2 is "could not tell". With an expected line the command is a probe, and no verdict came back.
    const cmd = (code, expect) => [{ kind: 'command', argv: ['node', '-e', code], expect }];
    for (const [id, conds, want, exit] of [
        ['exit2-probe', cmd('process.exit(2)', { exit: 0, line: 'READY' }), 'unknown', 2],
        ['exit2-probe-line', cmd("console.log('READY'); process.exitCode = 2", { exit: 0, line: 'READY' }), 'unknown', 2],
        ['exit1-probe', cmd('process.exit(1)', { exit: 0, line: 'READY' }), 'unmet', 1],
        ['exit2-plain', cmd('process.exit(2)', { exit: 0 }), 'unmet', 1],
        ['exit2-wanted', cmd("console.log('READY'); process.exitCode = 2", { exit: 2, line: 'READY' }), 'met', 0],
        ['exit2-wanted-no-line', cmd('process.exit(2)', { exit: 2, line: 'READY' }), 'unmet', 1],
        ['exit-named', cmd('process.exit(7)', { exit: 0, unknown_exit: 7 }), 'unknown', 2],
        ['exit-named-other', cmd('process.exit(2)', { exit: 0, line: 'READY', unknown_exit: 7 }), 'unmet', 1],
        ['exit-named-off', cmd('process.exit(2)', { exit: 0, line: 'READY', unknown_exit: null }), 'unmet', 1],
    ]) {
        addGoal(id, conds);
        const e = run(['check', id]);
        const got = goal(id).done_when[0].last.result;
        check(`${id}-is-${want}`, e.code === exit && got === want, `exit ${e.code} ${got}`);
        fs.rmSync(path.join(GOALS, id + '.json'));
    }
    addGoal('exit-bad', []);
    for (const [name, expect] of [['string', { unknown_exit: '2' }], ['same-as-wanted', { exit: 0, unknown_exit: 0 }]]) {
        const e = run(['condition', 'exit-bad', 'add', '--spec', JSON.stringify(cmd('', expect)[0])]);
        check(`unknown-exit-${name}-refused`, e.code !== 0 && goal('exit-bad').done_when.length === 0, `exit ${e.code} ${e.out}`);
    }
    fs.rmSync(path.join(GOALS, 'exit-bad.json'));
    check('unrunnable-command-is-unknown', r.code === 2 && goal('alpha-missing').done_when[0].last.result === 'unknown', `exit ${r.code} ${r.out}`);
    run(['drop', 'alpha-line', '--by-owner', '--note', 'fixture']);
    run(['drop', 'alpha-missing', '--by-owner', '--note', 'fixture']);

    // 2. A manual condition that check never closes, even with every machine condition met.
    addGoal('bravo', [MET_CMD, { kind: 'manual', text: 'the owner signs off' }]);
    r = run(['check']);
    g = goal('bravo');
    check('manual-never-closed-by-check', g.state === 'open' && g.done_when[1].last.result === 'unmet', `${g.state} ${JSON.stringify(g.done_when[1].last)}`);
    r = run(['condition', 'bravo', 'close', 'c2']);
    check('manual-close-needs-owner', r.code === 1 && /--by-owner/.test(r.err) && !goal('bravo').done_when[1].closed_by_owner, r.err);
    r = run(['condition', 'bravo', 'close', 'c1', '--by-owner', '--note', 'x']);
    check('only-manual-closes-by-hand', r.code === 1 && /only a manual/.test(r.err), r.err);
    run(['condition', 'bravo', 'close', 'c2', '--by-owner', '--note', 'owner approved in chat']);
    r = run(['check']);
    check('manual-closed-by-owner-then-done', goal('bravo').state === 'done' && /bravo \| done/.test(r.out), r.out);

    // 3. A planted false "done": the worker says done while a condition is unmet. Refused.
    r = run(['done', 'alpha']);
    g = goal('alpha');
    check('false-done-refused', r.code === 1 && g.state === 'open' && /refused: c2/.test(r.out) && !/GOAL-DONE/.test(r.out), `exit ${r.code} ${r.out}`);
    check('false-done-logged', g.log.some((e) => e.event === 'done-refused'), JSON.stringify(g.log.slice(-2)));
    // Stored evidence is never trusted: a hand-edited "met" is re-run and still refused.
    g.done_when[1].last = { at: NOW, result: 'met', evidence: 'forged' };
    fs.writeFileSync(path.join(GOALS, 'alpha.json'), JSON.stringify(g));
    r = run(['done', 'alpha']);
    check('forged-evidence-refused', r.code === 1 && goal('alpha').state === 'open', `exit ${r.code} ${r.out}`);
    // Removing the unmet condition to pass it needs the owner.
    r = run(['condition', 'alpha', 'remove', 'c2']);
    check('remove-needs-owner', r.code === 1 && goal('alpha').done_when.length === 2, r.err);
    // A real done: every condition met.
    addGoal('charlie', [MET_CMD]);
    r = run(['done', 'charlie']);
    check('true-done-prints-contract-line', r.code === 0 && r.out.trim() === 'GOAL-DONE charlie' && goal('charlie').state === 'done', `exit ${r.code} ${r.out}`);
    r = run(['drop', 'alpha']);
    check('drop-needs-owner', r.code === 1 && goal('alpha').state === 'open', r.err);

    // 4. stalled: silent while a live owner works on the goal, firing once it is past the stale window.
    // alpha has an unmet condition. Make its last progress 30h old, past its 24h window.
    setGoal('alpha', { last_progress_at: at(30) });
    const sid = 'local_11111111-2222-4333-8444-555555555555';
    const rec = (hoursAgo, archived = false) => fs.writeFileSync(path.join(ORG, sid + '.json'),
        JSON.stringify({ sessionId: sid, isArchived: archived, lastActivityAt: Date.parse(NOW) - hoursAgo * HOUR }));
    rec(1);
    run(['assign', 'alpha', '--session', sid]);
    setGoal('alpha', { last_progress_at: at(30) });
    r = run(['stalled']);
    check('stalled-silent-with-live-session', r.code === 0 && r.out === '' && r.err === '', JSON.stringify(r));
    // An open PR updated recently also counts as a live owner.
    fs.writeFileSync(PR_FILE, JSON.stringify({ 'acme/widgets#7': { state: 'OPEN', updatedAt: at(2) } }));
    rec(40);
    run(['assign', 'alpha', '--clear', '--pr', 'acme/widgets#7']);
    setGoal('alpha', { last_progress_at: at(30) });
    r = run(['stalled']);
    check('stalled-silent-with-live-pr', r.code === 0 && r.out === '' && r.err === '', JSON.stringify(r));
    // The session went idle 40h ago and the PR merged: nobody is on it, so it fires.
    fs.writeFileSync(PR_FILE, JSON.stringify({ 'acme/widgets#7': { state: 'MERGED', updatedAt: at(28) } }));
    run(['assign', 'alpha', '--session', sid]);
    setGoal('alpha', { last_progress_at: at(30) });
    r = run(['stalled']);
    const lines = r.out.trim().split('\n');
    check('stalled-fires-past-window', r.code === 0 && lines.length === 3 && /alpha \| stalled 30h/.test(lines[0]), r.out);
    check('stalled-names-unmet-and-next', /alpha \| unmet \| c2/.test(lines[1]) && /alpha \| next \| dispatch a worker/.test(lines[2]), r.out);
    // Inside the window it stays silent even with no owner.
    setGoal('alpha', { last_progress_at: at(10) });
    r = run(['stalled']);
    check('stalled-silent-inside-window', r.out === '' && r.err === '', r.out);
    // A PR whose state cannot be read is "could not tell", printed, never silent.
    fs.writeFileSync(PR_FILE, '{}');
    run(['assign', 'alpha', '--clear', '--pr', 'acme/widgets#8']);
    setGoal('alpha', { last_progress_at: at(30) });
    r = run(['stalled']);
    check('stalled-unknown-owner-prints', r.code === 2 && /alpha \| error/.test(r.out), JSON.stringify(r));
    run(['assign', 'alpha', '--clear']);
    setGoal('alpha', { last_progress_at: at(30) });
    // A waiting goal is quiet until its date.
    run(['wait', 'alpha', '--on', 'a reviewer', '--until', at(-5)]);
    r = run(['stalled']);
    check('waiting-goal-quiet', r.out === '', r.out);
    r = run(['stalled'], at(-6));
    check('waiting-goal-fires-after-date', /alpha \| next \| waiting on a reviewer expired/.test(r.out), r.out);
    run(['wait', 'alpha', '--clear']);
    setGoal('alpha', { last_progress_at: at(30) });

    // 5. Pointer conditions: prd.json and a mission queue, read through their own modules.
    const prd = path.join(TMP, 'prd.json');
    fs.writeFileSync(prd, JSON.stringify({ stories: { s1: { passes: true }, s2: { passes: 'needs-setup' } } }));
    const mcwd = path.join(TMP, 'proj');
    fs.mkdirSync(mcwd);
    addGoal('delta', [{ kind: 'prd', path: prd, quality: true }, { kind: 'mission', cwd: mcwd, item: 'ship' }]);
    run(['check', 'delta']);
    g = goal('delta');
    check('prd-needs-setup-is-unmet', g.done_when[0].last.result === 'unmet', g.done_when[0].last.evidence);
    check('mission-absent-is-unmet', g.done_when[1].last.result === 'unmet', g.done_when[1].last.evidence);
    fs.writeFileSync(prd, JSON.stringify({ stories: { s1: { passes: true }, s2: { passes: 'deferred' } } }));
    const mq = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'mission-queue.js');
    const menv = { ...process.env, AUTODEV_MISSIONS_DIR: MISSIONS };
    spawnSync(process.execPath, [mq, 'start', '--mission', 'fixture', '--cwd', mcwd], { env: menv, windowsHide: true });
    spawnSync(process.execPath, [mq, 'set', 'ship', 'done', '--note', 'merged', '--cwd', mcwd], { env: menv, windowsHide: true });
    r = run(['check', 'delta']);
    check('prd-and-mission-met', r.code === 0, r.out);

    // 6. A file condition needs content, not bare existence.
    const pick = path.join(TMP, 'PICK.md');
    fs.writeFileSync(pick, '');
    addGoal('echo', [{ kind: 'file', path: pick, min_bytes: 20, line: 'Decision:', quality: true }]);
    run(['check', 'echo']);
    check('empty-file-unmet', goal('echo').done_when[0].last.result === 'unmet', goal('echo').done_when[0].last.evidence);
    fs.writeFileSync(pick, '# Pick\n\nDecision: build the fixture tool\n');
    r = run(['check', 'echo']);
    check('file-with-content-met', r.code === 0, r.out);

    // 7. A judge condition is closed only by a recorded verdict, with the text it read.
    const summary = path.join(TMP, 'SUMMARY.md');
    fs.writeFileSync(summary, 'The summary answers the question.');
    addGoal('foxtrot', [{ kind: 'judge', text: 'the summary answers the question', source: summary, quality: true }]);
    r = run(['check', 'foxtrot']);
    check('judge-unmet-without-verdict', r.code === 1, r.out);
    run(['judge', 'foxtrot', 'c1', '--verdict', 'met', '--read', summary]);
    g = goal('foxtrot');
    check('judge-records-text', g.done_when[0].verdict.excerpt.includes('answers the question') && g.done_when[0].verdict.sha256.length === 64, JSON.stringify(g.done_when[0].verdict));
    r = run(['check', 'foxtrot']);
    check('judge-met-after-verdict', r.code === 0, r.out);

    // 7b. Working is not done. A goal with no quality condition never closes, even with every condition met.
    addGoal('juliet', [node('process.exit(0)')]);
    r = run(['done', 'juliet']);
    check('no-quality-condition-refused', r.code === 1 && /no quality condition/.test(r.out) && goal('juliet').state === 'open', r.out);
    // Functional conditions met, the quality condition unmet: it stays open and stays in stalled.
    addGoal('hotel', [node('process.exit(0)'), { ...node('process.exit(1)'), text: 'layout check passes', quality: true }]);
    run(['check']);
    setGoal('hotel', { last_progress_at: at(30) });
    run(['check']);
    r = run(['stalled']);
    check('quality-unmet-stays-open', goal('hotel').state === 'open' && goal('hotel').done_when[0].last.result === 'met', goal('hotel').state);
    check('quality-unmet-still-stalled', /hotel \| unmet \| c2 layout check passes/.test(r.out), r.out);
    // A goal whose only unmet condition is manual waits on a person: one batched line, once a day.
    addGoal('india', [MET_CMD, { kind: 'manual', text: 'client accepted it' }]);
    run(['check']);
    setGoal('india', { last_progress_at: at(30) });
    setGoal('juliet', { last_progress_at: at(1) });

    // 8. The tick: silent when not enabled, and silent on the quiet path.
    r = run(['tick']);
    check('tick-silent-when-disabled', r.code === 0 && r.out === '' && r.err === '' && !fs.existsSync(path.join(GOALS, 'loop.json')), JSON.stringify(r));
    run(['enable']);
    r = run(['tick']);
    check('tick-reports-stalled-once', /alpha \| stalled/.test(r.out) && /hotel \| stalled/.test(r.out), r.out);
    check('no-quality-never-auto-closes', goal('juliet').state === 'open' && goal('juliet').done_when[0].last.result === 'met', goal('juliet').state);
    check('check-closed-met-goals', ['delta', 'echo', 'foxtrot'].every((id) => goal(id).state === 'done'), ['delta', 'echo', 'foxtrot'].map((id) => goal(id).state).join());
    check('signoff-batched-one-line', /- goal \| sign-off \| 1 goal\(s\) .*india \(client accepted it\)/.test(r.out) && !/india \| stalled/.test(r.out), r.out);
    r = run(['tick'], at(-0.5));
    check('tick-respects-hourly-cadence', r.out === '' && r.err === '', r.out);
    r = run(['tick'], at(-2));
    check('quiet-path-zero-output', r.code === 0 && r.out === '' && r.err === '', JSON.stringify(r));
    r = run(['tick'], at(-25));
    check('tick-renotifies-after-window', /alpha \| stalled/.test(r.out), r.out);
    check('signoff-again-next-day', /sign-off \| .*india/.test(r.out), r.out);
    check('no-retry-cap-closes-a-goal', goal('hotel').state === 'open' && goal('alpha').state === 'open', `${goal('hotel').state} ${goal('alpha').state}`);

    // 9. A corrupt goal file is reported, never skipped.
    fs.writeFileSync(path.join(GOALS, 'golf.json'), '{ not json');
    r = run(['check']);
    check('corrupt-goal-reported', r.code === 2 && /golf \| error/.test(r.out), r.out);
    fs.unlinkSync(path.join(GOALS, 'golf.json'));

    // 10. The worker contract block names the done command and the rule.
    r = run(['brief', 'alpha']);
    check('brief-carries-contract', /Print GOAL-DONE alpha only after/.test(r.out) && /done alpha/.test(r.out) && /Never edit or remove a condition/.test(r.out), r.out);

    // 11. With no AUTODEV_GOALS_DIR the ledger lives under the config dir's autodev/goals.
    const CFG = path.join(TMP, 'config');
    const env = { ...process.env, CLAUDE_CONFIG_DIR: CFG, GOAL_LOOP_NOW: NOW };
    delete env.AUTODEV_GOALS_DIR;
    const d = spawnSync(process.execPath, [SCRIPT, 'add', 'kilo', '--title', 'Fixture goal kilo'], { env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    check('default-dir-under-config', d.status === 0 && fs.existsSync(path.join(CFG, 'autodev', 'goals', 'kilo.json')), `${d.status} ${d.stderr}`);

    // 12. Review findings, in a second ledger so the population below stays fixed.
    const G2 = { AUTODEV_GOALS_DIR: path.join(TMP, 'goals2') };
    const run2 = (args, now = NOW) => run(args, now, G2);
    const goal2 = (id) => JSON.parse(fs.readFileSync(path.join(G2.AUTODEV_GOALS_DIR, id + '.json'), 'utf8'));
    function add2(id, conds) {
        run2(['add', id, '--title', `Fixture goal ${id}`, '--stale-hours', '24']);
        for (const c of conds) run2(['condition', id, 'add', '--spec', JSON.stringify(c)]);
    }
    r = run2(['add', 'loop', '--title', 'Fixture loop']);
    check('loop-id-reserved', r.code === 1 && /reserved/.test(r.err) && !fs.existsSync(path.join(G2.AUTODEV_GOALS_DIR, 'loop.json')), r.err);

    // A judge verdict counts only for the condition's own source, and only while that text is unchanged.
    const brief2 = path.join(TMP, 'BRIEF.md');
    const other = path.join(TMP, 'OTHER.md');
    fs.writeFileSync(brief2, 'The brief names its acceptance test.');
    fs.writeFileSync(other, 'Unrelated text.');
    add2('lima', [{ kind: 'judge', text: 'the brief names its test', source: brief2, quality: true }]);
    r = run2(['judge', 'lima', 'c1', '--verdict', 'met', '--read', other]);
    check('judge-wrong-file-refused', r.code === 1 && /--read must name that file/.test(r.err) && !goal2('lima').done_when[0].verdict, r.err);
    run2(['judge', 'lima', 'c1', '--verdict', 'met', '--read', brief2]);
    r = run2(['check', 'lima']);
    check('judge-met-on-own-source', r.code === 0, r.out);
    fs.writeFileSync(brief2, 'The brief was rewritten after the verdict.');
    r = run2(['check', 'lima']);
    check('judge-source-changed-is-unmet', r.code === 1 && /changed since it was judged/.test(r.out), r.out);

    // Every condition met but none a quality one: it can never close, so stalled names it.
    add2('mike', [node('process.exit(0)')]);
    run2(['check']);
    const m = goal2('mike'); m.last_progress_at = at(30);
    fs.writeFileSync(path.join(G2.AUTODEV_GOALS_DIR, 'mike.json'), JSON.stringify(m));
    r = run2(['stalled']);
    check('all-met-no-quality-stalled', /mike \| unmet \| every condition met, but none is a quality condition/.test(r.out) && /mike \| next \| add a quality condition/.test(r.out), r.out);

    // A pr condition reads the PR's state.
    fs.writeFileSync(PR_FILE, JSON.stringify({ 'acme/gears#9': { state: 'MERGED', updatedAt: at(1) } }));
    add2('november', [{ kind: 'pr', pr: 'acme/gears#9', state: 'MERGED', quality: true }]);
    r = run2(['check', 'november']);
    check('pr-condition-met', r.code === 0, r.out);

    // The tick reports each unknown condition and each judge prompt once a day, not once an hour.
    add2('oscar', [{ kind: 'command', argv: ['no-such-binary-for-goal-loop'], quality: true }, { kind: 'command', argv: ['another-missing-binary'] }]);
    fs.writeFileSync(brief2, 'Fresh text to judge.');
    add2('papa', [{ kind: 'judge', text: 'fresh text reads well', source: brief2, quality: true }]);
    run2(['enable']);
    r = run2(['tick']);
    check('tick-errors-each-unknown', /oscar \| error \| c1/.test(r.out) && /oscar \| error \| c2/.test(r.out) && /papa \| judge \| c1/.test(r.out), r.out);
    r = run2(['tick'], at(-2));
    check('tick-errors-and-judge-deduped', !/oscar \| error/.test(r.out) && !/papa \| judge/.test(r.out), r.out);

    // An owner's write during a long check wins: the check does not write back its stale copy.
    const G3 = { AUTODEV_GOALS_DIR: path.join(TMP, 'goals3') };
    run(['add', 'quebec', '--title', 'Fixture goal quebec'], NOW, G3);
    run(['condition', 'quebec', 'add', '--spec', JSON.stringify({ ...node('setTimeout(() => {}, 4000)'), quality: true })], NOW, G3);
    const driver = path.join(TMP, 'race.js');
    fs.writeFileSync(driver, [
        "const { spawn, spawnSync } = require('child_process');",
        'const script = process.argv[2];',
        "const c = spawn(process.execPath, [script, 'check'], { env: process.env, windowsHide: true, stdio: 'ignore' });",
        "setTimeout(() => { spawnSync(process.execPath, [script, 'drop', 'quebec', '--by-owner', '--note', 'owner stopped it'], { env: process.env, windowsHide: true }); }, 1500);",
        "c.on('exit', (code) => console.log('check exit ' + code));",
    ].join('\n'));
    const race = spawnSync(process.execPath, [driver, SCRIPT], { env: { ...process.env, ...G3, GOAL_LOOP_NOW: NOW }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    const q = JSON.parse(fs.readFileSync(path.join(G3.AUTODEV_GOALS_DIR, 'quebec.json'), 'utf8'));
    check('owner-write-survives-long-check', q.state === 'dropped' && /check exit/.test(race.stdout), `${q.state} ${race.stdout} ${race.stderr}`);
    // The same race through done: the worker's done is refused and the owner's drop stands.
    const G4 = { AUTODEV_GOALS_DIR: path.join(TMP, 'goals4') };
    run(['add', 'quebec', '--title', 'Fixture goal quebec'], NOW, G4);
    run(['condition', 'quebec', 'add', '--spec', JSON.stringify({ ...node('setTimeout(() => {}, 4000)'), quality: true })], NOW, G4);
    fs.writeFileSync(driver, fs.readFileSync(driver, 'utf8').replace("[script, 'check']", "[script, 'done', 'quebec']").replace("stdio: 'ignore'", "stdio: 'inherit'"));
    const race2 = spawnSync(process.execPath, [driver, SCRIPT], { env: { ...process.env, ...G4, GOAL_LOOP_NOW: NOW }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    const q2 = JSON.parse(fs.readFileSync(path.join(G4.AUTODEV_GOALS_DIR, 'quebec.json'), 'utf8'));
    check('owner-write-survives-long-done', q2.state === 'dropped' && /changed while it was checked/.test(race2.stdout) && !/GOAL-DONE/.test(race2.stdout) && /check exit 2/.test(race2.stdout), `${q2.state} ${race2.stdout}`);

    // A wait that expires inside the stale window fires at once, not a window later.
    add2('romeo', [UNMET_CMD]);
    run2(['wait', 'romeo', '--on', 'a reviewer', '--until', at(-2)]);
    run2(['check', 'romeo']);
    r = run2(['stalled'], at(-3));
    check('expired-wait-fires-inside-window', /romeo \| stalled/.test(r.out), r.out);
    // Clearing a dead owner does not restart the stale clock.
    const before = goal2('romeo').last_progress_at;
    run2(['assign', 'romeo', '--clear'], at(-5));
    check('assign-clear-keeps-clock', goal2('romeo').last_progress_at === before, `${before} ${goal2('romeo').last_progress_at}`);
    // An alert sent before a wait does not mute the wait's expiry. A judge with no source yet is not prompted.
    add2('tango', [UNMET_CMD]);
    const t = goal2('tango'); t.last_progress_at = at(40);
    fs.writeFileSync(path.join(G2.AUTODEV_GOALS_DIR, 'tango.json'), JSON.stringify(t));
    add2('uniform', [{ kind: 'judge', text: 'the report reads well', source: path.join(TMP, 'NOT-YET.md'), quality: true }]);
    r = run2(['tick'], at(-3));
    check('tick-notifies-before-wait', /tango \| stalled/.test(r.out) && !/uniform \| judge/.test(r.out), r.out);
    run2(['wait', 'tango', '--on', 'a reviewer', '--until', at(-4)], at(-3));
    r = run2(['tick'], at(-5));
    check('expired-wait-not-muted-by-old-alert', /tango \| stalled/.test(r.out), r.out);
    if (process.platform === 'win32') {
        r = run2(['judge', 'lima', 'c1', '--verdict', 'unmet', '--read', brief2.toUpperCase()]);
        check('judge-path-case-insensitive-on-windows', r.code === 0, r.err);
    }

    // A live mission queue is a live owner. A manual close shows as met at once, before any check.
    const vcwd = path.join(TMP, 'proj-victor');
    fs.mkdirSync(vcwd);
    spawnSync(process.execPath, [mq, 'start', '--mission', 'victor-fixture', '--cwd', vcwd], { env: menv, windowsHide: true });
    spawnSync(process.execPath, [mq, 'add', 'step-one', '--cwd', vcwd], { env: menv, windowsHide: true });
    add2('victor', [UNMET_CMD, { kind: 'manual', text: 'client signed off' }]);
    run2(['assign', 'victor', '--mission-cwd', vcwd]);
    const v = goal2('victor'); v.last_progress_at = at(30);
    fs.writeFileSync(path.join(G2.AUTODEV_GOALS_DIR, 'victor.json'), JSON.stringify(v));
    const qf = fs.readdirSync(MISSIONS, { recursive: true }).map((f) => path.join(MISSIONS, f)).filter((f) => f.endsWith('.json') && fs.readFileSync(f, 'utf8').includes('step-one'));
    for (const f of qf) { const j = JSON.parse(fs.readFileSync(f, 'utf8')); j.updatedAt = NOW; fs.writeFileSync(f, JSON.stringify(j)); }
    r = run2(['stalled'], NOW);
    check('stalled-silent-with-live-mission', qf.length === 1 && !/victor \| stalled/.test(r.out), `${qf.length} ${r.out}`);
    run2(['condition', 'victor', 'close', 'c2', '--by-owner', '--note', 'signed on the call']);
    check('manual-close-shows-met-at-once', (goal2('victor').done_when[1].last || {}).result === 'met', JSON.stringify(goal2('victor').done_when[1].last));

    // A goal with no conditions says so.
    run2(['add', 'sierra', '--title', 'Fixture goal sierra']);
    r = run2(['stalled'], at(-30));
    check('no-conditions-named', /sierra \| unmet \| no conditions yet/.test(r.out) && /sierra \| next \| add conditions/.test(r.out), r.out);

    // 13. Fifth review: paths fixed at add time, lines printed before marks, a time budget.
    const G5 = { AUTODEV_GOALS_DIR: path.join(TMP, 'goals5') };
    const run5 = (args, now = NOW) => run(args, now, G5);
    const goal5 = (id) => JSON.parse(fs.readFileSync(path.join(G5.AUTODEV_GOALS_DIR, id + '.json'), 'utf8'));
    const WORK = path.join(TMP, 'work-dir');
    fs.mkdirSync(WORK, { recursive: true });
    fs.writeFileSync(path.join(WORK, 'marker.txt'), 'present');
    const env5 = { ...process.env, ...G5, CLAUDE_SESSION_STORE: STORE, AUTODEV_MISSIONS_DIR: MISSIONS, GOAL_LOOP_GH: GH, GOAL_LOOP_NOW: NOW };
    const inWork = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: WORK, env: env5, encoding: 'utf8', windowsHide: true });
    inWork(['add', 'xray', '--title', 'Fixture goal xray']);
    inWork(['condition', 'xray', 'add', '--spec', JSON.stringify({ kind: 'file', path: 'marker.txt' })]);
    inWork(['condition', 'xray', 'add', '--spec', JSON.stringify({ kind: 'command', argv: ['node', '-e', "process.exit(require('fs').existsSync('marker.txt') ? 0 : 3)"], quality: true })]);
    r = run5(['check', 'xray']);
    check('relative-paths-fixed-at-add', r.code === 0 && goal5('xray').done_when.every((c) => c.last.result === 'met') && path.isAbsolute(goal5('xray').done_when[0].path), r.out);
    r = run5(['condition', 'xray', 'add', '--spec', JSON.stringify({ kind: 'command', argv: ['node', '-e', ''], timeout_s: 100000 })]);
    check('timeout-capped', r.code === 1 && /timeout_s must be/.test(r.err), r.err);

    // A tick cut short has already printed what it saved for the goals it finished.
    const G6 = { AUTODEV_GOALS_DIR: path.join(TMP, 'goals6') };
    const run6 = (args, now = NOW) => run(args, now, G6);
    run6(['add', 'aa-first', '--title', 'Fixture goal aa']);
    run6(['condition', 'aa-first', 'add', '--spec', JSON.stringify({ kind: 'command', argv: ['no-such-binary-for-goal-loop'], quality: true })]);
    run6(['add', 'zz-slow', '--title', 'Fixture goal zz']);
    run6(['condition', 'zz-slow', 'add', '--spec', JSON.stringify({ kind: 'command', argv: ['node', '-e', 'setTimeout(() => {}, 30000)'], timeout_s: 60, quality: true })]);
    run6(['enable']);
    const cut = spawnSync(process.execPath, [SCRIPT, 'tick'], { env: { ...env5, ...G6 }, encoding: 'utf8', windowsHide: true, timeout: 8000 });
    check('tick-prints-before-cut', /aa-first \| error \| c1/.test(cut.stdout || ''), JSON.stringify(cut.stdout));

    // A time budget: goals past it wait for the next tick, which checks them first.
    const G7 = { AUTODEV_GOALS_DIR: path.join(TMP, 'goals7') };
    const run7 = (args, now = NOW) => run(args, now, G7);
    const goal7 = (id) => JSON.parse(fs.readFileSync(path.join(G7.AUTODEV_GOALS_DIR, id + '.json'), 'utf8'));
    for (const id of ['bb-one', 'bb-two']) { run7(['add', id, '--title', 'Fixture goal ' + id]); run7(['condition', id, 'add', '--spec', JSON.stringify(UNMET_CMD)]); }
    run7(['enable']);
    r = run7(['tick', '--budget-s', '0']);
    const firstPass = ['bb-one', 'bb-two'].filter((id) => goal7(id).last_check_at).length;
    check('tick-budget-defers', firstPass === 1 && /1 open goal\(s\) not checked within 0s/.test(r.out), r.out);
    run7(['tick', '--budget-s', '0'], at(-2));
    check('tick-budget-carries-over', ['bb-one', 'bb-two'].every((id) => goal7(id).last_check_at), ['bb-one', 'bb-two'].map((id) => goal7(id).last_check_at).join());

    // The budget reserves each goal's worst case, and a skipped goal is not judged stalled on old results.
    const G8 = { AUTODEV_GOALS_DIR: path.join(TMP, 'goals8') };
    const run8 = (args, now = NOW) => run(args, now, G8);
    const goal8 = (id) => JSON.parse(fs.readFileSync(path.join(G8.AUTODEV_GOALS_DIR, id + '.json'), 'utf8'));
    run8(['add', 'cc-one', '--title', 'Fixture goal cc-one']);
    run8(['condition', 'cc-one', 'add', '--spec', JSON.stringify(UNMET_CMD)]);
    run8(['add', 'cc-two', '--title', 'Fixture goal cc-two']);
    run8(['condition', 'cc-two', 'add', '--spec', JSON.stringify({ ...UNMET_CMD, timeout_s: 120 })]);
    run8(['enable']);
    r = run8(['tick', '--budget-s', '100'], at(-30));
    check('tick-budget-reserves-worst-case', goal8('cc-one').last_check_at && !goal8('cc-two').last_check_at, r.out);
    check('skipped-goal-not-stalled', /cc-one \| stalled/.test(r.out) && !/cc-two \| stalled/.test(r.out), r.out);

    // Population floor: the status listing saw every goal this suite made.
    r = run(['status', '--json']);
    const ids = JSON.parse(r.out).map((x) => x.id).sort().join(',');
    check('population', ids === 'alpha,alpha-line,alpha-missing,bravo,charlie,delta,echo,foxtrot,hotel,india,juliet', ids);
} catch (e) {
    failed++;
    console.log(`FAIL crashed | ${e.stack}`);
} finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}

console.log(`\ngoal-loop: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
