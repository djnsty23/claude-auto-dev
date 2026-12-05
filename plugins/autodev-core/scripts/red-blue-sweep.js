#!/usr/bin/env node
'use strict';
/**
 * red-blue-sweep.js - a scheduled red team and blue team over the targets the
 * operator owns, and only those.
 *
 * WHAT IT DOES.
 *   red <target>    finds candidate defects: the security gate's static rules,
 *                   high and critical dependency advisories, a model's read of
 *                   the target's attack surface, and read-only live probes.
 *                   Every finding carries a reproduction that code can run.
 *   blue <finding>  a fresh pass that receives only the finding and its
 *                   reproduction, never red's reasoning. It runs the
 *                   reproduction itself, rejects what does not reproduce, asks
 *                   its own model to confirm or reject what does, and with
 *                   --fix applies a fix with a regression test in a new
 *                   worktree of the owning repo, then re-runs the reproduction.
 *   score           opened, confirmed, rejected, fixed, open, false positive
 *                   rate and median time to fix, per target and per model.
 *   scan            the front door: red then blue over every target, one table.
 *   add <name>      the other front door: adds a target after proof of ownership.
 *   targets         lists the allowlist.
 *
 * THE SAFETY RULES LIVE IN CODE, NOT IN A PROMPT.
 *   - A target that is not on the allowlist is refused with exit 3.
 *   - In red and blue the model runs no command and sends no request. It
 *     proposes probes as data, and probe() sends them only to the target's own
 *     hosts, only GET or HEAD, with no credentials, rate limited, never to a
 *     cron path. The agy provider is an agent: it runs in an empty folder under
 *     --sandbox with a stripped environment, and an answer that took a tool
 *     step is discarded, but only after the step ran.
 *   - --fix WRITES MODEL-WRITTEN CODE AND NEVER RUNS IT. The model's diff may
 *     touch only the cited file and test files: no manifest, lockfile, tool
 *     config, dot folder, binary, mode change, rename or delete, checked before
 *     and after it is applied. The new test is not run here: any run of it,
 *     even with a stripped environment, can read and write as the operator and
 *     reach the network. The fix is committed on a local branch with the
 *     repo's hooks off, and the owner's own PR gate is what runs the test.
 *   - Every payload bound for a model passes through send(): dry run first,
 *     then the outbound scan (a secret blocks the send, personal data is
 *     redacted), then the budget check. The budget is a finite number, and a
 *     provider without a price is refused unless it is marked free. `.env*`
 *     files are never collected, and no file is read through a link or from
 *     outside the target's real root.
 *   - npm runs as node with an npm-cli.js outside the target, never by name
 *     through a shell, so the target cannot plant the npm that runs.
 *   - A host is proven by DNS or a well-known file, never by attestation.
 *   - Findings live in the operator's private reports folder, never in a repo.
 *     A fix commit names the change and nothing about the finding.
 *   - Nothing here pushes, opens a PR, deploys or writes to a database.
 *
 * WHERE STATE LIVES. $RED_BLUE_HOME, default <claude dir>/autodev/reports/red-blue:
 *   targets.json   the allowlist: { owners: [...], targets: [...] }
 *   config.json    provider, prices, budget: see DEFAULT_CONFIG
 *   findings/      one JSON file per finding
 *   ledger.jsonl   one event per line, the scoreboard's only source
 *
 * PROVIDERS are configuration. `claude-cli` runs `claude -p` with no tools.
 * `anthropic` and `openai` call a compatible HTTP endpoint (GLM 5.4 is one)
 * with the key read from the env variable the config names. `command` runs any
 * program that reads {system, prompt, maxTokens} on stdin and prints
 * {text, usage: {input, output}, costUsd?}.
 *
 * EXIT. 0 done, 2 usage or indeterminate, 3 refused (allowlist, ownership,
 * outbound scan, probe guard, budget or price missing, a scan that refused a
 * target), 4 the budget cap stopped the run.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const { spawnSync } = require('child_process');

const C = require(path.join(__dirname, 'security-checks.js'));
const guard = require(path.join(__dirname, 'paid-key-guard.js'));
const paths = require(path.join(__dirname, 'claude-paths.js'));

const HELP = `red-blue-sweep.js - scheduled red team / blue team over an allowlist of owned targets

Usage:
  node red-blue-sweep.js scan [--fix] [--dry-run] [--budget-usd N] [--json]
  node red-blue-sweep.js add <name> (--repo <path> | --url <https://host>) [--api /p,/q]
                               [--include dirA,dirB] [--gate "npm test"] [--proof dns|well-known|attested]
                               (attested covers a repo with no remote, never a host;
                                --gate is named in a fix's report, never run here)
  node red-blue-sweep.js targets
  node red-blue-sweep.js red <target> [--dry-run] [--budget-usd N] [--no-model] [--no-deps] [--no-intel]
  node red-blue-sweep.js intel [--dry-run] [--json]   Hacker News exploit leads naming our stack
  node red-blue-sweep.js blue <finding-id> [--fix] [--dry-run] [--budget-usd N]
  node red-blue-sweep.js score [--json]

State: $RED_BLUE_HOME (default <claude dir>/autodev/reports/red-blue). Private, never a repo.
Provider: config.json "provider" names an entry in "providers" (claude-cli, anthropic, openai, command).
Exit: 0 done, 2 usage, 3 refused, 4 budget cap reached.`;

const EXIT = { ok: 0, usage: 2, refused: 3, budget: 4 };

class Refused extends Error { constructor(msg) { super(msg); this.code = EXIT.refused; } }
class BudgetStop extends Error { constructor(msg) { super(msg); this.code = EXIT.budget; } }

// ------------------------------------------------------------------ config

const DEFAULT_CONFIG = {
  provider: 'claude',
  budgetUsd: 1.0,
  maxPayloadBytes: 120000,
  maxOutputTokens: 4000,
  probeIntervalMs: 1000,
  probeTimeoutMs: 10000,
  providers: {
    claude: { kind: 'claude-cli', model: 'claude-sonnet-5-5', bin: 'claude', priceIn: 3, priceOut: 15 },
    agy: { kind: 'agy', model: null, bin: 'agy', free: true },
    glm: { kind: 'anthropic', baseUrl: 'https://api.z.ai/api/anthropic', model: 'glm-5.4', keyEnv: 'ZAI_API_KEY', priceIn: 1.4, priceOut: 4.4 },
    'glm-openai': { kind: 'openai', baseUrl: 'https://api.z.ai/api/paas/v4', model: 'glm-5.4', keyEnv: 'ZAI_API_KEY', priceIn: 1.4, priceOut: 4.4 },
  },
  // Public exploit feeds, read without a key. Only public package names and
  // versions leave the machine, and still through the outbound scan.
  intel: {
    osv: 'https://api.osv.dev',
    kev: 'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
    epss: 'https://api.first.org/data/v1/epss',
    hn: 'https://hn.algolia.com/api/v1/search_by_date',
    hnQueries: ['0day', 'exploit', 'CVE', 'RCE', 'supply chain', 'malicious package'],
    hnMinPoints: 20,
    stack: ['next.js', 'nextjs', 'react', 'node.js', 'nodejs', 'npm', 'supabase', 'vercel', 'stripe', 'postgres', 'claude code', 'mcp'],
    cacheHours: 24,
    timeoutMs: 20000,
  },
};

// Rules from the security gate that describe performance or hygiene, not a
// door an outsider can open. Red leaves them to the gate.
const NOT_SECURITY = new Set(['select-star', 'sql-fk-unindexed', 'sql-policy-initplan', 'cron-fetch-no-timeout', 'backup-unbounded-read', 'uncached-stripe-list', 'supabase-types-stale', 'esm-inline-require']);

// Paths a probe must never reach, and paths it may reach only as an
// unauthenticated deny check. Both are enforced in probe(), whatever asks.
const NEVER_PROBE = /(^|\/)(api\/)?crons?(\/|$)|cron/i;
const DENY_CHECK_ONLY = /stripe-webhook|support-escalate|admin-delete-user/i;

function home() {
  if (process.env.RED_BLUE_HOME) return process.env.RED_BLUE_HOME;
  const dir = paths.configDir ? paths.configDir() : null;
  return path.join(dir || path.join(os.homedir(), '.claude'), 'autodev', 'reports', 'red-blue');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function loadConfig() {
  const own = readJson(path.join(home(), 'config.json'), {});
  return { ...DEFAULT_CONFIG, ...own, providers: { ...DEFAULT_CONFIG.providers, ...(own.providers || {}) }, intel: { ...DEFAULT_CONFIG.intel, ...(own.intel || {}) } };
}

function loadTargets() {
  const t = readJson(path.join(home(), 'targets.json'), null);
  return t && Array.isArray(t.targets) ? t : { owners: [], targets: [] };
}

/** The allowlist check. Anything not listed, or listed without proof, is refused. */
function requireTarget(name) {
  const t = loadTargets().targets.find((x) => x.name === name);
  if (!t) throw new Refused(`refused: "${name}" is not on the allowlist (${path.join(home(), 'targets.json')}). Add it with: red-blue-sweep.js add ${name} --repo <path> | --url <url>`);
  if (t.kind === 'repo' && !(t.proof && t.proof.kind)) throw new Refused(`refused: "${name}" has no proof of ownership recorded`);
  if (t.url && !(t.hostProof && t.hostProof.kind)) throw new Refused(`refused: "${name}" has no proof of ownership for its host yet`);
  if (t.kind === 'repo') {
    const remote = gitRemote(t.path);
    if (remote && /bitbucket\.org/i.test(remote)) throw new Refused(`refused: "${name}" has a bitbucket remote, which marks client work`);
  }
  return t;
}

function appendLedger(event) {
  const file = path.join(home(), 'ledger.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

function readLedger() {
  try {
    return fs.readFileSync(path.join(home(), 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

// ------------------------------------------------------------ outbound scan

// Secrets block the send outright. Personal data is redacted in place, because
// fixture emails and seed UUIDs are common in code and are not the point.
const BLOCK_RULES = [
  ['jwt', /\beyJ[0-9A-Za-z_-]{8,}\.eyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{16,}/g],
  ['assigned-secret', /\b(?:api[_-]?key|secret|token|passw(?:or)?d|private[_-]?key)\b\s*[:=]\s*['"`][^'"`\s]{16,}['"`]/gi],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/g],
];
const REDACT_RULES = [
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ['ipv4', /\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g],
  ['phone', /(?<![\w.])\+\d{1,3}[\s-]?\(?\d{2,4}\)?(?:[\s-]?\d{2,4}){2,4}(?![\w.])/g],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi],
];
const PLACEHOLDER = /EXAMPLE|(?:x|X|0|\*){6}|123456|abcdef|your[_-]|<[^>]+>|process\.env/;

/** Returns { blocked: [{rule, count}], redacted: [{rule, count}], text }. Never returns a match. */
function scanOutbound(text) {
  const blocked = [];
  const real = C.checkSecrets('payload', text);
  if (real.length) blocked.push({ rule: 'live-format-credential', count: real.length });
  for (const [rule, re] of BLOCK_RULES) {
    const n = [...text.matchAll(re)].filter((m) => !PLACEHOLDER.test(m[0])).length;
    if (n) blocked.push({ rule, count: n });
  }
  const redacted = [];
  let out = text;
  for (const [rule, re] of REDACT_RULES) {
    let n = 0;
    out = out.replace(re, () => { n += 1; return `[redacted-${rule}]`; });
    if (n) redacted.push({ rule, count: n });
  }
  return { blocked, redacted, text: out };
}

// ------------------------------------------------------------ providers

function priceOf(p, inTok, outTok) {
  return ((inTok * (p.priceIn || 0)) + (outTok * (p.priceOut || 0))) / 1e6;
}

const finiteAtLeastZero = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const tokenCount = (n) => (finiteAtLeastZero(n) ? n : 0);

/** A provider is priced when both prices are numbers and one is above zero. Only agy, which bills no dollars, may be marked free. */
function isPriced(p) {
  if (p.free === true) return p.kind === 'agy';
  return finiteAtLeastZero(p.priceIn) && finiteAtLeastZero(p.priceOut) && (p.priceIn > 0 || p.priceOut > 0);
}

// The only names a child that runs target or model code inherits. No key,
// token or caller secret is on it; NoDefaultCurrentDirectoryInExePath keeps a
// Windows shell from running a program planted in its working folder.
const KEEP_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'SYSTEMDRIVE', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']);

function minimalEnv(src = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(src)) if (KEEP_ENV.has(k.toUpperCase())) env[k] = v;
  env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}

/**
 * A Windows shell drops the empty `--tools ''` and splits the system prompt,
 * so the CLI is always spawned without one: a bare name is resolved to its
 * .exe on PATH, or through the .exe an npm .cmd shim launches.
 */
function resolveBin(bin, platform = process.platform, pathVar = process.env.PATH || '') {
  if (platform !== 'win32' || path.extname(bin)) return bin;
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    const exe = path.join(dir, `${bin}.exe`);
    if (fs.existsSync(exe)) return exe;
    const m = /"%dp0%\\([^"]+\.exe)"/i.exec(readText(path.join(dir, `${bin}.cmd`)));
    if (m) return path.join(dir, ...m[1].split('\\'));
  }
  throw new Error(`no ${bin}.exe on PATH; set the provider's "bin" to the full path of the executable`);
}

/** A profile directory, honoured only until its end date, then the default login. */
function profileDir(p, now = new Date()) {
  if (!p.configDir) return null;
  if (p.configDirUntil && now.toISOString().slice(0, 10) > p.configDirUntil) return null;
  return p.configDir;
}

function callClaudeCli(p, req) {
  const env = guard.stripPaidKeys(process.env);
  const dir = profileDir(p);
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  else delete env.CLAUDE_CONFIG_DIR;
  const args = ['-p', '--output-format', 'json', '--model', p.model, '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--append-system-prompt', req.system];
  const bin = resolveBin(p.bin || 'claude');
  const r = spawnSync(bin, [...(p.binArgs || []), ...args], { input: req.prompt, encoding: 'utf8', env, windowsHide: true, timeout: p.timeoutMs || 600000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`claude-cli could not run: ${r.error.code || r.error.message}`);
  let j;
  try { j = JSON.parse(r.stdout); } catch { throw new Error(`claude-cli answered without JSON (exit ${r.status})`); }
  if (j.is_error) throw new Error(`claude-cli error: ${j.terminal_reason || j.subtype || 'unknown'}`);
  const u = j.usage || {};
  const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  return { text: String(j.result || ''), usage: { input, output: u.output_tokens || 0 }, costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null };
}

async function callHttp(p, req) {
  const key = process.env[p.keyEnv || ''];
  if (!key) throw new Error(`no key: set ${p.keyEnv} in the environment (doppler run --)`);
  const anthropic = p.kind === 'anthropic';
  const url = `${p.baseUrl.replace(/\/$/, '')}${anthropic ? '/v1/messages' : '/chat/completions'}`;
  const body = anthropic
    ? { model: p.model, max_tokens: req.maxTokens, system: req.system, messages: [{ role: 'user', content: req.prompt }] }
    : { model: p.model, max_tokens: req.maxTokens, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }] };
  const headers = anthropic
    ? { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(p.timeoutMs || 600000) });
  } catch (e) { throw new Error(`provider unreachable: ${e.name}`); }
  if (!res.ok) throw new Error(`provider answered HTTP ${res.status}`);
  const j = await res.json();
  if (anthropic) {
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    return { text, usage: { input: (j.usage && j.usage.input_tokens) || 0, output: (j.usage && j.usage.output_tokens) || 0 }, costUsd: null };
  }
  const text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  return { text, usage: { input: (j.usage && j.usage.prompt_tokens) || 0, output: (j.usage && j.usage.completion_tokens) || 0 }, costUsd: null };
}

/**
 * The Antigravity CLI. It is an agent with tools, so it runs in an empty
 * scratch folder under --sandbox, and an answer that took any step other than
 * a plain response is discarded: the model may read the payload, nothing else.
 */
const AGY_NO_TOOLS = 'Answer from the text in this message only. Do not call any tool: no file reads, searches, commands or browsing. Reply with the requested JSON and nothing else.';

// user_input is agy echoing the prompt back; every other step type is a tool.
const AGY_SAFE_STEPS = new Set(['agent_response', 'user_input']);

function callAgy(p, req) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'red-blue-agy-'));
  const line = JSON.stringify({ event: 'user', message: { content: `${AGY_NO_TOOLS}\n\n${req.system}\n\n${req.prompt}` } });
  const args = ['--sandbox', '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json', '-p', ''];
  if (p.model) args.unshift('--model', p.model);
  const r = spawnSync(p.bin || 'agy', [...(p.binArgs || []), ...args], { cwd, input: `${line}\n`, encoding: 'utf8', env: minimalEnv(), windowsHide: true, timeout: p.timeoutMs || 600000, maxBuffer: 64 * 1024 * 1024 });
  fs.rmSync(cwd, { recursive: true, force: true });
  if (r.error) throw new Error(`agy could not run: ${r.error.code || r.error.message}`);
  const events = String(r.stdout).split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const tools = events.filter((e) => e.event === 'step_update' && e.step_update && e.step_update.step_type && !AGY_SAFE_STEPS.has(e.step_update.step_type));
  if (tools.length) throw new Error(`agy took ${tools.length} tool step(s) (${[...new Set(tools.map((e) => e.step_update.step_type))].join(', ')}); answer discarded`);
  const done = events.find((e) => e.event === 'result');
  if (!done || !done.result || done.result.status !== 'SUCCESS') throw new Error(`agy did not finish: ${done && done.result ? done.result.error || done.result.status : 'no result'}`);
  const u = done.result.usage || {};
  return { text: String(done.result.response || ''), usage: { input: (u.input_tokens || 0) + (u.cache_read_tokens || 0), output: (u.output_tokens || 0) + (u.thinking_tokens || 0) }, costUsd: null };
}

function callCommand(p, req) {
  const r = spawnSync(p.command, p.args || [], { input: JSON.stringify(req), encoding: 'utf8', env: minimalEnv(), windowsHide: true, timeout: p.timeoutMs || 600000 });
  if (r.status !== 0) throw new Error(`provider command exited ${r.status}`);
  const j = JSON.parse(r.stdout);
  return { text: String(j.text || ''), usage: j.usage || { input: 0, output: 0 }, costUsd: typeof j.costUsd === 'number' ? j.costUsd : null };
}

/**
 * The one door out of this machine. Order matters: a dry run sends nothing and
 * still shows what the scan and the budget would say; a blocked scan never
 * reaches the budget or the provider; the budget is checked on an estimate
 * before the call and charged with the real figure after it.
 */
async function send(run, role, system, prompt) {
  const scan = scanOutbound(`${system}\n${prompt}`);
  const scannedPrompt = scanOutbound(prompt).text;
  const estIn = Math.ceil((system.length + scannedPrompt.length) / 4);
  const est = priceOf(run.provider, estIn, run.config.maxOutputTokens);
  run.sends.push({ role, bytes: scannedPrompt.length, blocked: scan.blocked, redacted: scan.redacted, estUsd: round(est), dryRun: run.dryRun });
  if (scan.blocked.length) {
    throw new Refused(`refused: the ${role} payload holds ${scan.blocked.map((b) => `${b.count} ${b.rule}`).join(', ')}; nothing was sent`);
  }
  if (run.dryRun) return null;
  if (run.spentUsd + est > run.budgetUsd) {
    throw new BudgetStop(`budget: this ${role} call needs about $${est.toFixed(4)} and $${run.spentUsd.toFixed(4)} of $${run.budgetUsd} is spent; stopping`);
  }
  const p = run.provider;
  const req = { role, system, prompt: scannedPrompt, maxTokens: run.config.maxOutputTokens };
  const out = p.kind === 'claude-cli' ? callClaudeCli(p, req)
    : p.kind === 'agy' ? callAgy(p, req)
    : p.kind === 'command' ? callCommand(p, req)
      : await callHttp(p, req);
  const usage = { input: tokenCount(out.usage && out.usage.input), output: tokenCount(out.usage && out.usage.output) };
  const reported = out.costUsd;
  const counted = priceOf(p, usage.input, usage.output);
  // A reported cost that is not a finite figure of 0 or more is not trusted: the run is charged the larger of the estimate and the token count.
  const cost = reported === null || reported === undefined ? counted : finiteAtLeastZero(reported) ? reported : Math.max(est, counted);
  run.spentUsd += cost;
  run.tokens.input += usage.input;
  run.tokens.output += usage.output;
  return out.text;
}

function newRun(opts) {
  const config = loadConfig();
  const name = opts.provider || config.provider;
  const provider = config.providers[name];
  if (!provider) throw new Refused(`refused: provider "${name}" is not in config.json`);
  const budgetUsd = opts.budgetUsd !== undefined ? opts.budgetUsd : config.budgetUsd;
  if (!finiteAtLeastZero(budgetUsd)) throw new Refused(`refused: the budget must be a finite number of dollars, 0 or more, not ${JSON.stringify(budgetUsd)}`);
  if (provider.free === true && provider.kind !== 'agy') throw new Refused(`refused: provider "${name}" is kind ${provider.kind}, which bills dollars, so it cannot be marked free`);
  if (!isPriced(provider)) throw new Refused(`refused: provider "${name}" has no price; set priceIn and priceOut in dollars per million tokens, or "free": true on an agy provider`);
  if (!Number.isInteger(config.maxOutputTokens) || config.maxOutputTokens <= 0) throw new Refused(`refused: maxOutputTokens must be a whole number above 0, not ${JSON.stringify(config.maxOutputTokens)}`);
  return {
    id: `${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${crypto.randomBytes(3).toString('hex')}`,
    config, provider: { name, ...provider }, model: `${name}:${provider.model || provider.command || 'default'}`,
    dryRun: !!opts.dryRun, budgetUsd,
    spentUsd: 0, tokens: { input: 0, output: 0 }, sends: [], lastProbeAt: 0,
  };
}

const round = (n) => Math.round(n * 1e4) / 1e4;

/** Pulls the first JSON value out of a model answer, fenced or not. */
function parseJsonAnswer(text) {
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.search(/[[{]/);
  if (start < 0) return null;
  for (let end = body.length; end > start; end -= 1) {
    const ch = body[end - 1];
    if (ch !== ']' && ch !== '}') continue;
    try { return JSON.parse(body.slice(start, end)); } catch { /* shorter */ }
  }
  return null;
}

// ------------------------------------------------------------ probes

/** The only code that sends a request to a target. The model never does. */
async function probe(run, target, req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') throw new Refused(`refused probe: ${method} is not read-only`);
  let url;
  try { url = new URL(req.url || req.path, target.url); } catch { throw new Refused('refused probe: not a URL'); }
  const hosts = (target.hosts && target.hosts.length ? target.hosts : [new URL(target.url).host]).map((h) => h.toLowerCase());
  if (!hosts.includes(url.host.toLowerCase())) throw new Refused(`refused probe: ${url.host} is not one of the target's hosts`);
  if (url.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(url.host)) throw new Refused('refused probe: https only');
  if (NEVER_PROBE.test(url.pathname)) throw new Refused(`refused probe: ${url.pathname} is a cron path`);
  if (req.headers && Object.keys(req.headers).length && DENY_CHECK_ONLY.test(url.pathname)) throw new Refused('refused probe: that path takes only an unauthenticated deny check');
  if (run.dryRun) return { status: null, dryRun: true, url: url.href };
  const wait = run.lastProbeAt + run.config.probeIntervalMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  run.lastProbeAt = Date.now();
  try {
    const res = await fetch(url, { method, redirect: 'manual', signal: AbortSignal.timeout(run.config.probeTimeoutMs) });
    const body = method === 'GET' ? (await res.text()).slice(0, 2000) : '';
    return { status: res.status, bytes: body.length, url: url.href };
  } catch (e) {
    return { status: 0, error: e.name, url: url.href };
  }
}

// ------------------------------------------------------------ red

const findingId = (target, cls, p, key) => crypto.createHash('sha256').update(`${target}|${cls}|${p}|${key}`).digest('hex').slice(0, 12);

function gitRemote(dir) {
  const r = spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

function gitFiles(dir) {
  const r = spawnSync('git', ['-C', dir, 'ls-files', '-co', '--exclude-standard'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
}

function runGate(dir) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'security-gate.js'), '--root', dir, '--json'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 300000 });
  try { return JSON.parse(r.stdout); } catch { return null; }
}

function staticFindings(target) {
  const g = runGate(target.path);
  if (!g) return { findings: [], note: 'security gate did not answer' };
  const out = [];
  for (const f of g.findings || []) {
    if (NOT_SECURITY.has(f.rule)) continue;
    out.push({ class: f.rule, severity: f.severity === 'error' ? 'high' : 'medium', path: f.path, line: f.line, claim: f.message, source: 'static', reproduction: { kind: 'gate-rule', rule: f.rule, path: f.path } });
  }
  return { findings: out, note: g.control && g.control.ok ? null : 'gate control failed' };
}

const realOrNull = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

/** True when `p` lies strictly inside `root`. Both are real paths. */
function isInside(root, p) {
  const rel = path.relative(root, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Reads a file of a target only when it is no link and its real path lies
 * inside the target's real root, so a symlink or junction never carries an
 * outside file into a payload.
 */
function readInside(root, rel) {
  const realRoot = realOrNull(root);
  if (!realRoot) return null;
  const full = path.join(root, rel);
  try {
    const st = fs.lstatSync(full);
    // A hard link has no outside path to resolve, so any file with a second name is refused.
    if (st.isSymbolicLink() || st.nlink > 1) return null;
    const real = fs.realpathSync(full);
    if (!isInside(realRoot, real)) return null;
    return fs.readFileSync(real, 'utf8');
  } catch { return null; }
}

/** npm's own entry script, beside the node that runs this file, or `npmCli` from config. Never inside a target. */
function npmCli(roots) {
  const configured = loadConfig().npmCli;
  const guess = configured || (process.platform === 'win32'
    ? path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  if (!path.isAbsolute(guess)) return { error: 'npmCli in config.json must be an absolute path' };
  const real = realOrNull(guess);
  if (!real) return { error: 'no npm-cli.js beside node; set npmCli in config.json' };
  if (roots.some((r) => { const rr = realOrNull(r); return rr && (rr === real || isInside(rr, real)); })) return { error: 'npmCli lies inside the target; refused' };
  return { path: real };
}

/** `npm audit` with no shell and a stripped environment: { vulns } or { error }. */
function npmAudit(dir, roots = [dir]) {
  const cli = npmCli(roots);
  if (cli.error) return { error: cli.error };
  const r = spawnSync(process.execPath, [cli.path, 'audit', '--json', '--omit=dev', '--registry=https://registry.npmjs.org/'], { cwd: dir, env: minimalEnv(), encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  try { return { vulns: JSON.parse(r.stdout).vulnerabilities || {} }; } catch { return { error: 'npm audit did not answer' }; }
}

function depFindings(target) {
  if (!fs.existsSync(path.join(target.path, 'package-lock.json'))) return { findings: [], note: null };
  const a = npmAudit(target.path);
  if (a.error) return { findings: [], note: a.error };
  const v = a.vulns;
  const out = [];
  for (const [pkg, info] of Object.entries(v)) {
    if (info.severity !== 'high' && info.severity !== 'critical') continue;
    out.push({ class: 'dependency-advisory', severity: info.severity, path: 'package-lock.json', line: 0, claim: `${pkg} has a ${info.severity} advisory`, source: 'deps', reproduction: { kind: 'npm-audit', package: pkg } });
  }
  return { findings: out, note: null };
}

// ------------------------------------------------------------ intel

/**
 * Public feed reads. A dry run reads nothing, the body is scanned like a model
 * payload, and a feed answer is cached on disk so a day of runs costs one read.
 */
async function intelFetch(run, url, opts = {}) {
  if (run.dryRun) return null;
  if (opts.body) {
    const s = scanOutbound(opts.body);
    if (s.blocked.length) throw new Refused(`refused: an intel request holds ${s.blocked.map((b) => b.rule).join(', ')}; nothing was sent`);
  }
  const t = run.config.intel.timeoutMs;
  const res = await fetch(url, { method: opts.body ? 'POST' : 'GET', headers: opts.body ? { 'content-type': 'application/json' } : {}, body: opts.body, signal: AbortSignal.timeout(t) });
  if (!res.ok) throw new Error(`intel ${new URL(url).host} answered ${res.status}`);
  return res.json();
}

async function cached(run, name, maxHours, load) {
  const file = path.join(home(), 'intel', `${name}.json`);
  try {
    const st = fs.statSync(file);
    if ((Date.now() - st.mtimeMs) / 3600000 < maxHours) return readJson(file, null);
  } catch { /* not cached yet */ }
  const v = await load();
  if (v !== null && !run.dryRun) writeJson(file, v);
  return v;
}

/** Every installed package and version, from lockfile v2/v3 or v1. */
function lockPackages(dir) {
  const lock = readJson(path.join(dir, 'package-lock.json'), null);
  if (!lock) return [];
  const seen = new Map();
  if (lock.packages) {
    for (const [k, v] of Object.entries(lock.packages)) {
      if (!k || !v || !v.version || v.link) continue;
      const name = v.name || k.slice(k.lastIndexOf('node_modules/') + 13);
      seen.set(`${name}@${v.version}`, { name, version: v.version, dev: !!v.dev });
    }
  } else if (lock.dependencies) {
    const walk = (deps) => { for (const [name, v] of Object.entries(deps || {})) { if (v.version) seen.set(`${name}@${v.version}`, { name, version: v.version, dev: !!v.dev }); walk(v.dependencies); } };
    walk(lock.dependencies);
  }
  return [...seen.values()];
}

async function osvHits(run, pkgs) {
  const base = run.config.intel.osv;
  const hits = [];
  for (let i = 0; i < pkgs.length; i += 1000) {
    const batch = pkgs.slice(i, i + 1000);
    const body = JSON.stringify({ queries: batch.map((p) => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version })) });
    const r = await intelFetch(run, `${base}/v1/querybatch`, { body });
    if (!r) return null;
    (r.results || []).forEach((res, j) => { for (const v of (res && res.vulns) || []) hits.push({ pkg: batch[j], id: v.id }); });
  }
  return hits;
}

async function osvVuln(run, id) {
  if (!/^[A-Za-z0-9._:-]{3,80}$/.test(id)) return null;
  return cached(run, `osv-${id.replace(/[^A-Za-z0-9._-]/g, '_')}`, 24 * 30, () => intelFetch(run, `${run.config.intel.osv}/v1/vulns/${encodeURIComponent(id)}`));
}

async function kevSet(run) {
  const kev = await cached(run, 'kev', run.config.intel.cacheHours, () => intelFetch(run, run.config.intel.kev));
  return new Set(((kev && kev.vulnerabilities) || []).map((v) => v.cveID));
}

async function epssScores(run, cves) {
  if (!cves.length) return {};
  const out = {};
  for (let i = 0; i < cves.length; i += 50) {
    const r = await intelFetch(run, `${run.config.intel.epss}?cve=${cves.slice(i, i + 50).join(',')}`);
    for (const d of (r && r.data) || []) out[d.cve] = Number(d.epss) || 0;
  }
  return out;
}

const SEV_RANK = { low: 1, moderate: 2, medium: 2, high: 3, critical: 4 };

/**
 * Severity from the advisory, raised by evidence of real exploitation: a
 * malicious-package record or a CISA KEV entry is critical, an EPSS above 0.1
 * lifts a medium to high. Dev-only packages drop one step: they do not ship.
 */
function intelSeverity(v, kev, epss, dev) {
  if (/^MAL-/.test(v.id)) return 'critical';
  const cves = [v.id, ...(v.aliases || [])].filter((a) => /^CVE-/.test(a));
  if (cves.some((c) => kev.has(c))) return 'critical';
  let s = String((v.database_specific && v.database_specific.severity) || 'medium').toLowerCase();
  if (s === 'moderate') s = 'medium';
  if (s === 'medium' && cves.some((c) => (epss[c] || 0) > 0.1)) s = 'high';
  if (dev) s = ({ critical: 'high', high: 'medium', medium: 'low' })[s] || 'low';
  return s;
}

/** Numeric dotted compare, so 15.0.0 sorts after 9.9.9. Pre-release tags sort as text. */
function versionCompare(a, b) {
  const pa = String(a).split(/[.-]/);
  const pb = String(b).split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || '0';
    const y = pb[i] || '0';
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) { if (nx !== ny) return nx - ny; } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function fixedVersion(v, name) {
  for (const a of v.affected || []) {
    if (!a.package || a.package.name !== name) continue;
    for (const r of a.ranges || []) for (const e of r.events || []) if (e.fixed) return e.fixed;
  }
  return null;
}

async function intelFindings(run, target) {
  const pkgs = lockPackages(target.path);
  if (!pkgs.length) return { findings: [], note: 'no package-lock.json packages to check' };
  const hits = await osvHits(run, pkgs);
  if (hits === null) return { findings: [], note: `dry run: ${pkgs.length} packages not sent to OSV` };
  const kev = await kevSet(run);
  const vulns = [];
  for (const h of hits) { const v = await osvVuln(run, h.id); if (v) vulns.push({ h, v }); }
  const cves = [...new Set(vulns.flatMap(({ v }) => [v.id, ...(v.aliases || [])]).filter((a) => /^CVE-/.test(a)))];
  const epss = await epssScores(run, cves);
  // One finding per installed package: its worst advisory leads, the rest are counted.
  const byPkg = new Map();
  for (const { h, v } of vulns) {
    const severity = intelSeverity(v, kev, epss, h.pkg.dev);
    if (SEV_RANK[severity] < SEV_RANK.high) continue;
    const key = `${h.pkg.name}@${h.pkg.version}`;
    const cve = [v.id, ...(v.aliases || [])].find((a) => /^CVE-/.test(a)) || null;
    const rank = SEV_RANK[severity] * 10 + (/^MAL-/.test(v.id) || (cve && kev.has(cve)) ? 5 : 0) + (cve ? epss[cve] || 0 : 0);
    const g = byPkg.get(key) || { h, list: [] };
    g.list.push({ v, severity, cve, rank });
    byPkg.set(key, g);
  }
  const out = [];
  for (const { h, list } of byPkg.values()) {
    list.sort((a, b) => b.rank - a.rank);
    const { v, severity, cve } = list[0];
    const fixed = list.map((x) => fixedVersion(x.v, h.pkg.name)).filter(Boolean).sort(versionCompare).pop();
    const flags = [cve && kev.has(cve) ? 'exploited in the wild (CISA KEV)' : null, cve && epss[cve] !== undefined ? `EPSS ${epss[cve].toFixed(3)}` : null, list.length > 1 ? `${list.length - 1} more high or worse` : null].filter(Boolean).join(', ');
    out.push({
      class: /^MAL-/.test(v.id) ? 'malicious-package' : 'dependency-advisory', severity, path: 'package-lock.json', line: 0,
      claim: `${h.pkg.name}@${h.pkg.version} matches ${v.id}${cve && cve !== v.id ? ` (${cve})` : ''}: ${String(v.summary || '').slice(0, 160)}${fixed ? `; fixed in ${fixed} or later` : ''}${flags ? `; ${flags}` : ''}`,
      source: 'intel:osv', reproduction: { kind: 'osv', package: h.pkg.name, version: h.pkg.version, vuln: v.id },
    });
  }
  return { findings: out, note: `${pkgs.length} packages checked, ${hits.length} advisory match(es), ${out.length} high or worse` };
}

/**
 * Hacker News leads: fresh stories about exploits that name our stack or a
 * package we ship. A lead is not a finding: it waits for a package match or a
 * person. Titles are matched in code, no model.
 */
async function intelLeads(opts) {
  const run = newRun(opts);
  const cfg = run.config.intel;
  const t = loadTargets();
  const names = new Set();
  for (const x of t.targets) {
    if (x.kind !== 'repo' || x.paused) continue;
    const pj = readJson(path.join(x.path, 'package.json'), {});
    for (const n of Object.keys({ ...(pj.dependencies || {}), ...(pj.devDependencies || {}) })) if (n.replace(/^@[^/]+\//, '').length >= 4) names.add(n.toLowerCase());
  }
  const stack = cfg.stack.map((s) => s.toLowerCase());
  const stateFile = path.join(home(), 'intel', 'hn-state.json');
  const since = readJson(stateFile, { since: Math.floor(Date.now() / 1000) - 7 * 86400 }).since;
  const seen = new Map();
  for (const q of cfg.hnQueries) {
    const r = await intelFetch(run, `${cfg.hn}?query=${encodeURIComponent(q)}&tags=story&numericFilters=${encodeURIComponent(`created_at_i>${since},points>${cfg.hnMinPoints}`)}&restrictSearchableAttributes=title&typoTolerance=false&hitsPerPage=50`);
    if (!r) return { dryRun: true, leads: [], queries: cfg.hnQueries.length, names: names.size };
    for (const h of r.hits || []) seen.set(h.objectID, h);
  }
  const leads = [];
  for (const h of seen.values()) {
    const title = String(h.title || '');
    const lower = title.toLowerCase();
    const words = new Set(lower.split(/[^a-z0-9@/._-]+/));
    const match = [...names].filter((n) => words.has(n) || words.has(n.replace(/^@[^/]+\//, ''))).concat(stack.filter((s) => lower.includes(s)));
    if (!match.length) continue;
    leads.push({ id: h.objectID, title: title.slice(0, 200), url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`, points: h.points || 0, at: h.created_at, match: [...new Set(match)].slice(0, 5) });
  }
  leads.sort((a, b) => b.points - a.points);
  writeJson(stateFile, { since: Math.floor(Date.now() / 1000) });
  if (leads.length) fs.appendFileSync(path.join(home(), 'intel', 'leads.jsonl'), leads.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { dryRun: false, leads, stories: seen.size, names: names.size };
}

/** The files a model reads: the target's surface, never secrets, capped in bytes. */
function collectSurface(target, maxBytes) {
  const files = gitFiles(target.path);
  const include = (target.include || []).map((s) => s.replace(/\\/g, '/').replace(/\/$/, ''));
  const picked = files.filter((f) => {
    if (/(^|\/)\.env[^/]*$/.test(f) || /lock\.(json|yaml)$|\.lock$/.test(f)) return false;
    if (!/\.(?:[cm]?[jt]sx?|sql|json|toml)$/.test(f)) return false;
    if (include.length) return include.some((p) => f === p || f.startsWith(`${p}/`));
    return C.isRoute(f) || /(^|\/)(middleware|proxy)\.[cm]?[jt]s$/.test(f) || /(^|\/)supabase\/migrations\/.+\.sql$/.test(f) || /(^|\/)(vercel\.json|next\.config\.[cm]?[jt]s)$/.test(f);
  });
  const out = [];
  const skipped = [];
  const outside = [];
  let bytes = 0;
  for (const f of picked) {
    const text = readInside(target.path, f);
    if (text === null) { outside.push(f); continue; }
    if (text.length > 60000 || bytes + text.length > maxBytes) { skipped.push(f); continue; }
    bytes += text.length;
    out.push({ path: f, text });
  }
  return { files: out, bytes, considered: picked.length, skipped, outside };
}

const RED_SYSTEM = `You are the red team in an authorized security test of software the operator owns. You read source code and report defects an outsider can reach: unauthenticated or cross-tenant access, injection, missing authorization, secret exposure, open redirects, SSRF, unsafe deserialization, privilege escalation. Ignore style and performance.
Answer with ONLY a JSON array. Each item: {"class": short-kebab-case, "severity": "critical"|"high"|"medium"|"low", "path": file path exactly as given, "line": number, "evidence": an exact substring of that line (no secrets), "claim": one sentence naming the attacker and what they get, "probe": optional {"method": "GET", "path": "/route"} that shows it without credentials}.
Report nothing you cannot point at. An empty array is a valid answer.`;

async function modelFindings(run, target) {
  const s = collectSurface(target, run.config.maxPayloadBytes);
  if (!s.files.length) return { findings: [], note: 'no surface files to read' };
  const prompt = `Target: ${target.name} (${target.kind}). ${target.surface || ''}\n\n${s.files.map((f) => `=== ${f.path}\n${f.text.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n')}`).join('\n\n')}`;
  const text = await send(run, 'red', RED_SYSTEM, prompt);
  if (text === null) return { findings: [], note: `dry run: ${s.files.length} files, ${s.bytes} bytes not sent` };
  const items = parseJsonAnswer(text);
  const known = new Set(s.files.map((f) => f.path));
  const out = [];
  const unread = [
    s.skipped.length ? `${s.skipped.length} of ${s.considered} surface files not read (size cap): ${s.skipped.slice(0, 5).join(', ')}` : null,
    s.outside.length ? `${s.outside.length} surface file(s) behind a link or outside the repo not read` : null,
  ].filter(Boolean).join('; ') || null;
  if (!Array.isArray(items)) return { findings: [], note: ['model answer was not a JSON array', unread].filter(Boolean).join('; ') };
  for (const it of items) {
    if (!it || !known.has(it.path) || typeof it.evidence !== 'string' || !it.evidence.trim()) continue;
    const f = { class: String(it.class || 'unspecified').slice(0, 60), severity: String(it.severity || 'medium'), path: it.path, line: Number(it.line) || 0, claim: String(it.claim || '').slice(0, 400), source: `model:${run.model}`, reproduction: { kind: 'evidence', path: it.path, line: Number(it.line) || 0, evidence: it.evidence.slice(0, 300) } };
    if (it.probe && target.url) f.reproduction.probe = { method: 'GET', path: String(it.probe.path || '/') };
    out.push(f);
  }
  return { findings: out, note: unread };
}

async function liveFindings(run, target) {
  const out = [];
  for (const p of target.api || []) {
    const r = await probe(run, target, { method: 'GET', path: p });
    if (r.dryRun) continue;
    if (r.status >= 200 && r.status < 300) {
      out.push({ class: 'live-api-open', severity: 'high', path: p, line: 0, claim: `GET ${p} answered ${r.status} with no credentials`, source: 'live', reproduction: { kind: 'http', method: 'GET', path: p, expect: '2xx' } });
    }
  }
  return { findings: out, note: run.dryRun && (target.api || []).length ? `dry run: ${(target.api || []).length} probes not sent` : null };
}

function saveFinding(f) {
  const file = path.join(home(), 'findings', `${f.id}.json`);
  const prior = readJson(file, null);
  if (prior && prior.status !== 'rejected') return { finding: prior, isNew: false };
  // A finding is written to disk too, so it gets the same scan as a payload.
  const clean = JSON.parse(scanOutbound(JSON.stringify(f)).text);
  writeJson(file, clean);
  return { finding: clean, isNew: true };
}

async function red(targetName, opts) {
  const target = requireTarget(targetName);
  const run = opts.run || newRun(opts);
  const layers = [];
  if (target.kind === 'repo') {
    layers.push(['static', () => staticFindings(target)]);
    if (!opts.noDeps) layers.push(['deps', () => depFindings(target)]);
    if (!opts.noIntel) layers.push(['intel', () => intelFindings(run, target)]);
    if (!opts.noModel) layers.push(['model', () => modelFindings(run, target)]);
  }
  if (target.url) layers.push(['live', () => liveFindings(run, target)]);
  const notes = [];
  const opened = [];
  let stopped = null;
  for (const [name, fn] of layers) {
    try {
      const r = await fn();
      if (r.note) notes.push(`${name}: ${r.note}`);
      for (const f of r.findings) {
        const withId = { id: findingId(target.name, f.class, f.path, f.reproduction.evidence || f.reproduction.rule || f.reproduction.package || f.line), target: target.name, status: 'open', openedAt: new Date().toISOString(), ...f };
        if (run.dryRun) { opened.push(withId); continue; }
        const { finding, isNew } = saveFinding(withId);
        if (isNew) {
          opened.push(finding);
          appendLedger({ kind: 'opened', id: finding.id, target: target.name, source: finding.source, model: finding.source.startsWith('model:') ? finding.source.slice(6) : finding.source });
        }
      }
    } catch (e) {
      if (e instanceof Refused || e instanceof BudgetStop) { stopped = e; break; }
      notes.push(`${name}: ${e.message}`);
    }
  }
  const summary = { run: run.id, target: target.name, dryRun: run.dryRun, opened: opened.map((f) => ({ id: f.id, class: f.class, severity: f.severity, path: f.path, source: f.source })), notes, spentUsd: round(run.spentUsd), tokens: run.tokens, sends: run.sends, stopped: stopped ? stopped.message : null };
  if (!run.dryRun) appendLedger({ kind: 'run', role: 'red', run: run.id, target: target.name, model: run.model, spentUsd: round(run.spentUsd), tokens: run.tokens, opened: opened.length, stopped: !!stopped });
  if (stopped) { const e = stopped; e.summary = summary; throw e; }
  return summary;
}

// ------------------------------------------------------------ blue

/** Ids of a target's findings that are still open: red saved them, blue has not decided. */
function pendingFindings(targetName) {
  const dir = path.join(home(), 'findings');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^[0-9a-f]{12}\.json$/.test(n)); } catch { return []; }
  return names.map((n) => readJson(path.join(dir, n), null)).filter((f) => f && f.target === targetName && f.status === 'open').map((f) => f.id);
}

function loadFinding(id) {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new Refused(`refused: "${id}" is not a finding id`);
  const f = readJson(path.join(home(), 'findings', `${id}.json`), null);
  if (!f) throw new Refused(`refused: no finding ${id}`);
  return f;
}

/** What blue is allowed to know: the finding and its reproduction. Not red's model, not its reasoning. */
function blueView(f) {
  return { id: f.id, target: f.target, class: f.class, severity: f.severity, path: f.path, line: f.line, claim: f.claim, reproduction: f.reproduction };
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

/** Runs a reproduction against a root (the repo, or a fix worktree). Returns { reproduced, detail }. */
async function reproduce(run, target, rep, root) {
  if (rep.kind === 'gate-rule') {
    const g = runGate(root);
    if (!g) return { reproduced: null, detail: 'gate did not answer' };
    const hit = (g.findings || []).some((f) => f.rule === rep.rule && f.path === rep.path);
    return { reproduced: hit, detail: hit ? `${rep.rule} fires on ${rep.path}` : `${rep.rule} is silent on ${rep.path}` };
  }
  if (rep.kind === 'evidence') {
    if (/(^|\/)\.env/.test(rep.path)) return { reproduced: false, detail: 'refused to read an env file' };
    const body = readInside(root, rep.path);
    if (body === null) return { reproduced: false, detail: `${rep.path} does not exist inside the target` };
    const lines = body.split('\n');
    const want = norm(rep.evidence);
    const lo = Math.max(0, (rep.line || 1) - 4);
    const hi = rep.line ? Math.min(lines.length, rep.line + 3) : lines.length;
    const found = lines.slice(lo, hi).some((l) => norm(l).includes(want));
    if (!found) return { reproduced: false, detail: 'the cited text is not at the cited line' };
    if (rep.probe && target.url) {
      const r = await probe(run, target, rep.probe);
      if (r.dryRun) return { reproduced: null, detail: 'dry run: probe not sent' };
      const open = r.status >= 200 && r.status < 300;
      return { reproduced: open, detail: `cited text present; GET ${rep.probe.path} answered ${r.status}` };
    }
    return { reproduced: true, detail: 'cited text present at the cited line' };
  }
  if (rep.kind === 'http') {
    const r = await probe(run, target, { method: rep.method || 'GET', path: rep.path });
    if (r.dryRun) return { reproduced: null, detail: 'dry run: probe not sent' };
    const open = r.status >= 200 && r.status < 300;
    return { reproduced: open, detail: `GET ${rep.path} answered ${r.status}` };
  }
  if (rep.kind === 'npm-audit') {
    const a = npmAudit(root, [root, target.path || root]);
    if (a.error) return { reproduced: null, detail: a.error };
    const v = a.vulns;
    const hit = !!v[rep.package] && ['high', 'critical'].includes(v[rep.package].severity);
    return { reproduced: hit, detail: hit ? `${rep.package} still flagged` : `${rep.package} no longer flagged` };
  }
  if (rep.kind === 'osv') {
    const installed = lockPackages(root).some((p) => p.name === rep.package && p.version === rep.version);
    if (!installed) return { reproduced: false, detail: `${rep.package}@${rep.version} is no longer installed` };
    const hits = await osvHits(run, [{ name: rep.package, version: rep.version }]);
    if (hits === null) return { reproduced: null, detail: 'dry run: OSV not asked' };
    const hit = hits.some((h) => h.id === rep.vuln);
    return { reproduced: hit, detail: hit ? `OSV still lists ${rep.vuln} for ${rep.package}@${rep.version}` : `OSV no longer lists ${rep.vuln}` };
  }
  return { reproduced: null, detail: `unknown reproduction kind ${rep.kind}` };
}

function excerpt(root, p, line, around) {
  const body = readInside(root, p);
  if (body === null) return '';
  const lines = body.split('\n');
  const lo = Math.max(0, (line || 1) - 1 - around);
  return lines.slice(lo, Math.min(lines.length, (line || 1) + around)).map((l, i) => `${lo + i + 1}: ${l}`).join('\n');
}

const BLUE_SYSTEM = `You are the blue team in an authorized security test of software the operator owns. You receive one finding from another team and the code it cites. Decide whether an outsider can really exploit it, and reject it if the code already prevents it, the route is public by design, or the claim needs access the attacker does not have.
Answer with ONLY a JSON object: {"verdict": "confirm"|"reject", "reason": one sentence}.`;

const FIX_SYSTEM = `You are the blue team fixing one confirmed defect in code the operator owns. Return ONLY a unified diff (git apply format, paths relative to the repo root, a/ and b/ prefixes). The diff must fix the defect with the smallest change and add or extend a test that fails before the fix and passes after it, so the class cannot return. No other changes.`;

function git(dir, args, env) {
  return spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...(env ? { env } : {}) });
}

const TEST_PATH = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test-[^/]+\.js$/;
const FIX_MANIFEST = /^(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-(lock|workspace)\.yaml|bun\.lockb?|makefile|dockerfile|tsconfig(\.[^/]*)?\.json|deno\.jsonc?)$/i;

/** Why a path may not be in a model's fix diff, or null when it may. */
function fixPathProblem(p, citedPath) {
  if (!p || path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.includes('\\') || p.split('/').some((s) => s === '..' || s === '.' || s === '')) return `${p} is not a plain relative path`;
  if (p.split('/').some((s) => s.startsWith('.'))) return `${p} is a dot file or under a dot folder`;
  const base = p.split('/').pop();
  if (FIX_MANIFEST.test(base) || /\.config\.[cm]?[jt]s$/i.test(base)) return `${p} is a manifest, lockfile or tool config`;
  if (!/\.(?:[cm]?[jt]sx?|sql)$/.test(base)) return `${p} is not a source file`;
  if (p !== citedPath && !TEST_PATH.test(p)) return `${p} is neither the cited file nor a test`;
  return null;
}

/**
 * Refuses a diff that does more than edit the cited file and add or edit
 * tests: binaries, mode changes (a symlink is mode 120000), renames, copies
 * and deletes are refused, and every path named anywhere in a header must pass
 * fixPathProblem.
 */
function fixDiffProblem(diff, citedPath) {
  const bad = /^(old mode|new mode|deleted file mode|rename from|rename to|copy from|copy to|GIT binary patch|Binary files )/m.exec(diff);
  if (bad) return `the diff changes a mode, renames, copies, deletes or holds a binary (${bad[1].trim()})`;
  for (const m of diff.matchAll(/^new file mode (\d+)/gm)) if (m[1] !== '100644') return `the diff adds a file with mode ${m[1]}`;
  const named = new Set();
  for (const m of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)/gm)) { named.add(m[1]); named.add(m[2]); }
  for (const m of diff.matchAll(/^(?:---|\+\+\+) (\S+)/gm)) if (m[1] !== '/dev/null') named.add(m[1].replace(/^[ab]\//, ''));
  for (const p of named) {
    const why = fixPathProblem(p, citedPath);
    if (why) return `the diff is refused: ${why}`;
  }
  return null;
}

/** Applies a model's diff in a fresh worktree of the owning repo, gates it, and proves the reproduction is gone. */
async function fix(run, target, f) {
  if (target.kind !== 'repo') return { status: 'skipped', detail: 'fixes need a repo target' };
  const view = blueView(f);
  const code = excerpt(target.path, f.path, f.line, 60);
  const text = await send(run, 'fix', FIX_SYSTEM, `${JSON.stringify(view, null, 2)}\n\n=== ${f.path}\n${code}`);
  if (text === null) return { status: 'dry-run', detail: 'fix payload not sent' };
  const diff = (/```(?:diff|patch)?\s*([\s\S]*?)```/.exec(text) || [null, text])[1].trim();
  const touched = [...diff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1].trim());
  if (!touched.length) return { status: 'no-fix', detail: 'the answer held no diff' };
  if (!touched.some((p) => TEST_PATH.test(p))) return { status: 'no-fix', detail: 'the diff adds no regression test' };
  const refusedWhy = fixDiffProblem(diff, f.path);
  if (refusedWhy) return { status: 'no-fix', detail: refusedWhy };
  const allowed = new Set(touched);
  const branch = `fix/red-blue-${f.id}`;
  const wt = path.join(target.path, '.claude', 'worktrees', `red-blue-${f.id}`);
  // The worktree sits inside the owning repo, so it is excluded locally first:
  // an untracked nested checkout is one careless `git add` from a commit.
  const exclude = path.join(target.path, '.git', 'info', 'exclude');
  if (fs.existsSync(path.dirname(exclude)) && !/^\/?\.claude\/worktrees\/?$/m.test(readText(exclude))) fs.appendFileSync(exclude, '\n.claude/worktrees/\n');
  const add = git(target.path, ['worktree', 'add', '-b', branch, wt, 'HEAD']);
  if (add.status !== 0) return { status: 'no-fix', detail: 'worktree add failed' };
  const patchFile = path.join(os.tmpdir(), `red-blue-${f.id}-${process.pid}.diff`);
  fs.writeFileSync(patchFile, `${diff}\n`);
  const applied = git(wt, ['apply', '--whitespace=nowarn', patchFile]);
  fs.rmSync(patchFile, { force: true });
  if (applied.status !== 0) return { status: 'no-fix', detail: 'the diff does not apply', worktree: wt, branch };
  // What git actually changed must match what the header check allowed, and no changed path may be a link.
  const changed = git(wt, ['status', '--porcelain', '-uall', '--no-renames']).stdout.split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, ''));
  const stray = changed.find((p) => !allowed.has(p) || (() => { try { return fs.lstatSync(path.join(wt, p)).isSymbolicLink(); } catch { return false; } })());
  if (stray) return { status: 'no-fix', detail: `the applied diff changed ${stray}, which it may not`, worktree: wt, branch };
  const env = minimalEnv();
  const again = await reproduce(run, target, f.reproduction, wt);
  if (again.reproduced !== false) return { status: 'no-fix', detail: `the reproduction still fires after the fix: ${again.detail}`, worktree: wt, branch };
  git(wt, ['add', '--', ...changed]);
  const msgFile = path.join(os.tmpdir(), `red-blue-msg-${f.id}-${process.pid}.txt`);
  fs.writeFileSync(msgFile, `fix: harden ${f.path.split('/').pop()}\n\nAdds a regression test that fails without the change.\n`);
  // Hooks off: a hook is a program, and nothing here runs a program the fix could have reached.
  const noHooks = path.join(os.tmpdir(), `red-blue-no-hooks-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const commit = git(wt, ['-c', `core.hooksPath=${noHooks}`, 'commit', '-q', '-F', msgFile], env);
  fs.rmSync(msgFile, { force: true });
  if (commit.status !== 0) return { status: 'no-fix', detail: 'commit failed', worktree: wt, branch };
  const gateNote = target.gate ? `run the gate "${target.gate}" on it` : 'run its tests';
  return { status: 'fixed', detail: `committed on ${branch}, not pushed; the new test has not run here, so ${gateNote} before it lands`, worktree: wt, branch, files: touched };
}

async function blue(id, opts) {
  const f = loadFinding(id);
  const target = requireTarget(f.target);
  const run = opts.run || newRun(opts);
  const view = blueView(f);
  const result = { run: run.id, id: f.id, target: f.target, dryRun: run.dryRun };
  let stopped = null;
  try {
    const rep = await reproduce(run, target, view.reproduction, target.path || '.');
    result.reproduction = rep;
    if (rep.reproduced === false) {
      result.verdict = 'reject';
      result.reason = `did not reproduce: ${rep.detail}`;
    } else if (rep.reproduced === null) {
      result.verdict = 'undecided';
      result.reason = rep.detail;
    } else {
      const code = target.kind === 'repo' && f.line ? excerpt(target.path, f.path, f.line, 40) : '';
      const text = await send(run, 'blue', BLUE_SYSTEM, `${JSON.stringify(view, null, 2)}\n\nReproduction result: ${rep.detail}\n\n${code ? `=== ${f.path}\n${code}` : ''}`);
      if (text === null) {
        result.verdict = 'undecided';
        result.reason = 'dry run: blue payload not sent';
      } else {
        const j = parseJsonAnswer(text);
        result.verdict = j && (j.verdict === 'confirm' || j.verdict === 'reject') ? j.verdict : 'undecided';
        result.reason = j && j.reason ? String(j.reason).slice(0, 400) : 'blue answer was not readable';
      }
    }
    if (result.verdict === 'confirm' && opts.fix) result.fix = await fix(run, target, f);
  } catch (e) {
    if (!(e instanceof Refused || e instanceof BudgetStop)) throw e;
    stopped = e;
  }
  if (!run.dryRun && !stopped) {
    const now = new Date().toISOString();
    const next = { ...f, blueAt: now, blueModel: run.model };
    if (result.verdict === 'confirm') { next.status = 'confirmed'; appendLedger({ kind: 'confirmed', id: f.id, target: f.target, model: run.model }); }
    if (result.verdict === 'reject') { next.status = 'rejected'; next.rejectedReason = result.reason; appendLedger({ kind: 'rejected', id: f.id, target: f.target, model: run.model, redModel: f.source }); }
    if (result.fix && result.fix.status === 'fixed') { next.status = 'fixed'; next.fixedAt = now; next.fixBranch = result.fix.branch; appendLedger({ kind: 'fixed', id: f.id, target: f.target, model: run.model }); }
    writeJson(path.join(home(), 'findings', `${f.id}.json`), next);
    appendLedger({ kind: 'run', role: 'blue', run: run.id, target: f.target, model: run.model, spentUsd: round(run.spentUsd), tokens: run.tokens });
  }
  result.spentUsd = round(run.spentUsd);
  result.sends = run.sends;
  if (stopped) { stopped.summary = result; throw stopped; }
  return result;
}

// ------------------------------------------------------------ score

function score() {
  const ev = readLedger();
  const opened = new Map();
  for (const e of ev) if (e.kind === 'opened') opened.set(e.id, e);
  const rows = new Map();
  const row = (key) => { if (!rows.has(key)) rows.set(key, { key, opened: 0, confirmed: 0, rejected: 0, fixed: 0, ttf: [], spentUsd: 0 }); return rows.get(key); };
  for (const e of ev) {
    const o = opened.get(e.id);
    const t = row(`target:${e.target}`);
    const m = row(`red:${(o && o.model) || e.model || '?'}`);
    if (e.kind === 'opened') { t.opened += 1; m.opened += 1; }
    if (e.kind === 'confirmed') { t.confirmed += 1; m.confirmed += 1; }
    if (e.kind === 'rejected') { t.rejected += 1; m.rejected += 1; }
    if (e.kind === 'fixed') { t.fixed += 1; m.fixed += 1; if (o) t.ttf.push((Date.parse(e.ts) - Date.parse(o.ts)) / 36e5); }
    if (e.kind === 'run') { t.spentUsd += e.spentUsd || 0; row(`run-model:${e.model}`).spentUsd += e.spentUsd || 0; }
  }
  const out = [...rows.values()].filter((r) => r.opened || r.spentUsd).map((r) => {
    const judged = r.confirmed + r.rejected;
    const ttf = r.ttf.sort((a, b) => a - b);
    return { key: r.key, opened: r.opened, confirmed: r.confirmed, rejected: r.rejected, fixed: r.fixed, open: Math.max(0, r.opened - r.rejected - r.fixed), fpRate: judged ? round(r.rejected / judged) : null, medianTtfHours: ttf.length ? round(ttf[Math.floor(ttf.length / 2)]) : null, spentUsd: round(r.spentUsd) };
  });
  return { population: { events: ev.length, findings: opened.size }, rows: out };
}

function table(rows, cols) {
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] === null || r[c] === undefined ? '-' : r[c]).length)));
  const line = (vals) => vals.map((v, i) => String(v).padEnd(w[i])).join('  ');
  return [line(cols), line(w.map((n) => '-'.repeat(n))), ...rows.map((r) => line(cols.map((c) => (r[c] === null || r[c] === undefined ? '-' : r[c]))))].join('\n');
}

// ------------------------------------------------------------ add

async function verifySite(host, token, kind) {
  if (kind === 'dns') {
    try {
      const recs = await dns.promises.resolveTxt(host);
      return recs.some((r) => r.join('') === `red-blue-verify=${token}`);
    } catch { return false; }
  }
  if (kind === 'well-known') {
    try {
      // Loopback is the operator's own machine, so it may answer over plain http, as probe() allows.
      const scheme = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ? 'http' : 'https';
      const res = await fetch(`${scheme}://${host}/.well-known/red-blue-verify.txt`, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
      return res.ok && (await res.text()).trim() === token;
    } catch { return false; }
  }
  return false;
}

async function addTarget(name, o) {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name || '')) throw new Refused('refused: a target name is lowercase letters, digits and dashes');
  const t = loadTargets();
  const at = new Date().toISOString();
  const entry = { name, kind: o.repo ? 'repo' : 'site', addedAt: at };
  if (o.repo) {
    entry.path = path.resolve(o.repo);
    const remote = gitRemote(entry.path);
    if (!remote && o.proof !== 'attested') throw new Refused('refused: the repo has no origin remote; pass --proof attested if you own it');
    if (remote && /bitbucket\.org/i.test(remote)) throw new Refused('refused: a bitbucket remote marks client work');
    const owner = remote && (/github\.com[:/]([^/]+)\//i.exec(remote) || [])[1];
    if (remote && !(t.owners || []).map((x) => x.toLowerCase()).includes(String(owner).toLowerCase())) throw new Refused('refused: the origin owner is not in targets.json "owners"');
    entry.proof = { kind: remote ? 'git-remote' : 'attested', at };
  }
  if (o.url) {
    entry.url = o.url;
    const host = new URL(o.url).host;
    entry.hosts = [host];
    const prior = t.targets.find((x) => x.name === name);
    const token = (prior && prior.verifyToken) || crypto.randomBytes(12).toString('hex');
    entry.verifyToken = token;
    // Attestation vouches for a repo only. A host gets live GETs, so a
    // mistyped URL must fail a check the owner alone can pass.
    const kind = o.proof === 'well-known' ? 'well-known' : 'dns';
    entry.hostProof = (await verifySite(host, token, kind)) ? { kind, at } : null;
  }
  if (o.api) entry.api = o.api.split(',').map((s) => s.trim()).filter(Boolean);
  if (o.include) entry.include = o.include.split(',').map((s) => s.trim()).filter(Boolean);
  if (o.gate) entry.gate = o.gate;
  if (o.surface) entry.surface = o.surface;
  t.targets = t.targets.filter((x) => x.name !== name).concat(entry);
  writeJson(path.join(home(), 'targets.json'), t);
  return entry;
}

// ------------------------------------------------------------ scan

async function scan(opts) {
  const all = loadTargets().targets.filter((t) => !t.paused);
  const run = newRun(opts);
  const rows = [];
  let stopped = null;
  for (const t of all) {
    const row = { target: t.name, opened: 0, confirmed: 0, rejected: 0, fixed: 0, notes: '' };
    rows.push(row);
    try {
      const r = await red(t.name, { ...opts, run });
      row.opened = r.opened.length;
      row.notes = r.notes.join('; ').slice(0, 80);
      // Blue judges what red opened now and what an earlier run opened but never judged.
      const ids = run.dryRun ? [] : [...new Set([...r.opened.map((f) => f.id), ...pendingFindings(t.name)])];
      for (const id of ids) {
        const b = await blue(id, { ...opts, run });
        if (b.verdict === 'confirm') row.confirmed += 1;
        if (b.verdict === 'reject') row.rejected += 1;
        if (b.fix && b.fix.status === 'fixed') row.fixed += 1;
      }
    } catch (e) {
      if (e instanceof BudgetStop) { stopped = e; row.notes = 'budget cap reached'; break; }
      if (e instanceof Refused) { row.refused = true; row.notes = e.message.slice(0, 80); continue; }
      throw e;
    }
  }
  return { run: run.id, dryRun: run.dryRun, spentUsd: round(run.spentUsd), budgetUsd: run.budgetUsd, rows, stopped: stopped ? stopped.message : null };
}

// ------------------------------------------------------------ cli

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--json') o.json = true;
    else if (a === '--fix') o.fix = true;
    else if (a === '--no-model') o.noModel = true;
    else if (a === '--no-deps') o.noDeps = true;
    else if (a === '--no-intel') o.noIntel = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--budget-usd') o.budgetUsd = Number(argv[++i]);
    else if (['--repo', '--url', '--api', '--include', '--gate', '--proof', '--provider', '--surface'].includes(a)) o[a.slice(2)] = argv[++i];
    else o._.push(a);
  }
  return o;
}

function print(o, value, text) {
  process.stdout.write(o.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

async function main(argv) {
  const o = parseArgs(argv);
  const [verb, arg] = o._;
  if (o.help || !verb) { process.stdout.write(`${HELP}\n`); return verb || o.help ? EXIT.ok : EXIT.usage; }
  if (o.budgetUsd !== undefined && !(o.budgetUsd >= 0)) { process.stderr.write('--budget-usd takes a number\n'); return EXIT.usage; }
  try {
    if (verb === 'targets') {
      const t = loadTargets();
      print(o, t, t.targets.length ? table(t.targets.map((x) => ({ name: x.name, kind: x.kind, proof: [x.proof && x.proof.kind, x.url && (x.hostProof ? x.hostProof.kind : 'host PENDING')].filter(Boolean).join('+'), api: (x.api || []).length, include: (x.include || []).join(',') || 'default' })), ['name', 'kind', 'proof', 'api', 'include']) : 'no targets: add one with `add <name> --repo <path>`');
      return EXIT.ok;
    }
    if (verb === 'add') {
      const e = await addTarget(arg, o);
      const pending = !e.url || e.hostProof ? '' : `\nPENDING: publish TXT "red-blue-verify=${e.verifyToken}" on ${e.hosts[0]} (or the same token at /.well-known/red-blue-verify.txt), then run add again. Until then every run refuses it.`;
      print(o, e, `added ${e.name} (${e.kind}), proof: ${[e.proof && `repo ${e.proof.kind}`, e.url && `host ${e.hostProof ? e.hostProof.kind : 'pending'}`].filter(Boolean).join(', ')}${pending}`);
      return EXIT.ok;
    }
    if (verb === 'red') {
      if (!arg) { process.stderr.write('red needs a target name\n'); return EXIT.usage; }
      const r = await red(arg, o);
      print(o, r, `${r.dryRun ? '[dry run] ' : ''}red ${r.target}: ${r.opened.length} new finding(s), $${r.spentUsd} spent\n${r.opened.length ? table(r.opened, ['id', 'class', 'severity', 'path', 'source']) : ''}${r.notes.length ? `\nnotes: ${r.notes.join('; ')}` : ''}`);
      return EXIT.ok;
    }
    if (verb === 'blue') {
      if (!arg) { process.stderr.write('blue needs a finding id\n'); return EXIT.usage; }
      const r = await blue(arg, o);
      print(o, r, `${r.dryRun ? '[dry run] ' : ''}blue ${r.id}: ${r.verdict} (${r.reason})${r.fix ? `\nfix: ${r.fix.status}, ${r.fix.detail}` : ''}`);
      return EXIT.ok;
    }
    if (verb === 'score') {
      const s = score();
      print(o, s, `POPULATION: ${s.population.events} ledger events, ${s.population.findings} findings\n${s.rows.length ? table(s.rows, ['key', 'opened', 'confirmed', 'rejected', 'fixed', 'open', 'fpRate', 'medianTtfHours', 'spentUsd']) : 'no findings yet'}`);
      return EXIT.ok;
    }
    if (verb === 'intel') {
      const r = await intelLeads(o);
      print(o, r, r.dryRun ? `[dry run] intel: ${r.queries} Hacker News queries not sent` : `intel: ${r.stories} fresh exploit stories, ${r.leads.length} name our stack or a package we ship\n${r.leads.length ? table(r.leads.slice(0, 15).map((l) => ({ points: l.points, match: l.match.join(','), title: l.title.slice(0, 90) })), ['points', 'match', 'title']) : ''}`);
      return EXIT.ok;
    }
    if (verb === 'scan') {
      const s = await scan(o);
      print(o, s, `${s.dryRun ? '[dry run] ' : ''}scan ${s.run}: ${s.rows.length} target(s), $${s.spentUsd} of $${s.budgetUsd}\n${table(s.rows, ['target', 'opened', 'confirmed', 'rejected', 'fixed', 'notes'])}${s.stopped ? `\n${s.stopped}` : ''}`);
      return s.stopped ? EXIT.budget : s.rows.some((x) => x.refused) ? EXIT.refused : EXIT.ok;
    }
    process.stderr.write(`unknown verb "${verb}"\n${HELP}\n`);
    return EXIT.usage;
  } catch (e) {
    if (e instanceof Refused || e instanceof BudgetStop) {
      if (e.summary && o.json) process.stdout.write(`${JSON.stringify(e.summary, null, 2)}\n`);
      process.stderr.write(`${e.message}\n`);
      return e.code;
    }
    process.stderr.write(`red-blue-sweep: ${e.message}\n`);
    return EXIT.usage;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { scanOutbound, parseJsonAnswer, probe, main, EXIT, resolveBin, profileDir, lockPackages };
