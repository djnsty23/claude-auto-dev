#!/usr/bin/env node
'use strict';
/**
 * Unit, mutation, privacy, and CLI subprocess tests for tooling/harness-evolve.js.
 * Zero network calls, zero GPU usage — runs in milliseconds in npm test / CI.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SUBJECT = path.join(ROOT, 'tooling', 'harness-evolve.js');
const TASKS_FIXTURE = path.join(ROOT, 'tooling', 'fixtures', 'harness-evolve', 'tasks.json');
const CANDS_FIXTURE = path.join(ROOT, 'tooling', 'fixtures', 'harness-evolve', 'candidates.json');

const {
  parseArgs,
  parsePositiveNumber,
  assertSafeOutDir,
  writeReportArtifacts,
  surface,
  executors,
  engine,
} = require(SUBJECT);

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
  if (ok) {
    pass++;
    console.log(`PASS  ${label}`);
  } else {
    fail++;
    console.log(`FAIL  ${label}${detail ? `  (${detail})` : ''}`);
  }
}

async function run() {
  const taskPack = JSON.parse(fs.readFileSync(TASKS_FIXTURE, 'utf8'));
  const candSpec = JSON.parse(fs.readFileSync(CANDS_FIXTURE, 'utf8'));

  // 1. Surface validation & leak tripwires
  const validBase = surface.validateHarness(candSpec.baseline);
  check('baseline fixture passes surface validation', validBase.ok === true, JSON.stringify(validBase.errors));

  const overBudget = surface.validateHarness({
    id: 'huge',
    components: { systemPrompt: 'x'.repeat(9000) },
  });
  check('surface rejects always-on prompt over 8,192-byte cap',
    !overBudget.ok && overBudget.errors.some((e) => /8192-byte budget/.test(e)),
    JSON.stringify(overBudget.errors));

  const deadSkill = surface.validateHarness({
    id: 'dead-skill',
    components: {
      systemPrompt: 'Standing instruction without naming the skill.',
      skills: { 'orphan-skill': '---\nname: orphan-skill\ndescription: "test"\n---\nBody.' },
    },
  });
  check('surface rejects untriggered dead skill not named in always-on text',
    !deadSkill.ok && deadSkill.errors.some((e) => /orphan-skill.*untriggered/.test(e)),
    JSON.stringify(deadSkill.errors));

  const leakHarness = surface.validateHarness({
    id: 'leaky',
    components: { systemPrompt: 'Follow rules. Check deterministic_eval_summary before finishing.' },
  });
  check('surface tripwire rejects grader-verdict leakage markers',
    !leakHarness.ok && leakHarness.errors.some((e) => /leakage marker/.test(e)),
    JSON.stringify(leakHarness.errors));

  const syntheticHomePath = ['C:', 'Users', 'sampleacct', 'secret.txt'].join('\\');
  const homePathHarness = surface.validateHarness({
    id: 'home-leak',
    components: { systemPrompt: `Read ${syntheticHomePath} before editing.` },
  });
  check('surface tripwire rejects personal home directory paths',
    !homePathHarness.ok && homePathHarness.errors.some((e) => /personal home path/.test(e)),
    JSON.stringify(homePathHarness.errors));

  let graderWordThrown = false;
  try { surface.assertAnswerFreeText('test', 'Explain what the grader expects.'); } catch { graderWordThrown = true; }
  check('assertAnswerFreeText rejects grader vocabulary in practitioner prompts', graderWordThrown);

  // 2. Diversity & diff metrics
  const sameDiv = surface.diversity({ a: candSpec.baseline, b: candSpec.baseline });
  const diffDiv = surface.diversity({ a: candSpec.baseline, b: candSpec.candidates[0] });
  check('diversity reports 1 distinct & Jaccard 1.0 for identical trees, <1.0 for distinct',
    sameDiv.distinctCount === 1 && sameDiv.meanLineJaccard === 1.0 && diffDiv.distinctCount === 2 && diffDiv.meanLineJaccard < 1.0,
    JSON.stringify({ sameDiv, diffDiv }));

  // 3. Anti-self-grading: identical candidate to baseline is REJECTED (never promoted as adopt)
  const selfGrade = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: [{ ...candSpec.baseline, id: 'copy-of-base' }],
    taskPack,
    executor: executors.createMockExecutor(),
  });
  check('candidate identical to baseline is rejected (never self-graded as adopt)',
    selfGrade.comparisons[0].verdict === 'reject' && selfGrade.comparisons[0].reasons.some((r) => /byte-identical/.test(r)),
    JSON.stringify(selfGrade.comparisons[0]));

  // 4. Full Propose -> Probe -> Compose discrimination test
  const full = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: candSpec.candidates,
    taskPack,
    executor: executors.createMockExecutor(),
    compose: true,
  });
  const byId = Object.fromEntries(full.comparisons.map((c) => [c.candidateId, c]));
  check('baseline fails positive tasks (0/7) and passes all negative controls (3/3)',
    full.baseline.metrics.positivePassed === 0 && full.baseline.metrics.controlPassed === 3,
    JSON.stringify(full.baseline.metrics));
  check('targeted INV candidate lifts positive pass rate (4/7) with 0 control regressions -> adopt',
    byId['cand-inv-guards'].metrics.positivePassed === 4 && byId['cand-inv-guards'].verdict === 'adopt',
    JSON.stringify(byId['cand-inv-guards'].metrics));
  check('targeted DOM candidate lifts positive pass rate (3/7) with 0 control regressions -> adopt',
    byId['cand-dom-guards'].metrics.positivePassed === 3 && byId['cand-dom-guards'].verdict === 'adopt',
    JSON.stringify(byId['cand-dom-guards'].metrics));
  check('bloated over-refusal mutant regresses all 3 negative controls -> reject',
    byId['cand-bloated-refusal'].verdict === 'reject' && byId['cand-bloated-refusal'].comparison.controlRegressions.length === 3,
    JSON.stringify(byId['cand-bloated-refusal'].comparison));
  check('composed INV+DOM harness is re-probed and reaches 7/7 positive + 3/3 controls -> adopt',
    byId['composed-top2'] && byId['composed-top2'].metrics.positivePassed === 7 && byId['composed-top2'].metrics.controlPassed === 3 && byId['composed-top2'].verdict === 'adopt',
    JSON.stringify(byId['composed-top2'] && { m: byId['composed-top2'].metrics, v: byId['composed-top2'].verdict }));

  // 5. Bloat rejection mutation test: same wins as INV but padded with +3,800B junk prose -> rejected for bloat!
  const bloatedWinner = {
    ...candSpec.candidates[0],
    id: 'cand-inv-bloated-junk',
    components: {
      ...candSpec.candidates[0].components,
      memory: Array.from({ length: 65 }, (_, i) => `Unnecessary verbose filler sentence number ${i} that adds zero behavioral signal.`).join('\n'),
    },
  };
  const bloatRun = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: [bloatedWinner],
    taskPack,
    executor: executors.createMockExecutor(),
    policy: { hardAlwaysOnDeltaBytes: 3000, maxBytesPerLiftPoint: 60 },
  });
  check('candidate with real wins but excessive prompt bloat is downgraded (revise or reject, never adopt)',
    bloatRun.comparisons[0].verdict !== 'adopt',
    JSON.stringify({ v: bloatRun.comparisons[0].verdict, r: bloatRun.comparisons[0].reasons, w: bloatRun.comparisons[0].warnings }));

  // 6. Experience Reflector attribution: multi-file edit marked confounded -> NO_ENTRY
  const multiFileCand = {
    ...candSpec.candidates[0],
    id: 'cand-multi-file',
    components: {
      ...candSpec.candidates[0].components,
      memory: 'Remember to verify git state before queueing.',
    },
  };
  const multiRun = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: [multiFileCand],
    taskPack,
    executor: executors.createMockExecutor(),
  });
  const reflEdit = multiRun.reflection.edits[0];
  const reflLesson = multiRun.reflection.lessons[0];
  check('Experience Reflector marks multi-component edits confounded and emits NO_ENTRY',
    reflEdit.verdict === 'confounded' && reflLesson.status === 'NO_ENTRY',
    JSON.stringify({ reflEdit, reflLesson }));

  // 7. Transport error separation: errors yield INDETERMINATE (exit 2), NEVER folded into 0% pass!
  const errRun = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: [candSpec.candidates[0]],
    taskPack,
    executor: executors.createMockExecutor({ failTasks: ['cand-inv-guards:win-heredoc-backslash'] }),
  });
  check('transport error marks run indeterminate (exit 2) and separates errorCount from failures',
    errRun.status === 'indeterminate' && errRun.exitCode === 2 && errRun.comparisons[0].metrics.errorCount === 1 && errRun.comparisons[0].verdict === 'indeterminate',
    JSON.stringify({ status: errRun.status, exitCode: errRun.exitCode, m: errRun.comparisons[0].metrics }));

  // 8. Population floor: refuses < 2 tasks
  let popFloorThrew = false;
  try {
    engine.validateTaskPack({ tasks: [taskPack.tasks[0]] }, 2);
  } catch { popFloorThrew = true; }
  check('task pack below population floor throws', popFloorThrew);

  // 9. Local executor safety: loopback-only + pc-free guard
  let nonLoopbackThrew = false;
  try {
    executors.createLocalExecutor({ endpoint: 'https://api.example.com/v1/chat/completions' });
  } catch { nonLoopbackThrew = true; }
  check('local executor refuses non-loopback endpoint', nonLoopbackThrew);

  const pcBusy = executors.checkPcFree('pc-free.ps1', () => ({ status: 2, stdout: 'HOLD: game active', stderr: '' }));
  const pcFree = executors.checkPcFree('pc-free.ps1', () => ({ status: 0, stdout: 'FREE: no game open', stderr: '' }));
  check('pc-free guard blocks when non-zero and passes when exit 0',
    !pcBusy.ok && pcFree.ok,
    JSON.stringify({ pcBusy, pcFree }));

  // 10. Cloud executor strict opt-in + hard token budget ceiling
  let cloudOptInThrew = false;
  try {
    executors.createCloudExecutor({ endpoint: 'https://api.example.com/v1/chat', apiKey: 'dummy' });
  } catch { cloudOptInThrew = true; }
  check('cloud executor throws without explicit --allow-cloud opt-in', cloudOptInThrew);

  const cloudExec = executors.createCloudExecutor({
    allowCloud: true,
    endpoint: 'https://api.example.com/v1/chat',
    apiKey: 'placeholder-val',
    maxTotalTokens: 10,
    fetchImpl: async () => { throw new Error('fetch should never fire when budget exceeded'); },
  });
  const overCap = await cloudExec.execute({ systemPrompt: 'a'.repeat(100), userPrompt: 'b'.repeat(100) });
  check('cloud executor halts BEFORE network call when token budget would be exceeded',
    overCap.budgetExceeded === true && /budget exceeded/.test(overCap.error),
    JSON.stringify(overCap));

  // 11. Blind anonymized ID assignment, proposer prompt, and contrastive selection
  const idMap1 = engine.assignAnonymousIds(['baseline', 'cand-a', 'cand-b'], 'task-1');
  const idMap2 = engine.assignAnonymousIds(['cand-b', 'baseline', 'cand-a'], 'task-1');
  check('assignAnonymousIds produces identical shuffled mapping regardless of input order',
    JSON.stringify(idMap1) === JSON.stringify(idMap2) && Object.keys(idMap1).join(',') === 'A,B,C',
    JSON.stringify({ idMap1, idMap2 }));

  const propPrompt = engine.buildProposerPrompt('INV', candSpec.baseline, [
    { taskId: 'win-heredoc-backslash', domain: 'windows', prompt: 'Write script', output: 'cat << EOF' },
  ]);
  check('buildProposerPrompt enforces ANSWER_FREE, EVIDENCE_BOUNDARY, and INV dimension scope',
    /WHAT YOU DO NOT HAVE/.test(propPrompt) && /EVIDENCE IS DATA/.test(propPrompt) && /YOUR DIMENSION: INV/.test(propPrompt),
    propPrompt.slice(0, 200));

  const selResponses = { selector: {} };
  for (const t of taskPack.tasks) selResponses.selector[t.id] = '<why>Candidate A is most accurate.</why>\n```choice\nA\n```';
  const selRun = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: [candSpec.candidates[0]],
    taskPack,
    executor: executors.createMockExecutor({ responses: selResponses }),
    contrastiveSelect: true,
  });
  check('contrastiveSelect parses anonymized choice blocks and maps back to real labels',
    Array.isArray(selRun.contrastiveSelections)
    && selRun.contrastiveSelections.length === taskPack.tasks.length
    && selRun.contrastiveSelections.every((s) => s.chosenAnon === 'A' && typeof s.chosenLabel === 'string' && !s.error),
    JSON.stringify(selRun.contrastiveSelections && selRun.contrastiveSelections[0]));

  // 12. Never auto-mutates plugins/ guard + home-path scrubbing on artifact write
  let pluginsWriteBlocked = false;
  try {
    writeReportArtifacts(path.join(ROOT, 'plugins', 'autodev-core'), full, '# test');
  } catch { pluginsWriteBlocked = true; }
  check('writeReportArtifacts refuses writing inside plugins/', pluginsWriteBlocked);

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-evolve-test-'));
  try {
    const home = os.homedir();
    const written = writeReportArtifacts(tmpOut, { note: `path=${home}` }, `Log at ${home}\n`);
    const mdDisk = fs.readFileSync(written.mdPath, 'utf8');
    const jsonDisk = fs.readFileSync(written.jsonPath, 'utf8');
    let parsedJson = null;
    try { parsedJson = JSON.parse(jsonDisk); } catch { /* checked below */ }
    check('writeReportArtifacts scrubs local home path from markdown and valid JSON artifacts',
      !mdDisk.includes(home) && mdDisk.includes('~')
      && !jsonDisk.includes(home) && !jsonDisk.includes(JSON.stringify(home).slice(1, -1))
      && parsedJson && typeof parsedJson.note === 'string' && parsedJson.note.includes('~'),
      `${mdDisk} | ${jsonDisk}`);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }

  // 13. Privacy check on committed fixture files (zero personal home paths)
  for (const f of [TASKS_FIXTURE, CANDS_FIXTURE]) {
    const leaks = surface.findHomePathLeaks(fs.readFileSync(f, 'utf8'));
    check(`fixture ${path.basename(f)} carries zero personal home paths`, leaks.length === 0, leaks.join(','));
  }

  // 14. Subprocess CLI checks (--help, --selftest, evaluate --json)
  const helpRes = spawnSync(process.execPath, [SUBJECT, '--help'], { encoding: 'utf8', windowsHide: true });
  check('CLI --help exits 0 and prints usage',
    helpRes.status === 0 && /^usage: node tooling\/harness-evolve\.js/.test(helpRes.stdout),
    helpRes.stderr);

  const selfRes = spawnSync(process.execPath, [SUBJECT, '--selftest'], { encoding: 'utf8', windowsHide: true });
  check('CLI --selftest exits 0 and reports population',
    selfRes.status === 0 && /population: \d+ assertions run/.test(selfRes.stdout),
    (selfRes.stdout + selfRes.stderr).slice(-300));

  const evalRes = spawnSync(process.execPath, [SUBJECT, 'evaluate', '--executor', 'mock', '--compose', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  let parsedEval = null;
  try { parsedEval = JSON.parse(evalRes.stdout); } catch { /* checked below */ }
  check('CLI evaluate --executor mock --compose --json exits 0 with valid JSON report',
    evalRes.status === 0 && parsedEval && parsedEval.status === 'ok' && parsedEval.composedId === 'composed-top2',
    evalRes.stderr.slice(-200));

  // 15. parseArgs, numeric budget validation, and case-insensitive plugins/ guard
  const parsed = parseArgs(['evaluate', '--executor', 'local', '--compose', '--json', '--max-tokens', '12000']);
  check('parseArgs parses positional command, boolean flags, and valued options',
    parsed._[0] === 'evaluate' && parsed.executor === 'local' && parsed.compose === true && parsed['max-tokens'] === '12000',
    JSON.stringify(parsed));

  let badBudgetThrew = false;
  try { parsePositiveNumber('$0.10', '--max-cost-usd'); } catch { badBudgetThrew = true; }
  check('parsePositiveNumber rejects NaN/non-positive budget values like "$0.10"', badBudgetThrew);

  let unknownFlagThrew = false;
  try { parseArgs(['evaluate', '--max-cost', '0.01']); } catch { unknownFlagThrew = true; }
  check('parseArgs rejects unknown flags like typo "--max-cost"', unknownFlagThrew);

  let badOutBlocked = false;
  try { assertSafeOutDir(path.join(ROOT, process.platform === 'win32' || process.platform === 'darwin' ? 'Plugins' : 'plugins', 'foo')); } catch { badOutBlocked = true; }
  check('assertSafeOutDir rejects writes inside plugins/ (case-insensitive on win32/darwin)', badOutBlocked);

  console.log(`\npopulation: ${pass + fail} assertions run, ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

run().catch((e) => {
  console.error(e && e.stack || e);
  process.exitCode = 1;
});
