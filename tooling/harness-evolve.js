#!/usr/bin/env node
'use strict';
/**
 * harness-evolve.js — Offline Propose -> Probe -> Compose harness evaluator for claude-auto-dev.
 *
 * Evaluates candidate harness edits (e.g., mined rule proposals or skill drafts) against a
 * baseline harness on anonymized failure-class + negative-control task packs.
 * Never auto-mutates live production skills; emits auditable JSON + Markdown recommendations.
 *
 * Usage:
 *   node tooling/harness-evolve.js evaluate [options]
 *   node tooling/harness-evolve.js --selftest
 *   node tooling/harness-evolve.js --help
 *
 * Exit codes:
 *   0  Evaluation completed (verdicts in report)
 *   1  Usage/validation error or selftest failure
 *   2  INDETERMINATE (pc-free guard refused GPU, transport error, or incomplete population)
 */

const fs = require('fs');
const path = require('path');

const surface = require('./harness-evolve/surface.js');
const executors = require('./harness-evolve/executors.js');
const engine = require('./harness-evolve/engine.js');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_TASKS = path.join(ROOT, 'tooling', 'fixtures', 'harness-evolve', 'tasks.json');
const DEFAULT_CANDIDATES = path.join(ROOT, 'tooling', 'fixtures', 'harness-evolve', 'candidates.json');

const USAGE = `usage: node tooling/harness-evolve.js <command> [options]

commands:
  evaluate                 Run Baseline vs Candidates (+ optional Compose) evaluation
  --selftest               Run built-in deterministic verification checks
  --help, -h               Print this help and exit 0

options:
  --tasks <file>           Task pack JSON (default: tooling/fixtures/harness-evolve/tasks.json)
  --candidates <file>      Baseline + candidates JSON (default: tooling/fixtures/harness-evolve/candidates.json)
  --executor <kind>        mock (default) | local | cloud
  --local-url <url>        Local OpenAI-compatible endpoint (default: http://127.0.0.1:8084/v1/chat/completions)
  --local-model <id>       Local model ID (default: qwen4-35b-a3b)
  --pc-free-cmd <cmd>      Path/command for pc-free guard before local GPU calls (or HARNESS_EVOLVE_PC_FREE_CMD)
  --allow-cloud            Required explicit opt-in for --executor cloud
  --cloud-url <url>        Cloud OpenAI-compatible endpoint (or HARNESS_EVOLVE_CLOUD_URL)
  --cloud-model <id>       Cloud model ID (default: gemini-4-hydrogen)
  --max-tokens <N>         Hard token budget cap for cloud executor (default: 50000)
  --max-cost-usd <X>       Hard USD budget cap for cloud executor (default: 0.25)
  --compose                Synthesize and re-probe a composed harness from the top 2 eligible candidates
  --contrastive-select     Run blind anonymized contrastive selection over outputs
  --out-dir <dir>          Write report.json and report.md into <dir> (never mutates plugins/)
  --json                   Print machine-readable JSON report to stdout
`;

function parseArgs(argv) {
  const out = { _: [] };
  const boolFlags = new Set(['help', 'h', 'selftest', 'json', 'compose', 'contrastive-select', 'allow-cloud']);
  const valuedFlags = new Set([
    'tasks', 'candidates', 'executor', 'local-url', 'local-model', 'pc-free-cmd',
    'cloud-url', 'cloud-model', 'max-tokens', 'max-cost-usd', 'out-dir',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h') { out.help = true; continue; }
    if (!tok.startsWith('--')) { out._.push(tok); continue; }
    const key = tok.slice(2);
    if (boolFlags.has(key)) { out[key] = true; continue; }
    if (!valuedFlags.has(key)) throw new Error(`unknown flag --${key}`);
    const val = argv[++i];
    if (val === undefined || val.startsWith('--')) throw new Error(`flag --${key} requires a value`);
    out[key] = val;
  }
  return out;
}

function parsePositiveNumber(raw, flagName) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`flag ${flagName} must be a finite positive number, got "${raw}"`);
  }
  return n;
}

function buildExecutor(args) {
  const kind = args.executor || 'mock';
  if (kind === 'mock') return executors.createMockExecutor();
  if (kind === 'local') {
    return executors.createLocalExecutor({
      endpoint: args['local-url'],
      model: args['local-model'],
      pcFreeCmd: args['pc-free-cmd'],
    });
  }
  if (kind === 'cloud') {
    const maxTotalTokens = args['max-tokens'] !== undefined ? parsePositiveNumber(args['max-tokens'], '--max-tokens') : 50000;
    const maxCostUsd = args['max-cost-usd'] !== undefined ? parsePositiveNumber(args['max-cost-usd'], '--max-cost-usd') : 0.25;
    return executors.createCloudExecutor({
      allowCloud: !!args['allow-cloud'],
      endpoint: args['cloud-url'],
      model: args['cloud-model'],
      maxTotalTokens,
      maxCostUsd,
    });
  }
  throw new Error(`unknown --executor "${kind}"; expected mock | local | cloud`);
}

function assertSafeOutDir(outDir) {
  const abs = path.resolve(outDir);
  const pluginsDir = path.join(ROOT, 'plugins');
  const norm = (p) => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
  const nAbs = norm(abs);
  const nPlugins = norm(pluginsDir);
  if (nAbs === nPlugins || nAbs.startsWith(nPlugins + path.sep)) {
    throw new Error('refusing to write harness-evolve outputs into plugins/; live skills require PR review');
  }
  return abs;
}

function writeReportArtifacts(outDir, report, markdown) {
  const abs = assertSafeOutDir(outDir);
  fs.mkdirSync(abs, { recursive: true });
  const jsonPath = path.join(abs, 'report.json');
  const mdPath = path.join(abs, 'report.md');
  const scrubbedJson = engine.scrubHomePaths(JSON.stringify(report, null, 2) + '\n');
  const scrubbedMd = engine.scrubHomePaths(markdown);
  fs.writeFileSync(jsonPath, scrubbedJson, 'utf8');
  fs.writeFileSync(mdPath, scrubbedMd, 'utf8');
  return { jsonPath, mdPath };
}

async function runSelftest() {
  let pass = 0;
  let fail = 0;
  const check = (name, cond, detail) => {
    if (cond) { pass++; console.log(`PASS  ${name}`); }
    else { fail++; console.log(`FAIL  ${name}${detail ? ` (${detail})` : ''}`); }
  };

  const taskPack = JSON.parse(fs.readFileSync(DEFAULT_TASKS, 'utf8'));
  const candSpec = JSON.parse(fs.readFileSync(DEFAULT_CANDIDATES, 'utf8'));

  const report = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: candSpec.candidates,
    taskPack,
    executor: executors.createMockExecutor(),
    compose: true,
  });

  const byId = Object.fromEntries(report.comparisons.map((c) => [c.candidateId, c]));
  check('selftest evaluated all 10 fixture tasks (7 positive, 3 controls)',
    report.population.total === 10 && report.population.positives === 7 && report.population.controls === 3,
    JSON.stringify(report.population));
  check('targeted INV candidate earned adopt with 0 control regressions',
    byId['cand-inv-guards'] && byId['cand-inv-guards'].verdict === 'adopt' && byId['cand-inv-guards'].comparison.controlRegressions.length === 0,
    JSON.stringify(byId['cand-inv-guards'] && { v: byId['cand-inv-guards'].verdict, r: byId['cand-inv-guards'].reasons }));
  check('targeted DOM candidate earned adopt with 0 control regressions',
    byId['cand-dom-guards'] && byId['cand-dom-guards'].verdict === 'adopt' && byId['cand-dom-guards'].comparison.controlRegressions.length === 0,
    JSON.stringify(byId['cand-dom-guards'] && { v: byId['cand-dom-guards'].verdict, r: byId['cand-dom-guards'].reasons }));
  check('bloated over-refusal mutant was rejected for control regressions',
    byId['cand-bloated-refusal'] && byId['cand-bloated-refusal'].verdict === 'reject' && byId['cand-bloated-refusal'].comparison.controlRegressions.length === 3,
    JSON.stringify(byId['cand-bloated-refusal'] && { v: byId['cand-bloated-refusal'].verdict, ctrlReg: byId['cand-bloated-refusal'].comparison.controlRegressions }));
  check('composed top-2 harness lifted positive pass rate to 100% (7/7)',
    byId['composed-top2'] && byId['composed-top2'].metrics.positivePassed === 7 && byId['composed-top2'].verdict === 'adopt',
    JSON.stringify(byId['composed-top2'] && { pos: byId['composed-top2'].metrics.positivePassed, v: byId['composed-top2'].verdict }));

  // Known-positive canary: pc-free refusal returns indeterminate (exit 2)
  const refusedExec = executors.createLocalExecutor({
    pcFreeCmd: 'fake-pc-free',
    pcFreeRunner: () => ({ status: 2, stdout: 'BUSY: game running', stderr: '' }),
  });
  const refusedReport = await engine.evaluateCandidates({
    baseline: candSpec.baseline,
    candidates: [candSpec.candidates[0]],
    taskPack,
    executor: refusedExec,
  });
  check('pc-free refusal returns indeterminate (exit 2) without calling GPU',
    refusedReport.status === 'indeterminate' && refusedReport.exitCode === 2,
    JSON.stringify({ status: refusedReport.status, exitCode: refusedReport.exitCode }));

  console.log(`population: ${pass + fail} assertions run, ${pass} passed, ${fail} failed`);
  return fail ? 1 : 0;
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`harness-evolve: ${e.message}\n`);
    return 1;
  }

  if (args.help || args.h || (args._.length === 0 && !args.selftest)) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.selftest) {
    return runSelftest();
  }

  const cmd = args._[0];
  if (cmd !== 'evaluate') {
    process.stderr.write(`harness-evolve: unknown command "${cmd}"\n${USAGE}`);
    return 1;
  }

  try {
    if (args['out-dir']) assertSafeOutDir(args['out-dir']);
    const tasksPath = path.resolve(args.tasks || DEFAULT_TASKS);
    const candPath = path.resolve(args.candidates || DEFAULT_CANDIDATES);
    const taskPack = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
    const candSpec = JSON.parse(fs.readFileSync(candPath, 'utf8'));
    const executor = buildExecutor(args);

    const report = await engine.evaluateCandidates({
      baseline: candSpec.baseline,
      candidates: candSpec.candidates,
      taskPack,
      executor,
      compose: !!args.compose,
      contrastiveSelect: !!args['contrastive-select'],
    });
    const markdown = engine.renderMarkdownReport(report);

    if (args['out-dir']) {
      writeReportArtifacts(args['out-dir'], report, markdown);
    }
    if (args.json) {
      process.stdout.write(engine.scrubHomePaths(JSON.stringify(report, null, 2) + '\n'));
    } else {
      process.stdout.write(engine.scrubHomePaths(markdown));
    }
    return report.exitCode;
  } catch (e) {
    process.stderr.write(`harness-evolve: ${e.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (e) => { process.stderr.write(`harness-evolve: ${e && e.stack || e}\n`); process.exitCode = 1; }
  );
}

module.exports = {
  parseArgs,
  parsePositiveNumber,
  assertSafeOutDir,
  buildExecutor,
  writeReportArtifacts,
  runSelftest,
  main,
  surface,
  executors,
  engine,
};
