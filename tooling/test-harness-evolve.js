#!/usr/bin/env node
'use strict';
/**
 * Unit tests for tooling/harness-evolve/surface.js and executors.js.
 * Zero network calls, zero GPU usage — runs in milliseconds in npm test / CI.
 */

const surface = require('./harness-evolve/surface.js');
const executors = require('./harness-evolve/executors.js');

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
  const base = {
    id: 'baseline',
    components: { systemPrompt: 'Keep edits surgical and verify changes before claiming done.' },
  };
  const validBase = surface.validateHarness(base);
  check('baseline passes surface validation', validBase.ok === true, JSON.stringify(validBase.errors));

  const overBudget = surface.validateHarness({ id: 'huge', components: { systemPrompt: 'x'.repeat(9000) } });
  check('surface rejects always-on prompt over 8,192-byte cap',
    !overBudget.ok && overBudget.errors.some((e) => /8192-byte budget/.test(e)));

  const deadSkill = surface.validateHarness({
    id: 'dead',
    components: {
      systemPrompt: 'Standing instruction.',
      skills: { 'orphan-skill': '---\nname: orphan-skill\ndescription: "test"\n---\nBody.' },
    },
  });
  check('surface rejects untriggered dead skill',
    !deadSkill.ok && deadSkill.errors.some((e) => /orphan-skill.*untriggered/.test(e)));

  const leakHarness = surface.validateHarness({
    id: 'leaky',
    components: { systemPrompt: 'Check deterministic_eval_summary before finishing.' },
  });
  check('surface rejects grader-verdict leakage markers',
    !leakHarness.ok && leakHarness.errors.some((e) => /leakage marker/.test(e)));

  const syntheticHomePath = ['C:', 'Users', 'sampleacct', 'secret.txt'].join('\\');
  const homeLeak = surface.validateHarness({
    id: 'home-leak',
    components: { systemPrompt: `Read ${syntheticHomePath} first.` },
  });
  check('surface rejects personal home directory paths',
    !homeLeak.ok && homeLeak.errors.some((e) => /personal home path/.test(e)));

  let graderWordThrew = false;
  try { surface.assertAnswerFreeText('t', 'Explain what the grader expects.'); } catch { graderWordThrew = true; }
  check('assertAnswerFreeText rejects grader vocabulary', graderWordThrew);

  const cand = { id: 'c1', components: { systemPrompt: base.components.systemPrompt, guardrails: 'Write scripts via file-write tool.' } };
  const div = surface.diversity({ base, cand });
  check('diversity reports distinct count and Jaccard < 1.0', div.distinctCount === 2 && div.meanLineJaccard < 1.0);

  let nonLoopbackThrew = false;
  try { executors.createLocalExecutor({ endpoint: 'https://api.example.com/v1/chat/completions' }); } catch { nonLoopbackThrew = true; }
  check('local executor refuses non-loopback endpoint', nonLoopbackThrew);

  const pcBusy = executors.checkPcFree('pc-free.ps1', () => ({ status: 2, stdout: 'HOLD', stderr: '' }));
  const pcFree = executors.checkPcFree('pc-free.ps1', () => ({ status: 0, stdout: 'FREE', stderr: '' }));
  check('pc-free guard blocks non-zero and passes exit 0', !pcBusy.ok && pcFree.ok);

  let cloudOptInThrew = false;
  try { executors.createCloudExecutor({ endpoint: 'https://api.example.com/v1/chat', apiKey: 'placeholder-val' }); } catch { cloudOptInThrew = true; }
  check('cloud executor throws without explicit --allow-cloud opt-in', cloudOptInThrew);

  const cloudExec = executors.createCloudExecutor({
    allowCloud: true,
    endpoint: 'https://api.example.com/v1/chat',
    apiKey: 'placeholder-val',
    maxTotalTokens: 10,
    fetchImpl: async () => { throw new Error('fetch must not fire over budget'); },
  });
  const overCap = await cloudExec.execute({ systemPrompt: 'a'.repeat(100), userPrompt: 'b'.repeat(100) });
  check('cloud executor halts before network call when token budget exceeded', overCap.budgetExceeded === true);

  console.log(`\npopulation: ${pass + fail} assertions run, ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

run().catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; });
