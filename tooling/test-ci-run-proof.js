#!/usr/bin/env node
'use strict';
// Tests for tooling/ci-run-proof.js: which GitHub runs prove the full gate.
//
// Three parts, no network in any of them.
//   1. This tree's ci.yml runs every step of this tree's gate:chain. The step
//      list comes from package.json, so a step added there and not to ci.yml is
//      red here, before a release needs it.
//   2. Every refusal, from fixed GitHub answers that differ from a good run in
//      one way. Each case then runs against a copy of the subject with that one
//      check removed and must NOT be refused there, so no case passes because
//      some other check happened to catch it.
//   3. Every read that can fail gives "could not tell", never a verdict.
//
// Run: node tooling/test-ci-run-proof.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SUBJECT = path.join(__dirname, 'ci-run-proof.js');
const proof = require('./ci-run-proof.js');

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
    if (ok) { passed++; console.log(`ok ${name}`); } else { failed++; console.log(`FAIL ${name}${detail ? ' | ' + detail : ''}`); }
}

// -- 1. This tree -------------------------------------------------------------

const realCi = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const realPkg = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
const realSteps = proof.gateStepsOf(realPkg) || [];
{
    const missing = proof.uncoveredSteps(realCi, realSteps);
    check(`ci.yml runs every gate:chain step (${realSteps.length} steps)`, realSteps.length >= 10 && missing.length === 0,
        `add these to .github/workflows/ci.yml, each as its own plain step: ${missing.join(', ') || '(the chain gave no steps)'}`);

    const pkg = JSON.parse(realPkg);
    pkg.scripts['gate:chain'] += ' && npm run check:planted';
    const planted = proof.uncoveredSteps(realCi, proof.gateStepsOf(JSON.stringify(pkg)));
    check('a step added to gate:chain and not to ci.yml is named', planted.join() === 'npm run check:planted', planted.join());

    // Each real step in turn, taken out of ci.yml.
    const silent = realSteps.filter((step) => {
        const cut = realCi.split('\n').filter((l) => !(/^ {6}(- | {2})run: /.test(l) && l.includes(`run: ${step}`) && /^(?: --|$)/.test(l.split(`run: ${step}`)[1]))).join('\n');
        return cut === realCi || !proof.uncoveredSteps(cut, realSteps).includes(step);
    });
    check('taking any one step out of ci.yml is named', silent.length === 0, `not noticed: ${silent.join(', ')}`);

    check('ci.yml holds no setting the proof does not know', proof.unknownSettings(realCi, realSteps).length === 0,
        `a release could not use its run. Read each, and if it cannot change what a gate step tests, add it to the lists in ci-run-proof.js: ${proof.unknownSettings(realCi, realSteps).join(' ; ')}`);

    // Settings that could empty a gate step, each put into today's ci.yml.
    const TOP = /^jobs:$/m;
    const JOB = /^ {2}test:$/m;
    const CHECKOUT = /^ {6}- uses: actions\/checkout@v\d+$/m;
    const STEP = /^ {8}run: npm test$/m;
    const settings = [
        [TOP, "defaults:\n  run:\n    shell: 'true {0}'\njobs:"], [TOP, 'env:\n  NODE_OPTIONS: x\njobs:'],
        ...['defaults:\n      run:\n        shell: bash', 'env:\n      A: b', 'container: node:22', 'services:\n      a: b', 'if: false', 'continue-on-error: true', 'needs: sweep', 'name: other']
            .map((x) => [JOB, `  test:\n    ${x}`]),
        ...['ref: stable', 'repository: evil/widget', 'path: elsewhere'].map((x) => [CHECKOUT, `$&\n        with:\n          ${x}`]),
        ...['shell: bash', 'working-directory: x', 'continue-on-error: true', 'env:\n          A: b', 'if: false', "if: matrix.os == 'ubuntu-latest'"].map((x) => [STEP, `$&\n        ${x}`]),
        [/^ {4}runs-on: ubuntu-latest$/m, '    runs-on: self-hosted'], [/^ {8}part: .*$/m, "        part: ['1/3', '1/3', '1/3']"],
    ];
    const accepted = settings.filter(([at, by]) => { const t = realCi.replace(at, by); return t === realCi || proof.unknownSettings(t, realSteps).length === 0; });
    check(`each of ${settings.length} settings that could empty a gate step is refused`, accepted.length === 0, JSON.stringify(accepted.map((x) => x[1])));

    const oses = ['ubuntu', 'windows', 'macos'].every((o) => realCi.includes(`${o}-latest`));
    check('ci.yml still builds the six jobs a release needs', oses && realCi.includes("part: ['1/3', '2/3', '3/3']")
        && realCi.includes('name: Prove every suite can fail (${{ matrix.part }})') && proof.EXPECTED_JOBS.length === 6, 'EXPECTED_JOBS and the matrix disagree');
}

// -- 2. Fixed answers ---------------------------------------------------------

const REPO = 'acme/widget';
const ID = '4242';
const RUN_SHA = 'a'.repeat(40);
const COMMIT = 'c'.repeat(40);
const TREE = 'e'.repeat(40);
const CHAIN = 'npm test && npm run check:suites && npm run check:docs';
const CI = `name: CI
on:
  push:
    branches: [main]
jobs:
  test:
    runs-on: \${{ matrix.os }}
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, windows-latest, macos-latest]
    steps:
      - uses: actions/checkout@v5
      - name: Run the suites
        run: npm test
      - name: Docs
        if: matrix.os == 'ubuntu-latest'
        run: npm run check:docs
  sweep:
    name: Prove every suite can fail (\${{ matrix.part }})
    runs-on: ubuntu-latest
    strategy:
      matrix:
        part: ['1/3', '2/3', '3/3']
    steps:
      - run: npm run check:suites -- --shard \${{ matrix.part }}
`;

const step = (name, conclusion = 'success') => ({ name, conclusion, status: 'completed' });
const job = (name, steps) => ({ name, status: 'completed', conclusion: 'success', steps });

/** GitHub's and git's answers for a run that proves COMMIT. A case edits its own copy. */
function world() {
    return {
        run: {
            id: Number(ID), path: '.github/workflows/ci.yml', event: 'push', status: 'completed', conclusion: 'success',
            head_sha: RUN_SHA, repository: { full_name: 'Acme/Widget' }, head_repository: { full_name: 'Acme/Widget' },
        },
        jobs: [
            job('test (ubuntu-latest)', [step('Run the suites'), step('Docs')]),
            job('test (windows-latest)', [step('Run the suites'), step('Docs', 'skipped')]),
            job('test (macos-latest)', [step('Run the suites'), step('Docs', 'skipped')]),
            ...['1/3', '2/3', '3/3'].map((p) => job(`Prove every suite can fail (${p})`, [step(`Run npm run check:suites -- --shard ${p}`)])),
        ],
        runTree: TREE,
        ci: CI,
        chain: CHAIN,
        fail: null,   // a route or git argument to refuse
        answer: {},   // route suffix to a raw answer
    };
}

function prove(w, subject = proof, id = ID) {
    const asked = [];
    const reply = (key, body) => {
        asked.push(key);
        if (w.fail && key.includes(w.fail)) return { ok: false, out: '', why: 'planted failure' };
        const raw = Object.keys(w.answer).find((k) => key.endsWith(k));
        return { ok: true, out: raw ? w.answer[raw] : body, why: '' };
    };
    const api = (route) => {
        if (route === `repos/${REPO}/actions/runs/${ID}`) return reply(route, JSON.stringify(w.run));
        if (route === `repos/${REPO}/actions/runs/${ID}/jobs?per_page=100`) return reply(route, JSON.stringify({ total_count: w.jobs.length, jobs: w.jobs }));
        if (route === `repos/${REPO}/git/commits/${RUN_SHA}`) return reply(route, JSON.stringify({ tree: { sha: w.runTree } }));
        return { ok: false, out: '', why: `unexpected route ${route}` };
    };
    const git = (...args) => {
        const a = args.join(' ');
        if (a.endsWith('^{commit}')) return reply(a, COMMIT);
        if (a.endsWith('^{tree}')) return reply(a, TREE);
        if (a === `show ${COMMIT}:package.json`) return reply(a, JSON.stringify({ scripts: { 'gate:chain': w.chain } }));
        if (a === `show ${COMMIT}:.github/workflows/ci.yml`) return reply(a, w.ci);
        return { ok: false, out: '', why: `unexpected git ${a}` };
    };
    return { ...subject.proveRun({ repo: REPO, id, commit: 'v1.0.0', api, git }), asked };
}

const source = fs.readFileSync(SUBJECT, 'utf8').replace(/\r\n/g, '\n');

/** The subject with `from` replaced by `to`, loaded without writing a file. Null when the anchor is not there once. */
function without(from, to) {
    if (source.split(from).length !== 2) return null;
    const file = path.join(__dirname, 'ci-run-proof.planted.js');
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(__dirname);
    m._compile(source.replace(from, () => to).replace(/^#!.*/, ''), file);
    return m.exports;
}

const winJob = (w) => w.jobs.find((j) => j.name === 'test (windows-latest)');
const linux = (w) => w.jobs.find((j) => j.name === 'test (ubuntu-latest)');

// [what, edit to the good world, the refusal, the check removed: from, to]
const REFUSALS = [
    ['a run of another repository', (w) => { w.run.repository.full_name = 'evil/widget'; }, /belongs to evil\/widget/,
        'if (!same(owner, f.repo) || !same(from, f.repo))', 'if (!same(from, f.repo))'],
    ['a run whose head comes from a fork', (w) => { w.run.head_repository.full_name = 'evil/widget'; }, /head from evil\/widget/,
        'if (!same(owner, f.repo) || !same(from, f.repo))', 'if (!same(owner, f.repo))'],
    ['a run of another workflow', (w) => { w.run.path = '.github/workflows/other.yml'; }, /ran workflow .*other\.yml/,
        'if (wf !== WORKFLOW)', 'if (false)'],
    ['a pull_request run', (w) => { w.run.event = 'pull_request'; }, /triggered by pull_request/,
        'if (!EVENTS.includes(run.event))', 'if (false)'],
    ['a run that is not completed', (w) => { w.run.status = 'in_progress'; }, /is in_progress, not completed/,
        "if (run.status !== 'completed')", 'if (false)'],
    ['a run that did not succeed', (w) => { w.run.conclusion = 'failure'; }, /concluded failure/,
        "else if (run.conclusion !== 'success')", 'else if (false)'],
    ['a run of another tree', (w) => { w.runTree = 'f'.repeat(40); }, /with tree f{40}, but c{40} has tree e{40}/,
        'if (!f.runTree || f.runTree !== f.commitTree)', 'if (false)'],
    ['a missing job', (w) => { w.jobs = w.jobs.filter((j) => j !== winJob(w)); }, /has no job "test \(windows-latest\)"/,
        'if (!mine.length) no', 'if (false) no'],
    ['a skipped job', (w) => { winJob(w).conclusion = 'skipped'; }, /job "test \(windows-latest\)" is skipped/,
        "mine.find((j) => j.conclusion !== 'success')", 'mine.find(() => false)'],
    ['a ci.yml without one of the gate steps', (w) => { w.ci = CI.replace(/      - name: Docs\n.*\n.*\n/, ''); }, /does not run the gate step "npm run check:docs"/,
        'if (!c.where.length) {', 'if (!c.where.length) continue; if (false) {'],
    ['a ci.yml whose step a longer command hides', (w) => { w.ci = CI.replace('run: npm run check:docs', 'run: npm run check:docs || true'); }, /npm run check:docs/,
        'return steps.find((x) => s.run === x);', 'return steps.find((x) => String(s.run).startsWith(x));'],
    ['a ci.yml step folded over a second line', (w) => { w.ci = CI.replace('run: npm run check:docs', 'run: npm run check:docs\n          || true'); }, /npm run check:docs/,
        "else step['(nested)'] = [step['(nested)'], body].filter(Boolean).join(' ');", ''],
    ['a ci.yml step under a condition no release leg meets', (w) => { w.ci = CI.replace("matrix.os == 'ubuntu-latest'", 'false'); }, /npm run check:docs/,
        'if (s.if !== undefined && s.if !== UBUNTU_ONLY) return undefined;', ''],
    ['a ci.yml step with a key that can change what it runs', (w) => { w.ci = CI.replace('        run: npm run check:docs', '        working-directory: elsewhere\n        run: npm run check:docs'); }, /npm run check:docs/,
        "Object.keys(s).every((k) => ['name', 'run', 'if'].includes(k))", 'true'],
    ['npm test limited to ubuntu', (w) => { w.ci = CI.replace('        run: npm test', "        if: matrix.os == 'ubuntu-latest'\n        run: npm test"); winJob(w).steps[0].conclusion = 'skipped'; }, /npm test/,
        "const EVERY_SYSTEM = ['npm test'];", 'const EVERY_SYSTEM = [];'],
    ['a step without an `if` that Windows did not run', (w) => { winJob(w).steps[0].conclusion = 'skipped'; }, /"npm test" is skipped in job "test \(windows-latest\)"/,
        '(whole.if ? [LINUX_JOB] : TEST_JOBS)', '[LINUX_JOB]'],
    ['a checkout of another ref', (w) => { w.ci = CI.replace('checkout@v5', 'checkout@v5\n        with:\n          ref: stable'); }, /does not know: step in test: uses: actions\/checkout@v5\|with: \|\(nested\): ref: stable$/,
        'checkout@v\\d+$/', 'checkout@v\\d+/'],
    ['a default shell for the whole workflow', (w) => { w.ci = "defaults:\n  run:\n    shell: 'true {0}'\n" + CI; }, /does not know: line 1: defaults:$/,
        'TOP_KEYS.includes(key) &&', ''],
    ['a job in a container', (w) => { w.ci = CI.replace('  test:\n', '  test:\n    container: other\n'); }, /does not know: line 7: container: other$/,
        'known(key !== null && JOBS[job][key] === value) ? key : null', 'key'],
    ['a job key continued on a second line', (w) => { w.ci = CI.replace('    runs-on: ubuntu-latest\n', '    runs-on: ubuntu-latest\n      more\n'); }, /does not know: line \d+: more$/,
        "if (part !== 'steps') { known(part === null); return; }", "if (part !== 'steps') return;"],
    ['a strategy setting', (w) => { w.ci = CI.replace('      matrix:\n', '      max-parallel: 1\n      matrix:\n'); }, /does not know: line \d+: max-parallel: 1$/,
        "if (part === 'strategy') { known(STRATEGY[job].test(" + '`${indent} ${body}`' + ')); return; }', "if (part === 'strategy') return;"],
    ['a third job, which could borrow a name', (w) => { w.ci = CI + '  decoy:\n    name: test (windows-latest)\n'; }, /does not know: line \d+: decoy:$/,
        'job = known(key !== null && Object.hasOwn(JOBS, key) && !value) ? key : null;', 'job = key !== null && Object.hasOwn(JOBS, key) && !value ? key : null;'],
    ['a step that is neither setup nor a gate step', (w) => { w.ci = CI.replace('      - name: Docs', '      - run: git checkout stable\n      - name: Docs'); }, /does not know: step in test: run: git checkout stable$/,
        '!SETUP_STEPS.some((re) => re.test(text(s)))', 'false'],
    ['a line at an indent the reader does not use', (w) => { w.ci = CI.replace('      - name: Docs\n', '      - name: Docs\n       odd: 1\n'); }, /does not know: line \d+: odd: 1$/,
        'if (!known(step !== null && indent >= 8)) return;', 'if (step === null || indent < 8) return;'],
    ['a gate step the run recorded as skipped', (w) => { linux(w).steps[1].conclusion = 'skipped'; }, /"npm run check:docs" is skipped in job "test \(ubuntu-latest\)"/,
        "ran.some((s) => s.conclusion !== 'success')", 'false'],
    ['a gate step the run did not record', (w) => { linux(w).steps.pop(); }, /"npm run check:docs" is not recorded in job/,
        '!ran.length ||', ''],
];

{
    const good = prove(world());
    check('a green push run on the same tree proves it', !good.error && good.refusals.length === 0, JSON.stringify(good.refusals || good.error));
    const w = world();
    w.run.event = 'workflow_dispatch';
    w.run.path += '@refs/heads/main';
    const d = prove(w);
    check('so does a green dispatch run, with its path spelled @ref', !d.error && d.refusals.length === 0, JSON.stringify(d.refusals || d.error));
    w.run.run_attempt = 2;
    check('a rerun is named as one', / attempt 2 of /.test(proof.describeRun(REPO, w)), proof.describeRun(REPO, w));
}

for (const [what, edit, re, from, to] of REFUSALS) {
    const w = world();
    edit(w);
    const r = prove(w);
    const hit = (r.refusals || []).filter((x) => re.test(x));
    check(`${what} is refused`, !r.error && hit.length >= 1 && hit.length === r.refusals.length, JSON.stringify(r.refusals || r.error));
    const planted = without(from, to);
    const p = planted && prove(w, planted);
    check(`${what} passes once its check is removed`, Boolean(p) && !p.error && p.refusals.length === 0,
        planted ? JSON.stringify(p.refusals || p.error) : `the anchor is not in the subject exactly once: ${from}`);
}

// Every expected job, each way it can fail to be a success.
for (const name of proof.EXPECTED_JOBS) {
    const bad = [];
    for (const how of ['missing', 'skipped', 'cancelled', 'failure', 'unfinished']) {
        const w = world();
        const j = w.jobs.find((x) => x.name === name);
        if (how === 'missing') w.jobs = w.jobs.filter((x) => x !== j);
        else j.conclusion = how === 'unfinished' ? null : how;
        const r = prove(w);
        if (r.error || !r.refusals.some((x) => x.includes(`job "${name}"`))) bad.push(how);
    }
    check(`"${name}" missing, skipped, cancelled, failed or unfinished is refused`, bad.length === 0, `accepted: ${bad.join(', ')}`);
}

// -- 3. Could not tell ---------------------------------------------------------

const UNREADABLE = [
    ['the run cannot be read', (w) => { w.fail = `runs/${ID}`; }],
    ['the jobs cannot be read', (w) => { w.fail = '/jobs'; }],
    ['the run\'s commit cannot be read', (w) => { w.fail = 'git/commits'; }],
    ['the release commit is not in the clone', (w) => { w.fail = '^{commit}'; }],
    ['ci.yml cannot be read at the commit', (w) => { w.fail = 'ci.yml'; }],
    ['package.json cannot be read at the commit', (w) => { w.fail = 'package.json'; }],
    ['the run answer is not JSON', (w) => { w.answer[`runs/${ID}`] = '<html>'; }],
    ['the run answer is empty JSON', (w) => { w.answer[`runs/${ID}`] = '{}'; }],
    ['the run answer is another run', (w) => { w.run.id = 1; }],
    ['the job list is cut short', (w) => { w.answer['per_page=100'] = JSON.stringify({ total_count: 7, jobs: w.jobs }); }],
    ['the job list is not a list', (w) => { w.answer['per_page=100'] = '{"total_count":0}'; }],
    ['the commit answer has no tree', (w) => { w.answer[RUN_SHA] = '{}'; }],
    ['the gate chain cannot be split into steps', (w) => { w.chain = 'npm test; npm run check:docs'; }],
    ['there is no gate chain', (w) => { w.chain = undefined; }],
];
for (const [what, edit] of UNREADABLE) {
    const w = world();
    edit(w);
    const r = prove(w);
    check(`could not tell when ${what}`, typeof r.error === 'string' && r.error.length > 0 && r.refusals === undefined, JSON.stringify(r));
}
for (const id of ['', null, 'latest', '12/../13', '-1']) {
    const r = prove(world(), proof, id);
    check(`the run id ${JSON.stringify(id)} is refused before anything is read`, /must be a number/.test(r.error || '') && r.asked.length === 0, JSON.stringify(r));
}

// The command itself: a GitHub that cannot be read exits 2. An empty gh config and
// no token make gh refuse before it opens a connection, and no gh at all fails too.
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-run-proof-'));
    const env = { ...process.env, GH_CONFIG_DIR: dir };
    for (const k of Object.keys(env)) if (/^(GH|GITHUB)_(ENTERPRISE_)?TOKEN$/i.test(k)) delete env[k];
    const cli = (...args) => {
        const r = spawnSync(process.execPath, [SUBJECT, ...args], { cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 90000 });
        return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const r = cli('--run', ID);
    check('the command exits 2 when GitHub cannot be read', r.code === 2 && /could not tell: gh api .* failed/.test(r.out) && !/proves the full gate/.test(r.out), `exit ${r.code} ${r.out}`);
    const none = cli();
    check('the command exits 2 without a run id', none.code === 2 && /--run RUN_ID is required/.test(none.out), `exit ${none.code} ${none.out}`);
    const odd = cli('--run', ID, '--force', 'yes');
    check('the command exits 2 on an unknown argument', odd.code === 2 && /unknown or empty argument --force/.test(odd.out), `exit ${odd.code} ${odd.out}`);
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
