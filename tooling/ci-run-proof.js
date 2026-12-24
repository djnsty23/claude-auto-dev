#!/usr/bin/env node
'use strict';
// ci-run-proof.js: does one GitHub Actions run prove the full gate on a commit's tree?
//
// The full gate runs on GitHub: .github/workflows/ci.yml, on every push to main
// and on workflow_dispatch. publish-release.js --ci-run asks this file whether a
// run counts, and this file reads the run and its jobs from GitHub's API itself.
// It never reads a log, so there is no text to forge or misread.
//
// A run counts only when ALL of these hold:
//   repo     the run and its head belong to the repository being released
//   workflow it ran .github/workflows/ci.yml
//   event    push or workflow_dispatch. A pull_request runs Linux only, on a merge
//            commit nobody releases
//   result   it is completed with conclusion success
//   tree     its commit has exactly the tree of the commit being released
//   jobs     all six expected jobs are there and each succeeded, so a missing,
//            skipped or cancelled one refuses
//   steps    ci.yml on that tree runs every step of scripts["gate:chain"], and the
//            run's own record shows each of those steps succeeded
//
// THE WORKFLOW IS READ CLOSED. A gate step counts only when ci.yml has a step whose
// whole `run` is that command, and one without an `if` counts only when it succeeded
// on all three systems, as `npm test` always must. Any key, job or step this file
// does not know refuses the run. tooling/test-ci-run-proof.js holds this tree's
// ci.yml to both, so a change that would cost the next release its proof is red in
// its own PR. A new harmless setting is added to the lists below, on purpose.
//
//   node tooling/ci-run-proof.js --run RUN_ID [--commit REF] [--repo OWNER/NAME]
//     --commit defaults to HEAD, --repo to package.json's repository. Read-only.
// Exit: 0 the run proves the commit's tree, 1 it does not, 2 could not tell
//       (GitHub or git could not be read, or an answer had an unknown shape)

const path = require('path');
const { spawnSync } = require('child_process');
const { readGateChain } = require('./gate-lock.js');
const { splitChain } = require('./gate-steps.js');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW = '.github/workflows/ci.yml';
const EVENTS = ['push', 'workflow_dispatch'];
const RUN_ID_RE = /^[1-9]\d*$/;
const PARTS = ['1/3', '2/3', '3/3'];
// The Linux job runs every step. The other two skip the ubuntu-gated ones by design.
const LINUX_JOB = 'test (ubuntu-latest)';
const TEST_JOBS = [LINUX_JOB, 'test (windows-latest)', 'test (macos-latest)'];
const sweepJob = (part) => `Prove every suite can fail (${part})`;
const EXPECTED_JOBS = [...TEST_JOBS, ...PARTS.map(sweepJob)];
const UBUNTU_ONLY = "matrix.os == 'ubuntu-latest'";
const SHARD = ' -- --shard ${{ matrix.part }}';

// The settings this check understands, and nothing else. A workflow can keep every
// gate command and still test nothing: a checkout of another ref, a default shell
// that ignores its script, a job that borrows another's name. So any top-level key,
// job, job key, strategy line or step outside these lists refuses the run. What is
// under `on`, `concurrency` and `permissions` cannot change what a step runs, and
// the event is judged from the run itself, so that is not read.
const TOP_KEYS = ['name', 'on', 'concurrency', 'permissions', 'jobs'];
const JOBS = {
    test: { 'runs-on': '${{ matrix.os }}', strategy: '', steps: '' },
    sweep: { name: sweepJob('${{ matrix.part }}'), 'runs-on': 'ubuntu-latest', strategy: '', steps: '' },
};
// By job, each strategy line as its indent and its text. The systems a run used are
// read from its job names, so the value of `os` is not held here.
const STRATEGY = {
    test: /^(6 fail-fast: (true|false)|6 matrix:|8 os: .+)$/,
    sweep: /^(6 fail-fast: (true|false)|6 matrix:|8 part: \['1\/3', '2\/3', '3\/3'\])$/,
};
// The steps that are not gate steps, each as its keys and values joined by '|'.
const SETUP_STEPS = [
    /^uses: actions\/checkout@v\d+$/,
    /^uses: actions\/setup-node@v\d+\|with: \|\(nested\): node-version: '\d+'$/,
    /^name: [^|]+\|run: npm install --no-save --no-package-lock --ignore-scripts --no-audit --no-fund typescript@[\d.]+$/,
];
// These must pass on every system: under an ubuntu-only `if`, the Windows and macOS
// jobs are green having tested nothing.
const EVERY_SYSTEM = ['npm test'];

/**
 * { jobs: { test: [step, ...], sweep: [...] }, unknown: [text, ...] } from the
 * workflow text, each step a map of its own keys. It reads the block layout ci.yml
 * uses: jobs at two spaces, job keys at four, step items at six, step keys at eight.
 * `unknown` names every line outside that layout or the lists above.
 */
function readWorkflow(text) {
    const jobs = { test: [], sweep: [] };
    const unknown = [];
    let top = null;
    let job = null;
    let part = null;
    let step = null;
    String(text).split(/\r?\n/).forEach((line, n) => {
        if (!line.trim() || /^\s*#/.test(line)) return;
        const indent = line.length - line.trimStart().length;
        const body = line.trim();
        const kv = /^([\w-]+):(?: +(.*))?$/.exec(body);
        const [key, value] = kv ? [kv[1], kv[2] || ''] : [null, body];
        const known = (ok) => { if (!ok) unknown.push(`line ${n + 1}: ${body}`); return ok; };
        if (indent === 0) { top = key; job = null; known(TOP_KEYS.includes(key) && (key !== 'jobs' || !value)); return; }
        if (top !== 'jobs') return;
        if (indent === 2) { job = known(key !== null && Object.hasOwn(JOBS, key) && !value) ? key : null; part = null; return; }
        if (!job) return; // under a job or key already named as unknown
        if (indent === 4) { part = known(key !== null && JOBS[job][key] === value) ? key : null; return; }
        if (part === 'strategy') { known(STRATEGY[job].test(`${indent} ${body}`)); return; }
        if (part !== 'steps') { known(part === null); return; }
        const item = /^ {6}- ([\w-]+):(?: +(.*))?$/.exec(line);
        if (item) { step = { [item[1]]: item[2] || '' }; jobs[job].push(step); return; }
        if (!known(step !== null && indent >= 8)) return;
        // A block value, a nested map or a folded command is kept, so the step is no plain one.
        if (indent === 8 && key !== null) step[key] = value;
        else step['(nested)'] = [step['(nested)'], body].filter(Boolean).join(' ');
    });
    return { jobs, unknown };
}

/**
 * The gate step this workflow step runs, or undefined. In the test job its `run` is
 * the command itself, in the sweep the command cut into the sweep's three parts. Any
 * key beyond name, run and an ubuntu-only `if` can change what runs.
 */
function gateStepOf(job, s, steps) {
    if (!Object.keys(s).every((k) => ['name', 'run', 'if'].includes(k))) return undefined;
    if (job === 'sweep') return s.if === undefined ? steps.find((x) => s.run === x + SHARD) : undefined;
    if (s.if !== undefined && s.if !== UBUNTU_ONLY) return undefined;
    if (s.if !== undefined && EVERY_SYSTEM.includes(s.run)) return undefined;
    return steps.find((x) => s.run === x);
}

/** Every setting and step of the workflow text that this check does not know. */
function unknownSettings(ciText, steps) {
    const { jobs, unknown } = readWorkflow(ciText);
    const text = (s) => Object.entries(s).map(([k, v]) => `${k}: ${v}`).join('|');
    const odd = Object.entries(jobs).flatMap(([job, list]) => list
        .filter((s) => !gateStepOf(job, s, steps) && !SETUP_STEPS.some((re) => re.test(text(s))))
        .map((s) => `step in ${job}: ${text(s)}`));
    return [...unknown, ...odd];
}

/**
 * Where each gate step runs in CI: { step, where: [{ job, name }] }, `job` and
 * `name` as GitHub's jobs API spells them. An empty `where` is a step CI does not
 * run. A step without an `if` runs, and so must succeed, on all three systems.
 */
function coverage(ciText, steps) {
    const { jobs } = readWorkflow(ciText);
    const named = (s) => s.name || `Run ${s.run}`;
    return steps.map((step) => {
        const whole = jobs.test.find((s) => gateStepOf('test', s, steps) === step);
        if (whole) return { step, where: (whole.if ? [LINUX_JOB] : TEST_JOBS).map((job) => ({ job, name: named(whole) })) };
        const cut = jobs.sweep.find((s) => gateStepOf('sweep', s, steps) === step);
        if (cut) return { step, where: PARTS.map((p) => ({ job: sweepJob(p), name: named(cut).replace('${{ matrix.part }}', p) })) };
        return { step, where: [] };
    });
}

/** The steps of `steps` that the workflow text does not run. */
function uncoveredSteps(ciText, steps) {
    return coverage(ciText, steps).filter((c) => !c.where.length).map((c) => c.step);
}

/** The gate steps of a package.json text, or null when the chain cannot be read as steps. */
function gateStepsOf(pkgText) {
    let pkg;
    try { pkg = JSON.parse(pkgText); } catch { return null; }
    const chain = readGateChain(pkg);
    const steps = typeof chain === 'string' ? splitChain(chain) : null;
    return Array.isArray(steps) && steps.length ? steps : null;
}

const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/**
 * Pure: every reason the run does not prove the tree. An empty list means it does.
 * f: { repo, run, jobs, runTree, commit, commitTree, ciText, steps }
 */
function judgeRun(f) {
    const no = [];
    const { run, jobs } = f;
    const label = `run ${run.id}`;
    const owner = run.repository && run.repository.full_name;
    const from = run.head_repository && run.head_repository.full_name;
    if (!same(owner, f.repo) || !same(from, f.repo)) no.push(`${label} belongs to ${owner || 'no repository'} with a head from ${from || 'no repository'}, not ${f.repo}`);
    const wf = String(run.path || '').replace(/@.*$/, '');
    if (wf !== WORKFLOW) no.push(`${label} ran workflow ${wf || 'none'}, not ${WORKFLOW}`);
    if (!EVENTS.includes(run.event)) no.push(`${label} was triggered by ${run.event || 'nothing'}, not ${EVENTS.join(' or ')}`);
    if (run.status !== 'completed') no.push(`${label} is ${run.status || 'in an unknown state'}, not completed`);
    else if (run.conclusion !== 'success') no.push(`${label} concluded ${run.conclusion || 'nothing'}, not success`);
    if (!f.runTree || f.runTree !== f.commitTree) no.push(`${label} tested ${run.head_sha} with tree ${f.runTree || '(unknown)'}, but ${f.commit} has tree ${f.commitTree}`);
    for (const name of EXPECTED_JOBS) {
        const mine = jobs.filter((j) => j.name === name);
        const bad = mine.find((j) => j.conclusion !== 'success');
        if (!mine.length) no.push(`${label} has no job "${name}"`);
        else if (bad) no.push(`job "${name}" is ${bad.conclusion || bad.status || 'unfinished'}, not success`);
    }
    for (const odd of unknownSettings(f.ciText, f.steps)) no.push(`${WORKFLOW} at ${f.commit} has a setting this check does not know: ${odd}`);
    for (const c of coverage(f.ciText, f.steps)) {
        if (!c.where.length) { no.push(`${WORKFLOW} at ${f.commit} does not run the gate step "${c.step}"`); continue; }
        for (const w of c.where) {
            const mine = jobs.filter((j) => j.name === w.job);
            if (!mine.length) continue; // refused above as a missing job
            const ran = mine.flatMap((j) => j.steps || []).filter((s) => s.name === w.name);
            if (!ran.length || ran.some((s) => s.conclusion !== 'success')) {
                no.push(`the gate step "${c.step}" is ${ran.length ? ran.map((s) => s.conclusion || 'unfinished').join(', ') : 'not recorded'} in job "${w.job}", not success`);
            }
        }
    }
    return no;
}

function exec(cmd, args) {
    const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
    const err = r.error ? r.error.message : (r.stderr || '').trim().split('\n').pop();
    return { ok: !r.error && r.status === 0, out: r.stdout || '', why: err || `exit ${r.status}` };
}
const ghApi = (route) => exec('gh', ['api', route]);
const gitRead = (...args) => exec('git', args);

/**
 * { refusals } once everything was read, else { error }: a failed read, an answer
 * that is not JSON or one missing what the verdict needs is "could not tell",
 * never a pass and never a refusal. `api` and `git` are injected by the suite.
 */
function proveRun({ repo, id, commit, api = ghApi, git = gitRead }) {
    if (!RUN_ID_RE.test(String(id || ''))) return { error: `the run id must be a number, got "${id}"` };
    const read = (route) => {
        const r = api(route);
        if (!r.ok) throw new Error(`gh api ${route} failed: ${r.why}`);
        try { return JSON.parse(r.out); } catch { throw new Error(`gh api ${route} did not answer with JSON`); }
    };
    const show = (args) => {
        const r = git(...args);
        if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.why}`);
        return r.out;
    };
    try {
        const sha = show(['rev-parse', '--verify', `${commit}^{commit}`]).trim();
        const commitTree = show(['rev-parse', '--verify', `${sha}^{tree}`]).trim();
        const run = read(`repos/${repo}/actions/runs/${id}`);
        if (!run || String(run.id) !== String(id) || !/^[0-9a-f]{40}$/.test(run.head_sha || '')) throw new Error(`GitHub's answer for run ${id} has no matching id or head_sha`);
        const page = read(`repos/${repo}/actions/runs/${id}/jobs?per_page=100`);
        if (!page || !Array.isArray(page.jobs) || page.total_count !== page.jobs.length) throw new Error(`GitHub's job list for run ${id} is incomplete`);
        const head = read(`repos/${repo}/git/commits/${run.head_sha}`);
        if (!head || !head.tree || !/^[0-9a-f]{40}$/.test(head.tree.sha || '')) throw new Error(`GitHub's answer for commit ${run.head_sha} has no tree`);
        const steps = gateStepsOf(show(['show', `${sha}:package.json`]));
        if (!steps) throw new Error(`the gate chain in package.json at ${sha} cannot be read as steps`);
        const facts = { repo, run, jobs: page.jobs, runTree: head.tree.sha, commit: sha, commitTree, ciText: show(['show', `${sha}:${WORKFLOW}`]), steps };
        return { facts, refusals: judgeRun(facts) };
    } catch (e) { return { error: e.message }; }
}

/** The run in one line. The attempt shows a green that came from a rerun. */
function describeRun(repo, { run, jobs }) {
    return `run ${run.id} attempt ${run.run_attempt || '(unknown)'} of ${repo}: ${run.event}, ${run.conclusion || run.status}, ${jobs.length} job(s), head ${run.head_sha}`;
}

function main() {
    const argv = process.argv.slice(2);
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('usage: node tooling/ci-run-proof.js --run RUN_ID [--commit REF] [--repo OWNER/NAME]');
        console.log(`Reads one ${WORKFLOW} run from GitHub and says whether it proves the full gate on the commit's tree.`);
        console.log('Exit 0 it does, 1 it does not (every reason printed), 2 could not tell.');
        return 0;
    }
    const a = { commit: 'HEAD' };
    for (let i = 0; i < argv.length; i += 2) {
        if (!['--run', '--commit', '--repo'].includes(argv[i]) || argv[i + 1] === undefined) { console.error(`ci-run-proof: unknown or empty argument ${argv[i]}`); return 2; }
        a[argv[i].slice(2)] = argv[i + 1];
    }
    if (!a.run) { console.error('ci-run-proof: --run RUN_ID is required. Find it: gh run list --workflow ci.yml --commit <sha>'); return 2; }
    const url = require(path.join(ROOT, 'package.json')).repository.url;
    const repo = a.repo || url.replace(/^.*github\.com[/:]/, '').replace(/\.git$/, '');
    const r = proveRun({ repo, id: a.run, commit: a.commit });
    if (r.error) { console.error(`ci-run-proof: could not tell: ${r.error}`); return 2; }
    const f = r.facts;
    console.log(`ci-run-proof: ${describeRun(repo, f)}`);
    console.log(`ci-run-proof: commit ${f.commit}, tree ${f.commitTree}, ${f.steps.length} gate step(s)`);
    for (const why of r.refusals) console.error(`ci-run-proof: refused: ${why}`);
    if (!r.refusals.length) console.log('ci-run-proof: the run proves the full gate on this tree');
    return r.refusals.length ? 1 : 0;
}

module.exports = { proveRun, judgeRun, coverage, uncoveredSteps, unknownSettings, describeRun, gateStepsOf, EXPECTED_JOBS, WORKFLOW };

if (require.main === module) process.exitCode = main();
