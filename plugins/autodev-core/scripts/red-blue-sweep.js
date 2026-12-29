#!/usr/bin/env node
'use strict';
/**
 * red-blue-sweep.js - a scheduled red team and blue team over the targets the
 * operator owns, and only those. It finds and judges defects. It changes no
 * code: there is no fix step.
 *
 * WHAT IT DOES.
 *   red <target>    finds candidate defects: the security gate's static rules,
 *                   advisories from OSV for the packages in the lockfile, a
 *                   model's read of the target's attack surface, and read-only
 *                   live probes. Every finding carries a reproduction that code
 *                   can run.
 *   blue <finding>  a fresh pass that receives only the finding and its
 *                   reproduction, never red's reasoning. It runs the
 *                   reproduction itself, rejects what does not reproduce, and
 *                   asks its own model to confirm or reject what does.
 *   score           opened, confirmed, rejected, open, false positive rate and
 *                   spend, per target and per model.
 *   scan            the front door: red then blue over every target, one table.
 *   add <name>      the other front door: adds a target after proof of ownership.
 *   targets         lists the allowlist.
 *
 * THE SAFETY RULES LIVE IN CODE, NOT IN A PROMPT.
 *   - This script starts no child process. It never runs git, npm, a model CLI
 *     or anything a target holds. The surface is its own walk of the target
 *     folder, the owner check parses .git/config, the static layer calls the
 *     security gate's scanFiles() in process after runControl() proves the
 *     rules fire, and dependency advisories come from OSV.
 *   - A target that is not on the allowlist is refused with exit 3.
 *   - In red and blue the model runs no command and sends no request. It
 *     proposes probes as data, and probe() sends them only to the target's own
 *     hosts, only GET or HEAD, with no credentials, no redirect followed, rate
 *     limited, never to a cron path, never with a % or a backslash in the path.
 *   - The walk skips the deny list (.git, node_modules, .next, dist, build,
 *     out, coverage, .turbo, .vercel, .claude, in any case), everything a
 *     .gitignore names (negations are ignored, so it over-excludes), every link
 *     and hard link, and never reads a never-send type (.env*, keys,
 *     certificates, credentials, logs, databases: see NEVER_SEND).
 *   - Every payload bound for a model passes through send(). Each source is
 *     lexed first: strings, numbers and regex bodies become markers, and comments
 *     become comment marks, so only code shape is left. redactSource() scans that
 *     lexed text, decoding long base64 runs, and a secret in it holds the file.
 *     Personal data and high-entropy runs are redacted in place, and the rest of
 *     the file is sent. send() then scans the whole outbound text once more, and
 *     a secret there blocks the call.
 *   - Spend. A run budget (budgetUsd, default 1) and a weekly ceiling
 *     (weeklyCeilingUsd, default 7) are required finite numbers. Before each
 *     call the worst case (every byte an input token, plus maxOutputTokens) is
 *     checked against both and written to the ledger as a reserve line. After
 *     the call, or after it fails, a charge line records the larger of the
 *     reserve and the reported usage. A reserve with no charge counts in full.
 *     An answer over maxOutputTokens, or a charge above its reserve, stops the
 *     run with exit 4. One run at a time holds run.lock in the home folder.
 *   - Egress. Only three places are contacted: the provider base URL and the
 *     intel feed URLs, both from config.json or the defaults below, and the
 *     target's own hosts. Each is https, or plain http to 127.0.0.1 or
 *     localhost only. No redirect is followed anywhere: a 3xx is an error.
 *     The provider key is read from the env variable keyEnv names, never from
 *     config.json, and never appears in argv, the ledger, an error or output.
 *   - A host is proven by DNS or a well-known file, never by attestation.
 *   - A repo is refused unless every url in its git config is a github.com url
 *     of an owner in targets.json, whatever its proof. A config this script
 *     cannot parse with certainty is refused too.
 *   - Findings live in the operator's private reports folder, never in a repo.
 *   - Nothing here writes to a target, pushes, opens a PR, deploys or writes
 *     to a database.
 *
 * RESIDUALS, STATED.
 *   - Package names and versions from the lockfile go to OSV (and CVE ids to
 *     EPSS). That is public data, but it says what the target ships.
 *   - A secret with a low entropy and no known shape, a secret split across
 *     variables, or an encrypted value can still reach the provider. So can a
 *     random key in a run under 24 characters. Measured on 5,000 keys per
 *     shape, bare or glued to a path or a name, a random key is missed up to
 *     13 percent of the time at 20 characters, 6 percent at 24 and 1 percent
 *     at 32 or more.
 *   - The walk reads .gitignore files only: the global excludes file and
 *     .git/info/exclude are not read, so untracked output they hide can be
 *     sent, after the scans above.
 *   - The owner check reads the repo's own git config. It does not read the
 *     operator's global config, a .gitmodules file or a repo nested inside.
 *   - The security gate module holds a git lookup for its own command line.
 *     This script never calls it, and the planted-program test proves that.
 *   - GLM reasoning tokens against max_tokens are unmeasured until the first
 *     approved paid call.
 *
 * WHERE STATE LIVES. $RED_BLUE_HOME, default <claude dir>/autodev/reports/red-blue:
 *   targets.json   the allowlist: { owners: [...], targets: [...] }
 *   config.json    provider, prices, budget, ceiling: see DEFAULT_CONFIG
 *   findings/      one JSON file per finding
 *   ledger.jsonl   one event per line, the scoreboard's only source
 *   run.lock       the pid of the run in progress
 *
 * PROVIDERS are configuration: `anthropic` or `openai`, an HTTP endpoint that
 * speaks that shape (GLM 5.4 is one), with prices in dollars per million
 * tokens and the key in the env variable keyEnv names.
 *
 * EXIT. 0 done, 2 usage or indeterminate (a layer or feed failed), 3 refused
 * (allowlist, ownership, outbound scan, probe guard, config, lock, a run that
 * sent 0 files, a scan that refused a target), 4 the budget, the weekly
 * ceiling or the output cap stopped the run.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');

const C = require(path.join(__dirname, 'security-checks.js'));
const gate = require(path.join(__dirname, 'security-gate.js'));
const paths = require(path.join(__dirname, 'claude-paths.js'));
const playbooksLib = require(path.join(__dirname, 'attack-playbooks.js'));

const HELP = `red-blue-sweep.js - scheduled red team / blue team over an allowlist of owned targets

Usage:
  node red-blue-sweep.js scan [--dry-run] [--budget-usd N] [--json] [--no-model] [--no-intel]
                              [--provider name] [--blue-provider name] [--playbooks file] [--no-playbooks] [--max-slices N]
  node red-blue-sweep.js add <name> (--repo <path> | --url <https://host>) [--api /p,/q]
                               [--include dirA,dirB] [--proof dns|well-known|attested]
                               (attested covers a repo with no readable origin, never a host)
  node red-blue-sweep.js targets
  node red-blue-sweep.js red <target> [--dry-run] [--budget-usd N] [--no-model] [--no-deps] [--no-intel]
                                      [--provider name] [--playbooks file] [--no-playbooks] [--max-slices N]
  node red-blue-sweep.js intel [--dry-run] [--json]   Hacker News exploit leads naming our stack
  node red-blue-sweep.js blue <finding-id> [--dry-run] [--budget-usd N] [--blue-provider name]
  node red-blue-sweep.js score [--json]

--no-deps and --no-intel both skip the OSV layer.
State: $RED_BLUE_HOME (default <claude dir>/autodev/reports/red-blue). Private, never a repo.
Provider: config.json "provider" (Red) and optional "blueProvider" (Blue) name entries in "providers".
Exit: 0 done, 2 usage or indeterminate, 3 refused, 4 budget, ceiling or output cap.`;

const EXIT = { ok: 0, usage: 2, refused: 3, budget: 4 };

class Refused extends Error { constructor(msg) { super(msg); this.code = EXIT.refused; } }
/** The outbound scan found a secret: nothing was sent. */
class OutboundBlocked extends Refused {}
// A refusal from probe(): the target's guard said no to a request before it was sent.
class ProbeRefused extends Refused {}
class BudgetStop extends Error { constructor(msg) { super(msg); this.code = EXIT.budget; } }
/** The run passed runDeadlineMs: it stops like a budget stop, exit 4, and releases the lock. */
class DeadlineStop extends BudgetStop {}

// The run deadline. Every network wait takes netSignal(), so the deadline aborts it.
let deadline = null;

function armDeadline(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) throw new Refused(`refused: runDeadlineMs must be a number of milliseconds above 0, not ${JSON.stringify(ms)}`);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  timer.unref();
  deadline = { ms, at: Date.now() + ms, ctl, timer };
}

function disarmDeadline() {
  if (deadline) clearTimeout(deadline.timer);
  deadline = null;
}

/** Throws DeadlineStop once the run is past its deadline. */
function checkDeadline() {
  if (deadline && (deadline.ctl.signal.aborted || Date.now() >= deadline.at)) throw new DeadlineStop(`deadline: the run passed runDeadlineMs (${deadline.ms} ms), so it stops`);
}

const netSignal = (ms) => (deadline ? AbortSignal.any([AbortSignal.timeout(ms), deadline.ctl.signal]) : AbortSignal.timeout(ms));

// ------------------------------------------------------------------ config

const DEFAULT_CONFIG = {
  provider: 'glm',
  blueProvider: null,
  playbooksFile: null,
  budgetUsd: 1.0,
  weeklyCeilingUsd: 7.0,
  maxPayloadBytes: 120000,
  maxOutputTokens: 4000,
  probeIntervalMs: 1000,
  probeTimeoutMs: 10000,
  // The whole run stops past this, exit 4, lock released: a hung feed or provider cannot hold the lock.
  runDeadlineMs: 3600000,
  providers: {
    glm: { kind: 'anthropic', baseUrl: 'https://api.z.ai/api/anthropic', model: 'glm-5.4', keyEnv: 'ZAI_API_KEY', priceIn: 1.4, priceOut: 4.4 },
    'glm-openai': { kind: 'openai', baseUrl: 'https://api.z.ai/api/paas/v4', model: 'glm-5.4', keyEnv: 'ZAI_API_KEY', priceIn: 1.4, priceOut: 4.4 },
    'openrouter-zdr': {
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'z-ai/glm-5.4',
      keyEnv: 'OPENROUTER_API_KEY',
      priceIn: 0.8,
      priceOut: 2.0,
      extraBody: {
        provider: { data_collection: 'deny', zdr: true, sort: 'price', order: ['PrimaLabs', 'InferenceNet', 'Ornn'], allow_fallbacks: true },
        reasoning: { effort: 'low' },
      },
    },
    'openrouter-qwen4-zdr': {
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'qwen/qwen4-35b-a3b',
      keyEnv: 'OPENROUTER_API_KEY',
      priceIn: 0.02,
      priceOut: 0.15,
      extraBody: {
        provider: { data_collection: 'deny', zdr: true, sort: 'price', order: ['Venice', 'Wafer', 'DekaLLM'], allow_fallbacks: true },
      },
    },
    'openrouter-flash-zdr': {
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'z-ai/glm-5.3-flash',
      keyEnv: 'OPENROUTER_API_KEY',
      priceIn: 0.14,
      priceOut: 0.25,
      extraBody: { provider: { data_collection: 'deny', zdr: true, sort: 'price', order: ['Fireworks', 'Wafer', 'Ornn'], allow_fallbacks: true } },
    },
  },
  // Public exploit feeds, read without a key. Only public package names,
  // versions and CVE ids leave the machine, and still through the outbound scan.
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

const PROVIDER_KINDS = new Set(['anthropic', 'openai']);

// Rules from the security gate that describe performance or hygiene, not a
// door an outsider can open. Red leaves them to the gate.
const NOT_SECURITY = new Set(['select-star', 'sql-fk-unindexed', 'sql-policy-initplan', 'cron-fetch-no-timeout', 'backup-unbounded-read', 'uncached-stripe-list', 'supabase-types-stale', 'esm-inline-require']);

// Paths a probe must never reach, and paths it may reach only as an
// unauthenticated deny check. Both are enforced in probe(), whatever asks.
const NEVER_PROBE = /(^|\/)(api\/)?crons?(\/|$)|cron/i;
const DENY_CHECK_ONLY = /stripe-webhook|support-escalate|admin-delete-user/i;

// The walk never enters these folders, in any case, whatever an include list says.
const DENY_DIRS = ['.git', 'node_modules', '.next', 'dist', 'build', 'out', 'coverage', '.turbo', '.vercel', '.claude'];

// File names that are never read into a payload, matched on the name, in any case.
const NEVER_SEND = [
  '.env*', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', 'id_rsa*', '.npmrc', '.netrc', '*.tfvars',
  'credentials*', 'secrets.*', '*serviceAccount*.json', '*.p8', '*.keystore', '*.mobileprovision',
  '*.har', '*.log', '*.sqlite', '*.db',
];

const nameGlob = (g) => new RegExp(`^${g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
const NEVER_SEND_RE = NEVER_SEND.map(nameGlob);
const isNeverSend = (name) => NEVER_SEND_RE.some((re) => re.test(name));
const isDenyDir = (name) => DENY_DIRS.includes(name.toLowerCase());

// What the gate reads as text, and its size cap. Copied: the gate does not export them.
const GATE_TEXT = /\.(?:[cm]?[jt]sx?|json|sql|html?|toml|ya?ml|env(?:\..*)?|md|txt|conf|ini|properties|pem|key|sh|ps1|py)$|(^|\/)\.env[^/]*$|(^|\/)_headers$/i;
const GATE_MAX_BYTES = 1024 * 1024;

function home() {
  if (process.env.RED_BLUE_HOME) return process.env.RED_BLUE_HOME;
  const dir = paths.configDir ? paths.configDir() : null;
  return path.join(dir || path.join(os.homedir(), '.claude'), 'autodev', 'reports', 'red-blue');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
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

/** The owner of a github.com repo url, lower case, or null for any other text. */
function githubOwner(url) {
  const m = /^(?:https:\/\/(?:[\w.~-]+(?::[\w.~-]*)?@)?|ssh:\/\/git@|git@(?=[^/]*:))([A-Za-z0-9.-]+)([:/])([A-Za-z0-9_-]+)\/([\w.-]+)(?:\/info\/lfs)?\/?$/.exec(url);
  if (!m || m[1].toLowerCase() !== 'github.com' || /^\.+$/.test(m[4])) return null;
  // Only the scp form puts a colon after the host.
  return (m[2] === ':') === url.startsWith('git@') ? m[3].toLowerCase() : null;
}

/** Text that names a place outside the repo: a url, user@host:path, host.name:path, or a network share. */
const URL_LIKE = /:\/\/|::|[^\s@]@[^\s:]+:|(?:^|[\s'"=!])[\w-]+(?:\.[\w-]+)+:|^\s*[\\/]{2}/;
/** A plain remote name, which git cannot read as a url or as a path outside the repo. */
const REMOTE_NAME = /^\w[\w.-]*$/;

/**
 * Parses a git config the way git does, and returns { entries, remotes } or
 * { problem }. It refuses what git itself rejects, and also the rare forms a
 * line reader could take differently: a lone CR, a control character, a line
 * that ends with a backslash, a dotted section name, and anything but a
 * comment after a header. Sections and keys come back in lower case.
 */
function parseGitConfig(raw) {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  const entries = [];
  const remotes = [];
  let section = null;
  for (let n = 0; n < lines.length; n += 1) {
    const line = lines[n];
    const unsure = { problem: `has a git config this check cannot parse with certainty (line ${n + 1}), so client work cannot be ruled out` };
    if (/[\u0000-\u0008\u000A-\u001F\u007F\uFFFD]|\\$/.test(line)) return unsure;
    if (/^[ \t]*(?:[#;].*)?$/.test(line)) continue;
    if (/^[ \t]*\[/.test(line)) {
      const h = /^[ \t]*\[([A-Za-z0-9-]+)(?:[ \t]+"([^"\\]*)")?\][ \t]*([#;].*)?$/.exec(line);
      if (!h) return unsure;
      section = { name: h[1].toLowerCase(), sub: h[2] === undefined ? null : h[2], noted: !!h[3] };
      entries.push({ section: section.name, sub: section.sub, key: null, value: null });
      continue;
    }
    const kv = /^[ \t]*([A-Za-z][A-Za-z0-9-]*)[ \t]*(?:=(.*))?$/.exec(line);
    if (!kv || !section) return unsure;
    const value = kv[2] === undefined ? null : configValue(kv[2]);
    if (value === undefined) return unsure;
    const key = kv[1].toLowerCase();
    entries.push({ section: section.name, sub: section.sub, key, value });
    if (section.name === 'remote' && section.sub !== null && key === 'url' && value) remotes.push({ name: section.sub, url: value, noted: section.noted });
  }
  return { entries, remotes };
}

/** One config value after its `=`: quotes, escapes, comments and outer blanks as git reads them, or undefined. */
function configValue(body) {
  let value = '';
  let quoted = false;
  let keep = 0;
  for (let i = 0; i < body.length; i += 1) {
    let c = body[i];
    if (!quoted && (c === ' ' || c === '\t')) {
      if (value) value += c;
      continue;
    }
    if (!quoted && (c === '#' || c === ';')) break;
    if (c === '"') {
      quoted = !quoted;
    } else {
      if (c === '\\') {
        i += 1;
        c = { n: '\n', t: '\t', b: '\b', '"': '"', '\\': '\\' }[body[i]];
        if (c === undefined) return undefined;
      }
      value += c;
    }
    keep = value.length;
  }
  return quoted ? undefined : value.slice(0, keep);
}

/** True for a key whose value is a remote name, or a url in its place. */
function namesRemote(section, key) {
  return (section === 'branch' && (key === 'remote' || key === 'pushremote')) || (section === 'remote' && key === 'pushdefault')
    || (section === 'checkout' && key === 'defaultremote') || (section === 'extensions' && key === 'partialclone') || section === 'remotes';
}

/**
 * Why the parsed entries of a git config may point at somebody else's repo, or
 * null. Every url, in any section and under any key, must be a github.com url
 * of a listed owner. A branch or a push default may name a remote instead.
 */
function configProblem(entries, owners) {
  const foreign = (where) => `has a url in its git config that is not a github.com url of an owner in targets.json "owners" (${where}), so client work cannot be ruled out`;
  const owned = (v) => owners.includes(githubOwner(v));
  for (const { section, sub, key, value } of entries) {
    if (section === 'url' || key === 'insteadof' || key === 'pushinsteadof') return 'has a url rewrite in its git config, so client work cannot be ruled out';
    if (key === null) {
      if (sub === null) continue;
      // Git reads the name of a remote with no url as the url, so the name itself is checked.
      if (section === 'remote' && !/^\w(?!.*\.\.)[\w.+/-]*$/.test(sub)) return foreign('a remote name');
      const host = (section === 'credential' || section === 'http') && /^https:\/\/github\.com\/?$/i.test(sub);
      if (URL_LIKE.test(sub) && !host && !owned(sub)) return foreign(`a ${section} section name`);
      continue;
    }
    const where = `${section} ${key}`;
    if (section === 'remote' && key === 'vcs') return foreign(where);
    if (/ur[il]$/.test(key)) {
      if (value === null || !owned(value)) return foreign(where);
    } else if (value !== null && namesRemote(section, key)) {
      const parts = section === 'remotes' ? value.split(/\s+/).filter(Boolean) : [value];
      if (!parts.every((p) => p === '.' || REMOTE_NAME.test(p) || owned(p))) return foreign(where);
    } else if (value !== null && URL_LIKE.test(value) && !owned(value)) return foreign(where);
  }
  return null;
}

/** True when nothing is at p. An error other than "not there" counts as present. */
function isAbsent(p) {
  try { fs.lstatSync(p); return false; } catch (e) { return e.code === 'ENOENT'; }
}

/** The path a git pointer file names, without its line end, or null when it is not one plain path. */
function pointerPath(text) {
  const p = text.replace(/[\r\n]+$/, '');
  return p && p === p.trim() && !/[\r\n\uFFFD]/.test(p) ? p : null;
}

/**
 * The config texts git reads for the checkout at root, and its common dir, or
 * null when one cannot be read. A worktree or submodule has a .git FILE that
 * points at its git dir, and the config lives in the common dir named by that
 * git dir's `commondir` file. The main config is always first.
 */
function configTexts(root, gitFile) {
  if (!gitFile) {
    // A plain repo's config is read through readInside, which refuses symlinks and paths outside the repo.
    const texts = [readInside(root, '.git/config')];
    if (!isAbsent(path.join(root, '.git', 'config.worktree'))) texts.push(readInside(root, '.git/config.worktree'));
    return texts.includes(null) ? null : { texts, common: path.join(root, '.git') };
  }
  const pointer = readInside(root, '.git');
  const named = pointer !== null && pointer.startsWith('gitdir: ') ? pointerPath(pointer.slice(8)) : null;
  if (!named) return null;
  const gitDir = path.resolve(root, named);
  let common = gitDir;
  try {
    if (!isAbsent(path.join(gitDir, 'commondir'))) {
      const to = pointerPath(fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8'));
      if (!to) return null;
      common = path.resolve(gitDir, to);
      if (common !== gitDir && !isAbsent(path.join(common, 'commondir'))) return null;
    }
    const files = [path.join(common, 'config'), ...[...new Set([common, gitDir])].map((d) => path.join(d, 'config.worktree')).filter((f) => !isAbsent(f))];
    return { texts: files.map((f) => fs.readFileSync(f, 'utf8')), common };
  } catch { return null; }
}

/**
 * What the git config of a repo says about its remotes. `readable` is false
 * when a .git exists but its config cannot be reached, so the caller refuses.
 * `problem` says why a config that was read cannot be accepted, and the remotes
 * are then empty. `include` is true when that reason is an include line.
 */
function remotesOf(dir, walk = false) {
  let root = path.resolve(dir);
  let st = null;
  for (;;) {
    try { st = fs.lstatSync(path.join(root, '.git')); break; } catch { st = null; }
    const up = path.dirname(root);
    if (!walk || up === root) break;
    root = up;
  }
  const base = { found: !!st, gitFile: !!st && !st.isDirectory(), readable: true, include: false, problem: null, remotes: [], entries: [] };
  if (!st) return base;
  const read = configTexts(root, base.gitFile);
  if (!read) return { ...base, readable: false };
  const { texts, common } = read;
  // An include can bring in a remote this file does not show.
  if (texts.some((t) => t.split('\n').some((l) => /^\[\s*include/i.test(l.trim())))) return { ...base, include: true, problem: 'has an include line in its git config, which can bring in a remote this check does not read, so client work cannot be ruled out' };
  if (!base.gitFile && !isAbsent(path.join(common, 'commondir'))) return { ...base, problem: 'has a commondir file in its .git folder, which names another git config, so client work cannot be ruled out' };
  if (texts.some((t) => /bitbucket\.org/i.test(t))) return { ...base, problem: 'names bitbucket.org in its git config, which marks client work' };
  // Git still reads remotes from these two folders.
  for (const old of ['remotes', 'branches']) {
    let held = [];
    try { held = fs.readdirSync(path.join(common, old)); } catch (e) { if (e.code !== 'ENOENT') held = [old]; }
    if (held.length) return { ...base, problem: `has files in its .git/${old} folder, where git keeps old-style remotes, so client work cannot be ruled out` };
  }
  const parsed = texts.map(parseGitConfig);
  const bad = parsed.find((p) => p.problem);
  if (bad) return { ...base, problem: bad.problem };
  return { ...base, remotes: parsed[0].remotes, entries: parsed.flatMap((p) => p.entries) };
}

/** The origin among the remotes. A header with a comment after it has never counted as one. */
function originIn(remotes) {
  return remotes.find((x) => x.name === 'origin' && !x.noted);
}

/**
 * The origin url of the repo at dir itself. A worktree or submodule keeps its
 * origin in the common dir's config. `readable` is false when that config
 * cannot be reached, and `problem` is set when it cannot be accepted, so the
 * caller refuses.
 */
function originOf(dir) {
  const r = remotesOf(dir, false);
  const origin = originIn(r.remotes);
  return { url: origin ? origin.url : null, gitFile: r.gitFile, readable: r.readable, include: r.include, problem: r.problem };
}

/**
 * Why a repo cannot be a target on client-work grounds, or null. A directory
 * inside a checkout is judged by the checkout (the nearest .git up the tree),
 * and every url in its config counts, not only origin, whatever the proof.
 * Fails closed: it refuses a config that cannot be read or parsed, an include
 * line whatever the included file holds, a url rewrite, any url that is not a
 * listed owner's on github.com, and a repo that was added with a git remote and
 * has no origin now.
 */
function clientRemoteProblem(dir, proofKind = null) {
  const r = remotesOf(dir, true);
  if (r.problem) return r.problem;
  if (!r.readable && !r.gitFile) return 'has a git config that cannot be read, so client work cannot be ruled out';
  if (!r.readable) return 'is a worktree or submodule whose origin cannot be read, so client work cannot be ruled out';
  const listed = loadTargets().owners;
  const owners = (Array.isArray(listed) ? listed : []).filter((x) => typeof x === 'string').map((x) => x.toLowerCase());
  const problem = configProblem(r.entries, owners);
  if (problem) return problem;
  if (proofKind === 'git-remote' && !originIn(r.remotes)) return 'had an origin when it was added and has none now, so client work cannot be ruled out';
  return null;
}

/** The allowlist check. Anything not listed, or listed without proof, is refused. */
function requireTarget(name) {
  const t = loadTargets().targets.find((x) => x.name === name);
  if (!t) throw new Refused(`refused: "${name}" is not on the allowlist (${path.join(home(), 'targets.json')}). Add it with: red-blue-sweep.js add ${name} --repo <path> | --url <url>`);
  if (t.kind === 'repo' && !(t.proof && t.proof.kind)) throw new Refused(`refused: "${name}" has no proof of ownership recorded`);
  if (t.url && !(t.hostProof && t.hostProof.kind)) throw new Refused(`refused: "${name}" has no proof of ownership for its host yet`);
  if (t.kind === 'repo') {
    const problem = clientRemoteProblem(t.path, t.proof && t.proof.kind);
    if (problem) throw new Refused(`refused: "${name}" ${problem}`);
  }
  return t;
}

function appendLedger(event) {
  const file = path.join(home(), 'ledger.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

function readLedger() {
  let text = '';
  try { text = fs.readFileSync(path.join(home(), 'ledger.jsonl'), 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// ------------------------------------------------------------------ lock

const lockFile = () => path.join(home(), 'run.lock');

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const lockText = () => JSON.stringify({ pid: process.pid, start: new Date().toISOString() });

/**
 * One run per home. A live holder is refused. A dead one is reclaimed by one
 * run only: the reclaimer first creates run.lock.reclaim with wx, re-reads the
 * lock under it and goes on only if it is still the dead holder it judged,
 * then removes it and creates run.lock with wx. A run that finds the marker
 * refuses. A marker older than a minute is a crashed reclaimer's and is
 * removed, and that run still refuses. `beforeReclaim` is a test seam.
 */
function takeLock(beforeReclaim) {
  const file = lockFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, lockText(), { flag: 'wx' });
    return file;
  } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const raw = (() => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } })();
  const held = readJson(file, null);
  let alive;
  if (held && Number.isInteger(held.pid)) alive = pidAlive(held.pid);
  else {
    // Half written or unreadable: live while it is fresh.
    let age = Infinity;
    try { age = Date.now() - fs.statSync(file).mtimeMs; } catch { /* gone */ }
    alive = age < 60000;
  }
  if (alive) throw new Refused(`refused: another run holds ${file} (pid ${held && held.pid}). One run per home at a time`);
  if (beforeReclaim) beforeReclaim();
  const mark = `${file}.reclaim`;
  try {
    fs.writeFileSync(mark, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    let age = 0;
    try { age = Date.now() - fs.statSync(mark).mtimeMs; } catch { /* gone */ }
    if (age > 60000) fs.rmSync(mark, { force: true });
    throw new Refused(`refused: another run is reclaiming ${file}. One run per home at a time`);
  }
  try {
    const now = (() => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } })();
    if (now !== raw) throw new Refused(`refused: another run holds ${file}, taken while this run judged it dead. One run per home at a time`);
    fs.rmSync(file, { force: true });
    appendLedger({ kind: 'lock-reclaimed', pid: held ? held.pid : null, start: held ? held.start : null });
    try {
      fs.writeFileSync(file, lockText(), { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') throw new Refused(`refused: another run took ${file} first`);
      throw e;
    }
    return file;
  } finally {
    fs.rmSync(mark, { force: true });
  }
}

function releaseLock(file) {
  const held = readJson(file, null);
  if (held && held.pid === process.pid) fs.rmSync(file, { force: true });
}

// ------------------------------------------------------------ outbound scan

// Fail closed. A secret-looking value blocks the send outright, and so does
// any error while scanning. There are no waivers on a whole match: the only
// waiver is a placeholder that IS the whole value (B1 of the PR 603 review).
//
// Key formats a provider issues, written out here rather than borrowed from
// another scanner, so a change there cannot quietly narrow this list.
const KEY_FORMATS = [
  ['aws-access-key', /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[0-9A-Z]{16}\b/g],
  ['google-api-key', /AIza[0-9A-Za-z_-]{35}/g],
  ['google-refresh-token', /(?<![A-Za-z0-9+/=_-])1\/\/0[A-Za-z0-9_-]{20,}/g],
  ['google-oauth-secret', /GOCSPX-[A-Za-z0-9_-]{20,}/g],
  ['anthropic-key', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ['openai-key', /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g],
  ['github-token', /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/g],
  ['github-fine-grained', /github_pat_[A-Za-z0-9_]{20,}/g],
  ['stripe-key', /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ['stripe-webhook-secret', /\bwhsec_[A-Za-z0-9+/=]{16,}/g],
  ['slack-token', /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ['slack-app-token', /\bxapp-\d-[A-Za-z0-9-]{10,}/g],
  ['slack-webhook', /hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/g],
  ['sendgrid-key', /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g],
  ['vercel-token', /\bvc[a-z]_[A-Za-z0-9]{24,}/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{30,}/g],
  ['supabase-secret', /\bsb_secret_[A-Za-z0-9_-]{16,}/g],
  ['doppler-token', /\bdp\.(?:st|pt|sa|ct|scim|audit)\.[A-Za-z0-9_.-]{20,}/g],
  ['twilio-key', /\bSK[0-9a-f]{32}\b/g],
  ['mailgun-key', /\bkey-[0-9a-f]{32}\b/g],
  ['huggingface-token', /\bhf_[A-Za-z0-9]{30,}/g],
  ['private-key-block', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g],
  ['pkcs8-key-body', /\bMI[IG][A-Za-z0-9+/]{40,}/g],
  ['jwt', /\beyJ[0-9A-Za-z_-]{8,}\.eyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/g],
  ['basic-auth', /\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}/g],
];

// Any credential part in a URL: user:password@, or a lone user part that is
// not the one well-known non-secret, git@. Loopback is NOT waived.
const URL_USERINFO = /\b[a-z][a-z0-9+.-]*:\/\/([^\s/?#@'"`<>]*)@/gi;
// user:password@ where the password holds a slash or another character a URL
// does not allow there. A host:port followed by a path is not a password.
const URL_USER_PASS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@'"`<>:]*:(?!\d*(?:[/?#'"`<>\s]|$))[^\s@'"`<>]*@/gi;

// SQL that sets a password, at any length: password '...', identified [with
// <plugin>] by '...' or by a bare word, set password ... = '...', an insert
// whose column list names a password, and crypt('...').
const SQL_PASSWORD = [
  /\bpassword\s+(?:=\s*)?(?:E?'[^']+'|"[^"]+"|\$\$[^$]+\$\$)/gi,
  /\bidentified\s+(?:with\s+\w+\s+)?(?:by|as)\s+(?:password\s+)?(?:E?'[^']+'|"[^"]+"|[^\s;'"(]+)/gi,
  /\bset\s+password\b[^;\n]*?=\s*(?:password\s*\(\s*)?(?:'[^']+'|"[^"]+")/gi,
  /\(\s*[^()]*\b(?:password|passwd|pwd|secret|token)\w*\b[^()]*\)\s*values\s*\(/gi,
  /\bcrypt\s*\(\s*'[^']+'/gi,
];

/**
 * A name is secret when any of its words is a secret word, wherever it sits:
 * ADMIN_PASSWORD_PROD, pw, auth, dbPass, x-api-key, tokenTtl. Strict on
 * purpose: a wrong hold costs one file, a wrong pass leaks a credential.
 */
const SECRET_WORDS = new Set(['password', 'passwords', 'passwd', 'passphrase', 'pwd', 'pw', 'pass', 'secret', 'secrets', 'token', 'credential', 'credentials', 'auth', 'dsn', 'cookie', 'cookies', 'jwt', 'apikey', 'privatekey', 'secretkey', 'accesskey', 'signingkey', 'encryptionkey', 'masterkey', 'servicekey', 'authkey']);
const SECRET_PAIRS = new Set(['apikey', 'privatekey', 'secretkey', 'accesskey', 'signingkey', 'encryptionkey', 'masterkey', 'servicekey', 'authkey', 'clientsecret']);
const RUN_TOGETHER = /password|passwd|passphrase|secret|token|apikey|privatekey|secretkey|accesskey|credential/;
/** The words of a name, split at camelCase, digits and any separator. */
const nameWords = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
function isSecretName(name) {
  const w = nameWords(name);
  for (let i = 0; i < w.length; i += 1) {
    if (SECRET_WORDS.has(w[i])) return true;
    if (i && SECRET_PAIRS.has(w[i - 1] + w[i])) return true;
  }
  return RUN_TOGETHER.test(w.join(''));
}
/** A name whose secret word is a password: a number there is a PIN, not a count. */
const isPasswordName = (name) => nameWords(name).some((x) => /^(?:password|passwd|passphrase|pwd|pw|pass|secret)$/.test(x));

/**
 * The ONLY values a secret name may hold, each as the WHOLE value: empty, a
 * stand-in, a number, true/false/null, a type keyword, or one bare reference
 * to the environment. Anything else, including code around a literal, holds.
 */
const PLACEHOLDER_VALUE = /^(?:|<[^<>]*>|\[[^[\]]*\]|\$\{[^{}]*\}|\$\{\{[^{}]*\}\}|\{\{[^{}]*\}\}|%\([^)]*\)s|x+|X+|\*+|•+|\.{3}|your[-_ ][\w -]*|(?:example|placeholder|redacted|changeme)[\w-]*|[\w-]{0,16}\.{3})$/i;
const LITERAL_WORD = /^(?:true|false|null|undefined|none|nil)$/i;
const TYPE_VALUE = /^(?:string|number|boolean|bigint|unknown|any|never|object|void|null|undefined)(?:\[\])?(?:\s*\|\s*(?:string|number|boolean|bigint|unknown|any|never|object|void|null|undefined)(?:\[\])?)*$/;
const ENV_REF = /^(?:process\.env\.[A-Z_][A-Z0-9_]*|process\.env\[\s*['"][A-Z_][A-Z0-9_]*['"]\s*\]|import\.meta\.env\.[A-Z_][A-Z0-9_]*|Deno\.env\.get\(\s*['"][A-Z_][A-Z0-9_]*['"]\s*\)|os\.environ\[\s*['"][A-Z_][A-Z0-9_]*['"]\s*\]|os\.getenv\(\s*['"][A-Z_][A-Z0-9_]*['"]\s*\)|env\(\s*['"][A-Z_][A-Z0-9_]*['"]\s*\)|\$[A-Z_][A-Z0-9_]*|\$\{[A-Z_][A-Z0-9_]*\})$/;

function valueIsWaived(name, raw, quoted) {
  const v = quoted ? raw.trim() : raw.trim().replace(/[,;]$/, '').trim();
  if (PLACEHOLDER_VALUE.test(v)) return true;
  if (quoted) return /^\$\(\s*doppler\s+secrets\s+get\s+[A-Z_][A-Z0-9_]*(?:\s+--plain)?\s*\)$/.test(v);
  if (LITERAL_WORD.test(v) || TYPE_VALUE.test(v) || ENV_REF.test(v)) return true;
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return !isPasswordName(name);
  return false;
}

/** Reads the value that starts at i: a quoted literal, or the rest of the line. */
function readValue(text, i) {
  const q = text[i];
  if (q === '"' || q === "'" || q === '`') {
    let j = i + 1;
    let v = '';
    const cap = Math.min(text.length, i + 4000);
    while (j < cap && text[j] !== q) {
      if (q !== '`' && text[j] === '\n') return { quoted: true, value: v, open: true };
      if (text[j] === '\\' && j + 1 < cap) { v += text[j + 1]; j += 2; continue; }
      v += text[j];
      j += 1;
    }
    return { quoted: true, template: q === '`', value: v, open: j >= cap };
  }
  const end = text.indexOf('\n', i);
  let v = text.slice(i, end < 0 ? text.length : end);
  v = v.replace(/\s+(?:#|\/\/|--)\s.*$/, '').trim();
  if (v) return { quoted: false, value: v };
  // Nothing after the binder: the value is on the next line that has one.
  const rest = end < 0 ? '' : text.slice(end + 1);
  const m = /^[ \t]*\S/m.exec(rest);
  if (!m) return { quoted: false, value: '' };
  const at = end + 1 + m.index + m[0].length - 1;
  const next = readValue(text, at);
  return { ...next, nextLine: true };
}

// A name, an optional closing quote, an optional ?, then a binder: =, :, :=,
// or => when a quoted literal follows (Postgres named notation, not an arrow).
const ASSIGN = /(?<![\w$])(["'`]?)([A-Za-z_$][\w$.-]*)\1[ \t]*\??[ \t]*(?:=>(?=[ \t]*['"])|:=|=(?![=>])|:(?![:=]))[ \t]*/g;

function assignmentHits(text) {
  let n = 0;
  for (const m of text.matchAll(ASSIGN)) {
    if (!isSecretName(m[2])) continue;
    const r = readValue(text, m.index + m[0].length);
    // A declaration whose whole right side is one identifier or member chain is a
    // reference to another binding, never a literal: const authHandler = createClient;
    if (!r.quoted && !r.nextLine) {
      const ls = text.lastIndexOf('\n', m.index) + 1;
      const le = text.indexOf('\n', m.index);
      const line = text.slice(ls, le < 0 ? text.length : le);
      if (/^\s*(?:\d+: )?\s*(?:(?:export\s+)?(?:const|let|var)\s+[\w$]+|[\w$]+(?:\.[\w$]+)+)\s*=\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*;\s*$/.test(line)) continue;
    }
    if (!r.quoted && !r.nextLine && r.value === '') continue;
    if (valueIsWaived(m[2], r.value, r.quoted)) continue;
    n += 1;
  }
  return n ? [['assigned-secret', n]] : [];
}

/**
 * A secret name carried as data, then its value: {"name": "DB_PASSWORD",
 * "value": "..."}, k8s `- name: X` / `value: ...`, terraform `variable "x" {
 * default = "..." }`, setdefault("X", "..."), Dockerfile `ENV X value`.
 */
const NAMED = /(?:(["'])([A-Za-z_][\w.-]{1,80})\1|\bname:[ \t]*([A-Za-z_][\w.-]{1,80})[ \t]*$)/gm;
const VALUE_KEY = /^[\s\S]{0,200}?\b(?:value|default|defaultValue|val)\b["']?[ \t]*(?:=(?![=>])|:(?![:=]))[ \t]*/;
function namedValueHits(text) {
  let n = 0;
  for (const m of text.matchAll(NAMED)) {
    const name = m[2] || m[3];
    if (!isSecretName(name) || !/[A-Za-z]/.test(name)) continue;
    const after = m.index + m[0].length;
    const tail = text.slice(after, after + 260);
    // A call's first two arguments: setdefault('X', '...'), headers.set('x-api-key', '...').
    const firstArg = /\(\s*$/.test(text.slice(Math.max(0, m.index - 40), m.index));
    const pair = firstArg ? /^[ \t]*,[ \t]*(?=['"])/.exec(tail) : null;
    let at = -1;
    if (pair) at = after + pair[0].length;
    else {
      const vk = VALUE_KEY.exec(tail);
      if (vk && !/[}\]]/.test(vk[0].slice(0, -1).replace(/\$\{[^}]*\}/g, ''))) at = after + vk[0].length;
    }
    if (at < 0) continue;
    const r = readValue(text, at);
    if (!r.value && !r.quoted) continue;
    if (valueIsWaived(name, r.value, r.quoted)) continue;
    n += 1;
  }
  for (const m of text.matchAll(/^(?:\d+: )?[ \t]*(?:ENV|ARG|setx|set)[ \t]+([A-Za-z_]\w*)[ \t]+(\S[^\n]*)$/gim)) {
    if (isSecretName(m[1]) && !valueIsWaived(m[1], m[2], false)) n += 1;
  }
  return n ? [['named-secret', n]] : [];
}

/** Command-line credentials: curl -u user:pass, mysql -p<pass>, sshpass -p, jwt.sign(x, '...'). */
const CLI_CREDENTIAL = [
  /(?:^|[\s'"])(?:-u|--user)[ \t=]*['"]?[^\s:'"$]+:(?!\$\{?[A-Z_])[^\s'"]+/g,
  /\b(?:mysql|mysqldump|mysqladmin|sshpass)\b[^\n]*?\s-p(?!\s|\$)\S+/g,
  /\bsign\s*\(\s*[^,()]+(?:\([^()]*\))?\s*,\s*['"`][^'"`]{4,}['"`]/g,
];
function cliHits(text) {
  let n = 0;
  for (const re of CLI_CREDENTIAL) n += [...text.matchAll(re)].length;
  return n ? [['cli-credential', n]] : [];
}

/**
 * A literal compared against something on a line that names a secret:
 * `if (req.headers.get('x-cron-key') !== '...')`. A plain lowercase word or
 * kebab value ('bearer', 'same-origin') is a mode, not a key.
 */
const COMPARED = /(?:[!=]==?\s*(['"`])([^'"`\n]{8,})\1|(['"`])([^'"`\n]{8,})\3\s*[!=]==?)/g;
const COMPARE_LINE_WORD = /key|token|secret|passw|pwd|auth|credential|signature|cookie/i;
function comparedHits(text) {
  let n = 0;
  for (const line of text.split('\n')) {
    if (!COMPARE_LINE_WORD.test(line)) continue;
    for (const m of line.matchAll(COMPARED)) {
      const v = m[2] || m[4];
      if (/^[a-z]+(?:[-_ ][a-z]+)*$/.test(v) || PLACEHOLDER_VALUE.test(v)) continue;
      n += 1;
    }
  }
  return n ? [['compared-secret', n]] : [];
}

function urlHits(text) {
  let n = 0;
  for (const m of text.matchAll(URL_USERINFO)) {
    if (m[1].toLowerCase() === 'git') continue;
    n += 1;
  }
  if (!n) for (const _ of text.matchAll(URL_USER_PASS)) n += 1;
  return n ? [['url-credentials', n]] : [];
}

/**
 * A netrc password: a line holding `password <word>` with machine, login or
 * default on the same line or one of the two lines before it. Prose is not
 * waived: a sentence near a login word holds the file.
 */
function netrcHits(text) {
  let n = 0;
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (!/\bpassword[ \t]+(?![=:(])\S/.test(line)) return;
    const near = lines.slice(Math.max(0, i - 2), i + 1).join('\n');
    if (/\b(?:machine|login|default)[ \t]+\S/.test(near)) n += 1;
  });
  return n ? [['netrc', n]] : [];
}

function blockHits(text, flat = false) {
  const hits = [];
  const real = C.checkSecrets('payload', text);
  if (real.length) hits.push(['live-format-credential', real.length]);
  for (const [rule, re] of KEY_FORMATS) {
    const n = [...text.matchAll(re)].length;
    if (n) hits.push([rule, n]);
  }
  let sql = 0;
  for (const re of SQL_PASSWORD) sql += [...text.matchAll(re)].filter((m) => !/'(?:x+|\*+|<[^>]*>)'$/i.test(m[0])).length;
  if (sql) hits.push(['sql-password', sql]);
  // The flattened copy strips quotes and brackets to join a key cut across
  // lines, so only the rules that do not read quoting run on it.
  if (!flat) hits.push(...assignmentHits(text), ...namedValueHits(text), ...netrcHits(text));
  if (!flat) hits.push(...comparedHits(text));
  hits.push(...cliHits(text), ...urlHits(text), ...labelledRandomHits(text));
  return hits;
}

// A secret word, then within 60 characters a run that looks random: prose such
// as "the deploy token is <key>" carries no assignment and no known prefix.
const SECRET_WORD = /token|secret|passw|pwd|api[\s_-]?key|private[\s_-]?key|access[\s_-]?key|credential|bearer|\bpat\b|\bauth\b/i;

function labelledRandomHits(text) {
  let n = 0;
  for (const m of text.matchAll(ENTROPY_RUN)) {
    if (!isHighEntropy(m[0])) continue;
    const before = text.slice(Math.max(0, m.index - 60), m.index);
    if (SECRET_WORD.test(before) || SECRET_WORD.test(m[0])) n += 1;
  }
  return n ? [['labelled-random', n]] : [];
}

const REDACT_RULES = [
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ['ipv4', /\b(?!127\.0\.0\.1\b)(?!0\.0\.0\.0\b)(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g],
  ['phone', /(?<![\w.])\+\d{1,3}[\s-]?\(?\d{2,4}\)?(?:[\s-]?\d{2,4}){2,4}(?![\w.])/g],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi],
];
const HIGH_ENTROPY = '[REDACTED-HIGH-ENTROPY]';
const ENTROPY_RUN = /[A-Za-z0-9+/_=-]{24,}/g;
const BASE64_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;

/** Each line without a leading comment mark, then without quotes, commas and brackets: joins a key cut into commented or quoted lines. */
function flatten(text) {
  return text.split('\n').map((l) => l.replace(/^\s*(?:\/\/+|#+|\/?\*+\/?)\s?/, '').replace(/['"`,[\]{}()]/g, '').trim()).join('\n');
}

/** A base64 run decoded, when it decodes to mostly printable text. */
function decodeRun(run) {
  const buf = Buffer.from(run, 'base64');
  if (buf.length < 24) return null;
  let printable = 0;
  for (const b of buf) if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127)) printable += 1;
  return printable / buf.length >= 0.9 ? buf.toString('latin1') : null;
}

function entropy(s) {
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) || 0) + 1);
  let h = 0;
  for (const n of counts.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}

const charClass = (ch) => (/[a-z]/.test(ch) ? 0 : /[A-Z]/.test(ch) ? 1 : /\d/.test(ch) ? 2 : 3);

/** How often the class (lower, upper, digit, symbol) changes from one character to the next. Words and paths change rarely, random keys often. */
function switchRate(s) {
  let n = 0;
  for (let i = 1; i < s.length; i += 1) if (charClass(s[i]) !== charClass(s[i - 1])) n += 1;
  return n / (s.length - 1);
}

/**
 * A path or an identifier: words of four or more letters cover 35 percent of
 * the run and it holds two separators, or they cover 60 percent in three or
 * more words. Measured on 100,000 random keys per length (24 to 64, base64 and
 * base64url), at most 0.5 percent pass as wordy.
 */
function isWordy(run) {
  const words = run.match(/[A-Z]?[a-z]{4,}/g) || [];
  const share = words.reduce((n, w) => n + w.length, 0) / run.length;
  const seps = (run.match(/[/_.=-]/g) || []).length;
  return (share >= 0.35 && seps >= 2) || (share >= 0.6 && words.length >= 3);
}

/**
 * What is left of a run once its words (three or more letters, at least one
 * outside a to f) and separators are removed. A random key glued to a path or
 * a name keeps most of its characters here, an ordinary name keeps few.
 */
function isRandomResidue(run) {
  const rest = run.replace(/[A-Z]?[a-z]{3,}/g, (w) => (/[g-z]/i.test(w) ? '' : w)).replace(/[/_.=-]/g, '');
  if (/^[0-9a-fA-F]+$/.test(rest)) return rest.length >= 20 && entropy(rest) >= 3.0;
  return rest.length >= 12 && /[A-Za-z]/.test(rest) && /\d/.test(rest) && entropy(rest) >= 3.3 && switchRate(rest) >= 0.4;
}

/**
 * A run that looks random: hex of 32 or more at 3.0 bits per character, or a
 * run holding letters and digits, not wordy, at 4.0 bits per character whose
 * character class changes on at least 40 percent of its steps, or a run whose
 * residue looks random. Runs are never split on a slash, so an import path is
 * judged whole.
 */
function isHighEntropy(run) {
  if (/^[0-9a-fA-F]+$/.test(run)) return run.length >= 32 && entropy(run) >= 3.0;
  if (/[A-Za-z]/.test(run) && /\d/.test(run) && !isWordy(run) && entropy(run) >= 4.0 && switchRate(run) >= 0.4) return true;
  return isRandomResidue(run);
}

/**
 * Returns { blocked: [{rule, count}], redacted: [{rule, count}], text }. Never
 * returns a match. Block rules read the raw text, a flattened copy, and every
 * long base64 run decoded, all before any redaction.
 */
function scanOutbound(text) {
  // Fail closed: a scan that throws, or input that is not a string, blocks.
  try {
    if (typeof text !== 'string') return { blocked: [{ rule: 'not-text', count: 1 }], redacted: [], text: '' };
    return scanText(text);
  } catch {
    return { blocked: [{ rule: 'scan-error', count: 1 }], redacted: [], text: '' };
  }
}

function scanText(text) {
  const found = new Map();
  const add = (hits) => { for (const [rule, n] of hits) found.set(rule, Math.max(found.get(rule) || 0, n)); };
  add(blockHits(text));
  add(blockHits(flatten(text), true));
  for (const m of text.matchAll(BASE64_RUN)) {
    const decoded = decodeRun(m[0]);
    if (decoded) { add(blockHits(decoded)); add(blockHits(flatten(decoded), true)); }
  }
  const blocked = [...found].map(([rule, count]) => ({ rule, count }));
  const redacted = [];
  let out = text;
  for (const [rule, re] of REDACT_RULES) {
    let n = 0;
    out = out.replace(re, () => { n += 1; return `[redacted-${rule}]`; });
    if (n) redacted.push({ rule, count: n });
  }
  let e = 0;
  out = out.replace(ENTROPY_RUN, (m) => (isHighEntropy(m) ? (e += 1, HIGH_ENTROPY) : m));
  if (e) redacted.push({ rule: 'high-entropy', count: e });
  // The text that would leave is scanned again after every transform. Redaction
  // can join two halves of a key, so a hit here blocks like any other.
  const after = blockHits(out);
  if (after.length && !blocked.length) blocked.push({ rule: 'after-redaction', count: after.reduce((n, [, c]) => n + c, 0) });
  return { blocked, redacted, text: blocked.length ? '' : out };
}

// ------------------------------------------------------------ redact by default

/*
 * What leaves the machine is code with every literal taken out. A source file
 * is lexed, and every string, template text, comment, regex body and number of
 * six or more digits becomes a marker, unless it is one of a few shapes that
 * cannot carry a value: a route path, a plain URL, a module name, a word from a
 * closed vocabulary, or a lowercase key in a position that names a key (the
 * first argument of .get, .eq, .from, an object key, a member index, a SQL
 * setting name or JSON key). A lexer that ends in a state it cannot close holds
 * the file. Only .js, .ts (and their c/m forms) and .sql are read: every other
 * type is held by type and never read for a model. JS and TS are read by the
 * TypeScript parser, and a file holding JSX is held.
 */
const MARK = { str: '<str>', num: '<num>', re: '<re>', comment: '<comment>' };
const CODE_KIND = [[/\.[cm]?[jt]s$/i, 'js'], [/\.sql$/i, 'sql']];
function codeKind(rel) {
  for (const [re, k] of CODE_KIND) if (re.test(String(rel))) return k;
  return null;
}
/** The label a non-code file is held under: its extension, env, lockfile or none. */
function heldType(rel) {
  const base = String(rel).split('/').pop().toLowerCase();
  if (LOCKFILE.test(base)) return 'lockfile';
  if (/^\.env/.test(base)) return 'env';
  const m = /\.([a-z0-9]+)$/.exec(base);
  return m ? m[1] : 'none';
}

const VOCAB = new Set([
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS',
  'string', 'number', 'boolean', 'object', 'function', 'undefined', 'bigint', 'symbol',
  'admin', 'owner', 'member', 'user', 'users', 'editor', 'viewer', 'guest', 'anon', 'authenticated', 'service_role', 'moderator', 'staff', 'superadmin',
  'true', 'false', 'null', 'none', 'all', 'any', 'public', 'private',
  'use client', 'use server', 'use strict',
  'utf8', 'utf-8', 'hex', 'base64', 'base64url', 'binary', 'ascii', 'latin1', 'ucs2', 'utf16le',
  'sha1', 'sha256', 'sha384', 'sha512', 'md5', 'SHA-1', 'SHA-256', 'SHA-384', 'SHA-512', 'HMAC', 'HS256', 'HS384', 'HS512', 'RS256', 'ES256', 'EdDSA', 'aes-256-gcm', 'aes-256-cbc',
  'application/json', 'text/plain', 'text/html', 'text/csv', 'application/x-www-form-urlencoded', 'multipart/form-data',
  'Content-Type', 'Authorization', 'Accept', 'Cache-Control', 'Cookie', 'Set-Cookie', 'Location', 'Origin', 'Referer', 'User-Agent',
  'Bearer', 'Basic', 'Token',
  'ok', 'error', 'success', 'failed', 'pending', 'active', 'inactive', 'paid', 'unpaid', 'canceled', 'cancelled', 'draft', 'published',
  'unauthorized', 'forbidden', 'not_found',
  'no-store', 'no-cache', 'same-origin', 'include', 'omit', 'cors', 'json', 'text', 'blob', 'arraybuffer', 'asc', 'desc',
]);
/*
 * No exemption for plain words. A shape cannot tell a word from a passphrase
 * made of words, so a string is shown only as a vocabulary value, or as a path,
 * URL or module specifier whose every part outside a fixed vocabulary is masked.
 * The vocabularies are framework and vendor words, never read from a target.
 */
const SEG_VOCAB = new Set([
  'app', 'api', 'pages', 'src', 'lib', 'libs', 'components', 'component', 'ui', 'hooks', 'utils', 'util', 'helpers', 'server', 'client',
  'services', 'service', 'actions', 'action', 'middleware', 'proxy', 'route', 'routes', 'page', 'layout', 'loading', 'error', 'not-found',
  'template', 'default', 'global-error', 'opengraph-image', 'icon', 'sitemap', 'robots', 'manifest', 'supabase', 'migrations', 'functions',
  'function', 'edge', 'config', 'configs', 'types', 'type', 'auth', 'admin', 'webhook', 'webhooks', 'cron', 'crons', 'jobs', 'job', 'health',
  'login', 'logout', 'signin', 'signup', 'sign-in', 'sign-up', 'sign-out', 'register', 'callback', 'oauth', 'session', 'sessions', 'users',
  'user', 'me', 'profile', 'profiles', 'account', 'accounts', 'settings', 'billing', 'checkout', 'payments', 'payment', 'subscribe',
  'subscription', 'subscriptions', 'stripe', 'invoices', 'orders', 'order', 'products', 'product', 'cart', 'dashboard', 'public', 'static',
  'assets', 'styles', 'db', 'database', 'models', 'model', 'schema', 'schemas', 'tests', 'test', '__tests__', 'spec', 'scripts', 'index',
  'main', 'handler', 'handlers', 'next', 'vite', 'tailwind', 'postcss', 'eslint', 'tsconfig', 'upload', 'uploads', 'download', 'files',
  'file', 'images', 'image', 'media', 'search', 'posts', 'post', 'comments', 'comment', 'blog', 'docs', 'events', 'event', 'notifications',
  'email', 'emails', 'mail', 'send', 'invite', 'invites', 'team', 'teams', 'org', 'orgs', 'members', 'member', 'projects', 'project',
  'tasks', 'task', 'items', 'item', 'data', 'export', 'import', 'reset', 'verify', 'password', 'token', 'tokens', 'refresh', 'keys', 'key',
  'status', 'ping', 'version', 'internal', 'integrations', 'analytics', 'stats', 'metrics', 'report', 'reports', 'chat', 'messages',
  'message', 'ai', 'generate', 'preview', 'share', 'sync', 'queue', 'worker', 'workers', 'trpc', 'graphql', 'og', 'feed', 'rss', 'home',
  'about', 'contact', 'pricing', 'terms', 'privacy', 'help', 'support', 'onboarding', 'edit', 'new', 'create', 'update', 'delete', 'list',
  'history', 'logs', 'audit', 'permissions', 'roles', 'role', 'policies', 'storage', 'bucket', 'realtime', 'channel', 'otp', 'mfa',
  'confirm', 'cache', 'revalidate', 'draft', 'redirect', 'go', 'link', 'links', 'out', 'next.config', 'middleware.config',
]);
const PARAM_VOCAB = new Set(['id', 'ids', 'slug', 'slugs', 'uuid', 'userId', 'user_id', 'orgId', 'org_id', 'teamId', 'team_id', 'projectId',
  'project_id', 'postId', 'post_id', 'path', 'rest', 'all', 'lang', 'locale', 'page', 'token', 'code', 'name', 'type', 'handle', 'username']);
const HOST_VOCAB = new Set(['api', 'www', 'app', 'auth', 'cdn', 'static', 'assets', 'admin', 'dashboard', 'docs', 'status', 'mail', 'smtp',
  'login', 'accounts', 'oauth', 'graph', 'hooks', 'storage', 'files', 'images', 'media', 'eu', 'us', 'dev', 'staging', 'sandbox', 'test',
  'connect', 'checkout', 'billing', 'events', 'analytics', 'realtime', 'db', 'rest', 'gateway', 'localhost',
  'supabase', 'vercel', 'stripe', 'github', 'githubusercontent', 'google', 'googleapis', 'gstatic', 'openai', 'anthropic', 'resend',
  'sendgrid', 'twilio', 'slack', 'discord', 'cloudflare', 'amazonaws', 'firebaseio', 'sentry', 'posthog', 'upstash', 'spotify', 'facebook',
  'instagram', 'linkedin', 'youtube', 'tiktok', 'apple', 'microsoft', 'example', 'netlify', 'clerk', 'auth0', 'paypal', 'shopify',
  'mailgun', 'postmark', 'jsdelivr', 'unpkg', 'w3', 'npmjs']);
const TLDS = new Set(['com', 'org', 'net', 'io', 'dev', 'app', 'co', 'ai', 'so', 'sh', 'me', 'uk', 'de', 'eu', 'ro', 'fr', 'nl', 'es',
  'it', 'ca', 'au', 'jp', 'edu', 'gov', 'info', 'cloud', 'xyz', 'local', 'test', 'internal']);
const PACKAGES = new Set([
  'next', 'react', 'react-dom', 'zod', 'stripe', '@supabase/supabase-js', '@supabase/ssr', '@supabase/auth-helpers-nextjs', '@vercel/og',
  '@vercel/analytics', '@vercel/kv', '@vercel/blob', '@vercel/postgres', 'openai', '@anthropic-ai/sdk', 'resend', 'nodemailer',
  'jsonwebtoken', 'jose', 'bcrypt', 'bcryptjs', 'uuid', 'nanoid', 'axios', 'node-fetch', 'express', 'cors', 'helmet', 'cookie',
  'cookies-next', 'next-auth', 'lucide-react', 'clsx', 'tailwind-merge', 'date-fns', 'dayjs', 'lodash', 'pg', 'postgres', 'mysql2',
  'mongoose', 'mongodb', '@prisma/client', 'drizzle-orm', '@upstash/redis', '@upstash/ratelimit', 'ioredis', 'redis', 'firebase',
  'firebase-admin', 'googleapis', '@aws-sdk/client-s3', 'svix', 'twilio', '@sendgrid/mail', '@sentry/nextjs', 'posthog-js', 'posthog-node',
  'sharp', 'formidable', 'multer', 'busboy', '@tanstack/react-query', 'swr', 'server-only', 'client-only', 'next-intl', 'sonner',
  'framer-motion', 'motion', '@clerk/nextjs', '@trpc/server', '@trpc/client', 'superjson', 'ws', 'ai', '@ai-sdk/openai',
  '@ai-sdk/anthropic', '@stripe/stripe-js', 'react-hook-form', '@hookform/resolvers', 'ms', 'qs', 'cheerio', 'dotenv', 'yaml',
  'papaparse', 'pdf-lib', '@react-email/components',
]);
const BUILTINS = new Set(require('module').builtinModules.filter((m) => !m.startsWith('_')));
const SHOWN_EXT = /(?:\.d)?\.(?:[cm]?[jt]sx?|sql|json|md|ya?ml|toml|css|html|txt)$/;
/** One path segment a model may read: a vocabulary word (with an extension), a (group), a version, a known [param] or :param, * or a dot. */
function segKnown(g) {
  if (g === '*' || g === '.' || g === '..' || /^v\d{1,2}$/.test(g)) return true;
  const grp = /^\(([a-z-]+)\)$/.exec(g);
  if (grp) return SEG_VOCAB.has(grp[1]);
  const prm = /^\[{1,2}(?:\.{3})?([A-Za-z_]+)\]{1,2}((?:\.[a-z]{1,4}){0,2})$/.exec(g);
  if (prm) return PARAM_VOCAB.has(prm[1]) && (!prm[2] || SHOWN_EXT.test(prm[2]));
  const col = /^:([A-Za-z_]+)$/.exec(g);
  if (col) return PARAM_VOCAB.has(col[1]);
  const ext = SHOWN_EXT.exec(g);
  const stem = (ext ? g.slice(0, ext.index) : g).replace(/^_/, '');
  return SEG_VOCAB.has(stem);
}
/** A segment as shown: itself when known, else <seg> keeping a known extension. */
function shownSeg(g) {
  if (g.length <= 64 && segKnown(g)) return g;
  const ext = SHOWN_EXT.exec(g);
  return ext && ext.index > 0 ? `<seg>${ext[0]}` : '<seg>';
}
/** A route path shown segment by segment: '/api/users/[id]' stays, '/api/<seg>' hides the rest. */
function shownRoute(s) {
  if (s[0] !== '/' || s.length > 200 || /[\r\n]/.test(s)) return false;
  const segs = s.slice(1).split('/');
  if (segs.length > 12) return false;
  return `/${segs.map((g) => (g === '' ? g : shownSeg(g))).join('/')}`;
}
/** http(s) or ws(s) with no user, query or fragment. Unknown host labels show as <host>, an IP as <ip>, unknown segments as <seg>. */
function shownUrl(s) {
  const m = /^((?:https?|wss?):\/\/)([a-z0-9.-]+)(:\d{2,5})?(\/[^\s?#@]*)?$/.exec(s);
  if (!m || s.length > 200) return false;
  const labels = m[2].split('.');
  const ip = labels.length === 4 && labels.every((l) => /^\d{1,3}$/.test(l));
  const host = ip ? '<ip>' : labels.map((l, k) => ((k > 0 && k === labels.length - 1 && TLDS.has(l)) || HOST_VOCAB.has(l) ? l : '<host>')).join('.');
  const route = m[4] ? shownRoute(m[4]) : '';
  return route === false ? false : m[1] + host + (m[3] || '') + route;
}
/** A string as a model may read it: a vocabulary value, or a path or URL with unknown parts masked. Else false. */
function shownLiteral(raw) {
  if (raw === '' || VOCAB.has(raw) || VOCAB.has(raw.trim())) return raw;
  if (raw[0] === '/') return shownRoute(raw);
  return shownUrl(raw);
}
const nl = (s) => s.replace(/[^\n]/g, '');
const MODULE_SPEC = /^(?:(?:node:)?(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9._@-]+)*|\.{1,2}(?:\/[A-Za-z0-9._@()[\]-]+)*\/?|@\/[A-Za-z0-9._@()[\]/-]+)$/;
/** A module specifier as shown: a known package or builtin by name, else <pkg>, and every later segment through shownSeg. */
function shownSpec(raw) {
  if (raw.length > 160 || !MODULE_SPEC.test(raw)) return false;
  if (raw[0] === '.' || raw.startsWith('@/')) return raw.split('/').map((g, k) => (k === 0 || g === '' ? g : shownSeg(g))).join('/');
  const m = /^(node:)?((?:@[^/]+\/)?[^/]+)((?:\/.*)?)$/.exec(raw);
  if (!m) return false;
  const known = m[1] ? BUILTINS.has(m[2]) : PACKAGES.has(m[2]) || BUILTINS.has(m[2]);
  return (known ? (m[1] || '') + m[2] : '<pkg>') + m[3].split('/').map((g, k) => (k === 0 ? '' : shownSeg(g))).join('/');
}
const SQL_SET_WORDS = new Set(['default', 'local', 'on', 'off', 'true', 'false', 'null', 'public']);

/** A JS string literal as shown: a vocabulary value, a masked path or URL, a masked module specifier, else false. */
function keepJs(ts, node, raw) {
  const lit = shownLiteral(raw);
  if (lit !== false) return lit;
  const p = node.parent;
  if (!p) return false;
  const spec = ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === node)
    || ts.isExternalModuleReference(p)
    || (ts.isLiteralTypeNode(p) && p.parent && ts.isImportTypeNode(p.parent))
    || (ts.isCallExpression(p) && p.arguments[0] === node && ((ts.isIdentifier(p.expression) && p.expression.text === 'require') || p.expression.kind === ts.SyntaxKind.ImportKeyword));
  return spec ? shownSpec(raw) : false;
}

/** A file path as a model sees it: each segment through shownSeg. */
function shownPath(rel) {
  return String(rel).split('/').map(shownSeg).join('/');
}

/** A name made of fragments: from 6 characters with runs under 2 on average (nW8zB3q), from 12 under 2.5 (Tq7vR2mK9pLx4nW8). */
function randomName(name) {
  const bare = name.replace(/^#/, '');
  if (bare.length < 6) return false;
  const runs = bare.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])|\d+/g) || [];
  if (!runs.length) return false;
  const avg = bare.replace(/[_$]/g, '').length / runs.length;
  return avg < 2 || (bare.length >= 12 && avg < 2.5);
}

/*
 * JS and TS are read by the TypeScript parser, never by a hand lexer: whether a
 * slash starts a regex, a < starts JSX or a backtick a template is the parser's
 * call. It is loaded from a place the operator controls: the RED_BLUE_TYPESCRIPT
 * path, else this script's own module resolution. Never from a target, whose
 * node_modules would run its code in the process that holds the provider key.
 * When it is absent, every JS and TS file is held.
 */
let tsLoaded = null;
function typescript() {
  if (tsLoaded) return tsLoaded.ts;
  let ts = null;
  try {
    const where = process.env.RED_BLUE_TYPESCRIPT ? path.resolve(process.env.RED_BLUE_TYPESCRIPT) : require.resolve('typescript', { paths: [__dirname] });
    const m = require(where);
    if (m && typeof m.createSourceFile === 'function' && /^[5-9]\./.test(String(m.version))) ts = m;
  } catch {
    ts = null;
  }
  tsLoaded = { ts };
  return ts;
}

/**
 * Reads JS or TS with the parser and rebuilds it from its tokens. Only keywords,
 * punctuation and names are written as they are; every string, template text,
 * number of six or more digits and regex body becomes a marker, every comment
 * and anything else between tokens becomes a comment marker, and any other
 * token kind becomes <tok>. A file that does not parse cleanly, holds JSX or an
 * HTML-style comment is held. Returns { text, counts } or { error }.
 */

function lexJs(src, rel = 'file.ts') {
  const ts = typescript();
  if (!ts) return { error: 'no parser' };
  const K = ts.SyntaxKind;
  const kind = /\.[cm]?ts$/i.test(rel) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(String(rel).split('/').pop() || 'file.ts', src, ts.ScriptTarget.Latest, true, kind);
  if (!Array.isArray(sf.parseDiagnostics)) return { error: 'no diagnostics' };
  if (sf.parseDiagnostics.length) return { error: 'does not parse' };
  const leaves = [];
  let jsx = false;
  const walk = (n) => {
    if (n.kind >= K.FirstJSDocNode && n.kind <= K.LastJSDocNode) return;
    if (/^Jsx/.test(K[n.kind] || '')) jsx = true;
    const ch = n.getChildren(sf);
    if (!ch.length) { if (n.end > n.getStart(sf)) leaves.push(n); return; }
    for (const c of ch) walk(c);
  };
  walk(sf);
  if (jsx) return { error: 'jsx' };
  const counts = { strings: 0, kept: 0, comments: 0, numbers: 0, regex: 0, other: 0 };
  const out = [];
  let at = 0;
  const gap = (to) => {
    const g = src.slice(at, to);
    out.push(g.replace(/\S[^\r\n]*/g, () => { counts.comments += 1; return `/* ${MARK.comment} */`; }));
  };
  const text = (inner) => { const v = shownLiteral(inner); if (v === false) return MARK.str + nl(inner); if (inner) counts.kept += 1; return v; };
  for (let k = 0; k < leaves.length; k += 1) {
    const t = leaves[k];
    const start = t.getStart(sf);
    if (start < at) return { error: 'token order' };
    const raw = src.slice(start, t.end);
    const next = leaves[k + 1];
    const adj = (a, b) => b && b.getStart(sf) === a.end;
    // <!-- and a line-leading --> are comments in a script, and the parser reads them as operators.
    if (t.kind === K.LessThanToken && adj(t, next) && next.kind === K.ExclamationToken && adj(next, leaves[k + 2]) && leaves[k + 2].kind === K.MinusMinusToken) return { error: 'html comment' };
    if (t.kind === K.MinusMinusToken && adj(t, next) && next.kind === K.GreaterThanToken && /(?:^|\n)[ \t]*$/.test(src.slice(0, start))) return { error: 'html comment' };
    gap(start);
    at = t.end;
    if (t.kind === K.Identifier || t.kind === K.PrivateIdentifier) {
      out.push(randomName(raw) ? (raw[0] === '#' ? '#<id>' : '<id>') : raw);
    } else if ((t.kind >= K.FirstKeyword && t.kind <= K.LastKeyword) || (t.kind >= K.FirstPunctuation && t.kind <= K.LastPunctuation)) {
      out.push(raw);
    } else if (t.kind === K.StringLiteral) {
      const q = raw[0];
      const inner = raw.slice(1, -1);
      counts.strings += 1;
      const shown = keepJs(ts, t, inner);
      if (shown !== false) { counts.kept += 1; out.push(q + shown + q + nl(inner)); } else out.push(q + MARK.str + q + nl(inner));
    } else if (t.kind === K.NoSubstitutionTemplateLiteral) {
      counts.strings += 1;
      out.push(`\`${text(raw.slice(1, -1))}\``);
    } else if (t.kind === K.TemplateHead) {
      counts.strings += 1;
      out.push(`\`${text(raw.slice(1, -2))}\${`);
    } else if (t.kind === K.TemplateMiddle) {
      counts.strings += 1;
      out.push(`}${text(raw.slice(1, -2))}\${`);
    } else if (t.kind === K.TemplateTail) {
      counts.strings += 1;
      out.push(`}${text(raw.slice(1, -1))}\``);
    } else if (t.kind === K.NumericLiteral || t.kind === K.BigIntLiteral) {
      // Every number is <num>, whatever its size or base: a key spelled as numbers has no syntactic bound.
      out.push(MARK.num);
      counts.numbers += 1;
    } else if (t.kind === K.RegularExpressionLiteral) {
      counts.regex += 1;
      out.push(`/${MARK.re}/${raw.slice(raw.lastIndexOf('/') + 1).replace(/[^a-z]/g, '')}`);
    } else {
      counts.other += 1;
      out.push(`<tok>${nl(raw)}`);
    }
  }
  gap(src.length);
  return { text: out.join(''), counts };
}

/**
 * Is the next token a value of SET name TO / = ? In SET, ALTER ... SET and the SET clause of
 * CREATE FUNCTION or PROCEDURE, and after a comma that follows such a value. Never UPDATE ... SET.
 */
function setValue(stmt) {
  if (!['set', 'alter', 'create'].includes(stmt[0])) return false;
  const n = stmt.length;
  const last = stmt[n - 1];
  if (last === ',') return stmt[n - 2] === '<val>';
  if (last !== 'to' && last !== '=') return false;
  const name = (t) => typeof t === 'string' && /^(?:[a-z_][a-z0-9_$]*|"[^"]*")$/.test(t);
  let k = n - 2;
  if (!name(stmt[k])) return false;
  k -= 1;
  while (stmt[k] === '.' && name(stmt[k - 1])) k -= 2;
  if (stmt[k] === 'local' || stmt[k] === 'session') k -= 1;
  return stmt[k] === 'set';
}

/** Lexes SQL, Postgres dialect. Every dollar-quoted body is a string, and any dialect ambiguity holds the file. */
function lexSql(src) {
  const out = [];
  const sig = [];
  const counts = { strings: 0, kept: 0, comments: 0, numbers: 0, regex: 0 };
  const push = (t, v) => { sig.push({ t, v }); if (sig.length > 8) sig.shift(); };
  const n = src.length;
  let i = 0;
  let stmt = [];
  const fail = (why) => ({ error: why });
  while (i < n) {
    const c = src[i];
    if (/[ \t\r\n\f\v]/.test(c) || (c === '\ufeff' && i === 0)) { out.push(c); i += 1; continue; }
    // Outside strings, comments and bodies, a non-ASCII character (a no-break space, a letter with a diacritic) can split
    // a token one way here and another way in the server: the file is held.
    if (c.charCodeAt(0) > 127) return fail('non-ascii');
    // psql meta-commands (\set, \copy, the \. that ends COPY data) are not SQL.
    if (c === '\\') return fail('backslash');
    // MySQL comments and identifiers: a .sql file in another dialect is held, never read as Postgres.
    if (c === '`' || (c === '/' && src[i + 1] === '*' && src[i + 2] === '!')) return fail('mysql syntax');
    // # opens a comment in MySQL and is an operator in Postgres: a file that uses it reads two ways, so it is held.
    if (c === '#') return fail('mysql syntax');
    if (c === '-' && src[i + 1] === '-') {
      const e = src.indexOf('\n', i);
      out.push(`-- ${MARK.comment}`);
      counts.comments += 1;
      i = e < 0 ? n : e;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      let d = 1;
      let j = i + 2;
      while (j < n && d) {
        if (src[j] === '/' && src[j + 1] === '*') { d += 1; j += 2; } else if (src[j] === '*' && src[j + 1] === '/') { d -= 1; j += 2; } else j += 1;
      }
      if (d) return fail('unterminated comment');
      out.push(`/* ${MARK.comment} */${nl(src.slice(i, j))}`);
      counts.comments += 1;
      i = j;
      continue;
    }
    const pre = /^(?:[eE]|[bBxXnN]|[uU]&)(?=')/.exec(src.slice(i, i + 3));
    if (c === "'" || pre) {
      // E'' strings and any backslash in a string read differently across dialects and settings: the file is held.
      if (pre && /^[eE]$/.test(pre[0])) return fail('escape string');
      const q = i + (pre ? pre[0].length : 0);
      let j = q + 1;
      for (;;) {
        if (j >= n) return fail('unterminated string');
        if (src[j] === '\\') return fail('backslash');
        if (src[j] === "'") { if (src[j + 1] === "'") { j += 2; continue; } break; }
        j += 1;
      }
      const raw = src.slice(q + 1, j);
      const value = setValue(stmt);
      const shown = !pre && !value && shownLiteral(raw);
      counts.strings += 1;
      if (shown !== false) { counts.kept += 1; out.push(`'${shown}'`); } else out.push(`${pre ? pre[0] : ''}'${MARK.str}'${nl(raw)}`);
      push('str', raw);
      stmt.push(value ? '<val>' : '<str>');
      i = j + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      for (;;) {
        if (j >= n) return fail('unterminated identifier');
        if (src[j] === '\\') return fail('backslash');
        if (src[j] === '"') { if (src[j + 1] === '"') { j += 2; continue; } break; }
        j += 1;
      }
      const raw = src.slice(i + 1, j);
      // A double-quoted run is a name in Postgres and a string in MySQL, and SET x = "v" takes it as a value: never shown.
      const value = setValue(stmt);
      counts.strings += 1;
      out.push(`"${MARK.str}"${nl(raw)}`);
      push('id', raw);
      stmt.push(value ? '<val>' : `"${raw.toLowerCase()}"`);
      i = j + 1;
      continue;
    }
    const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 66));
    if (tag && !/[\w$]/.test(src[i - 1] || '')) {
      const close = src.indexOf(tag[0], i + tag[0].length);
      if (close < 0) return fail('unterminated dollar quote');
      const body = src.slice(i + tag[0].length, close);
      // Every dollar-quoted body is opaque, whatever its language: a function or DO body never reaches a model.
      counts.strings += 1;
      out.push(`$${MARK.str}$${nl(body)}$${MARK.str}$`);
      push('str', '');
      stmt.push('<str>');
      i = close + tag[0].length;
      continue;
    }
    // A $ that opens no tag this lexer reads (non-ASCII, over 64 characters) may open one in the server: held.
    if (c === '$' && !/[\w$]/.test(src[i - 1] || '') && !/[0-9]/.test(src[i + 1] || '')) return fail('dollar tag');
    if (/[0-9]/.test(c)) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 200));
      const lit = m[0];
      out.push(MARK.num);
      counts.numbers += 1;
      push('num', lit);
      stmt.push(lit);
      i += lit.length;
      continue;
    }
    const w = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(src.slice(i, i + 200));
    if (w) {
      const word = w[0];
      const lw = word.toLowerCase();
      // A bare value after SET name TO / = in a SET or ALTER statement is a value, not a name.
      // COPY ... FROM stdin is followed by raw data rows, which no lexer can tell from code.
      if (lw === 'stdin' && stmt[0] === 'copy') return fail('copy data');
      const value = setValue(stmt);
      const isValue = value && !SQL_SET_WORDS.has(lw);
      if (isValue) { out.push(`'${MARK.str}'`); counts.strings += 1; } else out.push(randomName(word) ? '<id>' : word);
      push('id', word);
      stmt.push(value ? '<val>' : lw);
      i += word.length;
      continue;
    }
    // An operator ends where -- or /* begins: those start a comment, as in the Postgres lexer.
    let oe = i;
    while (oe < n && oe - i < 8 && /[-+*/<>=~!@%^&|?]/.test(src[oe]) && !(src[oe] === '-' && src[oe + 1] === '-') && !(src[oe] === '/' && src[oe + 1] === '*')) oe += 1;
    const op = oe > i ? [src.slice(i, oe)] : null;
    if (op) { out.push(op[0]); push(op[0] === '=' ? 'p' : 'op', op[0]); stmt.push(op[0]); i += op[0].length; continue; }
    out.push(c);
    push('p', c);
    if (c === ';') stmt = []; else stmt.push(c);
    i += 1;
  }
  return { text: out.join(''), counts };
}

/**
 * The backstop over a redacted payload: key formats, credentials in a URL, a
 * SQL password given as a bare word, a random run near a secret word. The
 * name-based rules are not run here: after redaction no literal is left for a
 * name to hold, only kept shapes that carry no value, and they would hold
 * ordinary code such as token: meta.token.
 */
const PAYLOAD_SQL = SQL_PASSWORD.filter((re) => !/values/.test(re.source));
function payloadHits(text) {
  const hits = [];
  const real = C.checkSecrets('payload', text);
  if (real.length) hits.push(['live-format-credential', real.length]);
  for (const [rule, re] of KEY_FORMATS) {
    const k = [...text.matchAll(re)].length;
    if (k) hits.push([rule, k]);
  }
  let sql = 0;
  for (const re of PAYLOAD_SQL) sql += [...text.matchAll(re)].filter((m) => !/(['"]|\$\$)(?:x+|\*+|<[^<>]*>)\1$/i.test(m[0])).length;
  if (sql) hits.push(['sql-password', sql]);
  hits.push(...urlHits(text), ...labelledRandomHits(text), ...netrcHits(text), ...cliHits(text));
  return hits;
}

/** Scans a payload built from redacted sources: the payload rules, then the redaction rules. Same shape as scanOutbound. */
function scanPayload(text) {
  try {
    if (typeof text !== 'string') return { blocked: [{ rule: 'not-text', count: 1 }], redacted: [], text: '' };
    const found = new Map();
    const add = (hits) => { for (const [rule, k] of hits) found.set(rule, Math.max(found.get(rule) || 0, k)); };
    add(payloadHits(text));
    for (const m of text.matchAll(BASE64_RUN)) {
      const decoded = decodeRun(m[0]);
      if (decoded) add(payloadHits(decoded));
    }
    const blocked = [...found].map(([rule, count]) => ({ rule, count }));
    const redacted = [];
    let out = text;
    for (const [rule, re] of REDACT_RULES) {
      let k = 0;
      out = out.replace(re, () => { k += 1; return `[redacted-${rule}]`; });
      if (k) redacted.push({ rule, count: k });
    }
    let e = 0;
    out = out.replace(ENTROPY_RUN, (m) => (isHighEntropy(m) ? (e += 1, HIGH_ENTROPY) : m));
    if (e) redacted.push({ rule: 'high-entropy', count: e });
    const after = payloadHits(out);
    if (after.length && !blocked.length) blocked.push({ rule: 'after-redaction', count: after.reduce((k, [, c]) => k + c, 0) });
    return { blocked, redacted, text: blocked.length ? '' : out };
  } catch {
    return { blocked: [{ rule: 'scan-error', count: 1 }], redacted: [], text: '' };
  }
}

/**
 * The one door from a source file to anything that leaves: returns
 * { held: null, text, counts } with every literal redacted, or
 * { held: 'type' | 'lexer' | 'shape', reason } and no text.
 */
function redactSource(rel, raw) {
  try {
    const kind = codeKind(rel);
    if (!kind || LOCKFILE.test(String(rel))) return { held: 'type', reason: heldType(rel) };
    if (typeof raw !== 'string') return { held: 'lexer', reason: 'not text' };
    const lexed = kind === 'sql' ? lexSql(raw) : lexJs(raw, String(rel));
    if (lexed.error) return { held: 'lexer', reason: lexed.error };
    if (lexed.text.split('\n').length !== raw.split('\n').length) return { held: 'lexer', reason: 'line count changed' };
    const s = scanPayload(lexed.text);
    if (s.blocked.length) return { held: 'shape', reason: s.blocked.map((b) => b.rule).join(',') };
    return { held: null, text: s.text, counts: { ...lexed.counts, redacted: s.redacted.reduce((k, r) => k + r.count, 0) } };
  } catch {
    return { held: 'lexer', reason: 'lexer error' };
  }
}

// ------------------------------------------------------------ egress

const LOOPBACK = /^(127\.0\.0\.1|localhost)$/i;

/** https, or plain http to this machine only. Returns the URL or throws the given error type. */
// The only hosts anything leaves this machine for, apart from a target's own
// hosts in probe(). A host not listed here is refused, whatever config.json says.
const EGRESS_HOSTS = {
  provider: new Set(['api.z.ai', 'open.bigmodel.cn', 'api.anthropic.com', 'openrouter.ai']),
  intel: new Set(['api.osv.dev', 'www.cisa.gov', 'api.first.org', 'hn.algolia.com']),
};

function egressUrl(raw, what, Err = Error, kind = 'intel') {
  let u;
  try { u = new URL(raw); } catch { throw new Err(`refused: the ${what} URL is not a URL`); }
  if (u.username || u.password) throw new Err(`refused: the ${what} URL carries credentials`);
  if (u.protocol === 'https:' && !LOOPBACK.test(u.hostname) && !(EGRESS_HOSTS[kind] || new Set()).has(u.hostname.toLowerCase())) {
    throw new Err(`refused: ${u.hostname} is not on the ${kind} egress allowlist`);
  }
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && LOOPBACK.test(u.hostname)) return u;
  throw new Err(`refused: the ${what} URL must be https (plain http only to 127.0.0.1 or localhost), not ${u.protocol}//${u.host}`);
}

// ------------------------------------------------------------ providers

function priceOf(p, inTok, outTok) {
  return ((inTok * (p.priceIn || 0)) + (outTok * (p.priceOut || 0))) / 1e6;
}

const finiteAtLeastZero = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const tokenCount = (n) => (finiteAtLeastZero(n) ? n : 0);

/** A provider is priced when both prices are numbers and one is above zero. */
function isPriced(p) {
  return finiteAtLeastZero(p.priceIn) && finiteAtLeastZero(p.priceOut) && (p.priceIn > 0 || p.priceOut > 0);
}

const RESERVED_BODY_KEYS = new Set(['model', 'max_tokens', 'max_completion_tokens', 'n', 'stream', 'system', 'messages']);

function collectLeafText(val, out) {
  if (typeof val === 'string') { out.push(val); return; }
  if (Array.isArray(val)) { for (const x of val) collectLeafText(x, out); return; }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) { out.push(k); collectLeafText(v, out); }
  }
}

function providerExtraBody(p) {
  if (p.extraBody === undefined) return {};
  if (!p.extraBody || typeof p.extraBody !== 'object' || Array.isArray(p.extraBody)) {
    throw new Refused('refused: provider extraBody must be a plain JSON object');
  }
  const out = {};
  for (const [k, v] of Object.entries(p.extraBody)) {
    if (RESERVED_BODY_KEYS.has(k)) throw new Refused(`refused: provider extraBody may not override "${k}"`);
    out[k] = v;
  }
  const leaves = [];
  collectLeafText(out, leaves);
  if (scanOutbound(leaves.join('\n')).blocked.length || scanOutbound(JSON.stringify(out)).blocked.length) {
    throw new OutboundBlocked('refused: provider extraBody failed its outbound scan, so nothing was sent');
  }
  return out;
}

async function callHttp(p, req, key) {
  const anthropic = p.kind === 'anthropic';
  const url = `${p.baseUrl.replace(/\/$/, '')}${anthropic ? '/v1/messages' : '/chat/completions'}`;
  egressUrl(url, 'provider', Refused, 'provider');
  // The prompt is checked once more at the door with the payload backstop: it must be redacted text, and clean.
  if (scanPayload(`${req.system}\n${req.prompt}`).blocked.length) throw new OutboundBlocked('refused: the provider body failed its last scan, so nothing was sent');
  const extra = providerExtraBody(p);
  const body = anthropic
    ? { ...extra, model: p.model, max_tokens: req.maxTokens, system: req.system, messages: [{ role: 'user', content: req.prompt }] }
    : { ...extra, model: p.model, max_tokens: req.maxTokens, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }] };
  const headers = anthropic
    ? { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { 'content-type': 'application/json', authorization: `Bearer ${key}` };
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: netSignal(p.timeoutMs || 600000) });
  } catch (e) { checkDeadline(); throw new Error(`provider unreachable: ${e.name}`); }
  if (res.status >= 300 && res.status < 400) throw new Error(`provider answered a redirect (HTTP ${res.status}), which is not followed`);
  if (!res.ok) throw new Error(`provider answered HTTP ${res.status}`);
  let j;
  try { j = await res.json(); } catch { throw new Error('provider answered without JSON'); }
  const u = j.usage || null;
  if (anthropic) {
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    return { text, usage: u && { input: u.input_tokens, output: u.output_tokens } };
  }
  const text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
  return { text, usage: u && { input: u.prompt_tokens, output: u.completion_tokens } };
}

/** Sum of max(reserve, charge) per call over the last 7 days, from the ledger. */
function weekSpentUsd(now = Date.now()) {
  const per = new Map();
  for (const e of readLedger()) {
    if ((e.kind !== 'reserve' && e.kind !== 'charge') || !e.call) continue;
    if (now - Date.parse(e.ts) > 7 * 86400000) continue;
    per.set(e.call, Math.max(per.get(e.call) || 0, finiteAtLeastZero(e.usd) ? e.usd : 0));
  }
  let sum = 0;
  for (const v of per.values()) sum += v;
  return sum;
}

/**
 * The one door out of this machine to a model. Order matters:
 *   1. Every source the prompt was built from goes through redactSource(), which
 *      lexes it and scans the lexed text. The lexer already replaces strings and
 *      comments with markers, so a secret inside a literal is never sent. Then
 *      the whole outbound text is scanned once more. A secret in either blocks
 *      the send.
 *   2. A dry run stops here and still shows what the scan and budget say.
 *   3. The worst case is reserved: every payload byte as an input token plus
 *      maxOutputTokens. A call that does not fit the run budget or the weekly
 *      ceiling is not made. The reserve line is written before the call.
 *      meta.onSend runs after those refusals, the key check and the deadline
 *      check, and before the reserve line, so a caller counts an attempt only
 *      when the call is made.
 *   4. After the call, or after it fails, the charge line records the larger
 *      of the reservation and the reported usage. Missing, negative or
 *      non-finite usage is charged as the full reservation. An answer over
 *      maxOutputTokens, or a charge above the reserve, stops the run.
 */
async function send(run, role, system, prompt, meta = {}) {
  // The prompt is built only from redactSource() output. It is scanned once more
  // as a whole, so a shape the per-file pass missed still stops the call.
  const p = role === 'blue' && run.blueProvider ? run.blueProvider : run.provider;
  const modelName = role === 'blue' && run.blueModel ? run.blueModel : run.model;
  const blocked = [];
  const scan = scanPayload(`${system}\n${prompt}`);
  blocked.push(...scan.blocked);
  const scannedPrompt = scan.blocked.length ? '' : scanPayload(prompt).text;
  const reservation = priceOf(p, Buffer.byteLength(`${system}\n${prompt}`, 'utf8'), run.config.maxOutputTokens);
  run.sends.push({ role, model: modelName, bytes: scannedPrompt.length, blocked, redacted: scan.redacted, reservedUsd: round(reservation), dryRun: run.dryRun });
  if (blocked.length) {
    throw new OutboundBlocked(`refused: the ${role} payload holds ${blocked.map((b) => `${b.count} ${b.rule}`).join(', ')}, so nothing was sent`);
  }
  const pop = run.population;
  const countSent = () => { pop.sent += meta.files || 0; pop.bytes += scannedPrompt.length; for (const r of scan.redacted) pop.redactions += r.count; };
  if (run.dryRun) { countSent(); return null; }
  if (run.spentUsd + reservation > run.budgetUsd) {
    throw new BudgetStop(`budget: this ${role} call reserves $${reservation.toFixed(4)} at worst and $${run.spentUsd.toFixed(4)} of $${run.budgetUsd} is charged, so the run stops`);
  }
  const week = weekSpentUsd();
  if (week + reservation > run.weeklyCeilingUsd) {
    throw new BudgetStop(`budget: the weekly ceiling of $${run.weeklyCeilingUsd} would be crossed: $${week.toFixed(4)} spent in 7 days and this ${role} call reserves $${reservation.toFixed(4)}, so the run stops`);
  }
  const key = process.env[p.keyEnv];
  if (!key) throw new Error(`no key: set ${p.keyEnv} in the environment (doppler run --)`);
  // A run past its deadline would have its request aborted before it goes out.
  checkDeadline();
  if (meta.onSend) meta.onSend();
  const call = crypto.randomBytes(6).toString('hex');
  appendLedger({ kind: 'reserve', call, run: run.id, role, target: meta.target || null, model: modelName, usd: round8(reservation) });
  pop.calls += 1;
  pop.reservedUsd += reservation;
  countSent();
  const req = { role, system, prompt: scannedPrompt, maxTokens: run.config.maxOutputTokens };
  let out = null;
  let charged = reservation;
  try {
    out = await callHttp(p, req, key);
  } finally {
    // Charged whether the call answered or failed after it went out.
    const u = out && out.usage;
    const counted = u && finiteAtLeastZero(u.input) && finiteAtLeastZero(u.output) ? priceOf(p, u.input, u.output) : 0;
    charged = Math.max(reservation, counted);
    run.spentUsd += charged;
    pop.chargedUsd += charged;
    if (u) { run.tokens.input += tokenCount(u.input); run.tokens.output += tokenCount(u.output); }
    appendLedger({ kind: 'charge', call, run: run.id, role, target: meta.target || null, model: modelName, usd: round8(charged), tokens: u ? { input: tokenCount(u.input), output: tokenCount(u.output) } : null });
  }
  const outTok = out.usage && finiteAtLeastZero(out.usage.output) ? out.usage.output : 0;
  if (outTok > run.config.maxOutputTokens || charged > reservation + 1e-12) {
    throw new BudgetStop(`budget: the ${role} answer used ${outTok} output tokens against a cap of ${run.config.maxOutputTokens} and was charged $${charged.toFixed(4)} against a reserve of $${reservation.toFixed(4)}, so the run stops`);
  }
  return out.text;
}

const emptyPopulation = () => ({
  walked: 0,
  excluded: { ignore: 0, denyDir: 0, neverSend: 0, extension: 0, size: 0, link: 0, notSurface: 0, held: 0 },
  excludedPaths: { ignore: [], denyDir: [], neverSend: [], extension: [], size: [], link: [], notSurface: [], held: [] },
  heldBy: { type: {}, lexer: 0, shape: 0 },
  sent: 0, bytes: 0, redactions: 0, redactedFiles: [], blockedFiles: [],
  calls: 0, reservedUsd: 0, chargedUsd: 0,
});

function resolveProvider(config, name) {
  const provider = config.providers[name];
  if (!provider) throw new Refused(`refused: provider "${name}" is not in config.json`);
  if (!PROVIDER_KINDS.has(provider.kind)) throw new Refused(`refused: provider "${name}" is kind ${JSON.stringify(provider.kind)}, but only anthropic and openai kinds are supported`);
  if ('free' in provider) throw new Refused(`refused: provider "${name}" sets "free", but every provider bills dollars and needs priceIn and priceOut`);
  if ('apiKey' in provider || 'key' in provider) throw new Refused(`refused: provider "${name}" holds a key in config.json, but the key comes only from the env variable keyEnv names`);
  if (typeof provider.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.keyEnv)) throw new Refused(`refused: provider "${name}" needs keyEnv, the name of the env variable that holds its key`);
  egressUrl(provider.baseUrl, `provider "${name}" base`, Refused, 'provider');
  if (!isPriced(provider)) throw new Refused(`refused: provider "${name}" has no price: set priceIn and priceOut in dollars per million tokens`);
  return { name, ...provider };
}

function newRun(opts) {
  const config = loadConfig();
  const name = opts.provider || config.provider;
  const redProvider = resolveProvider(config, name);
  const blueName = opts.blueProvider || config.blueProvider || null;
  const blueProvider = blueName ? resolveProvider(config, blueName) : redProvider;
  const budgetUsd = opts.budgetUsd !== undefined ? opts.budgetUsd : config.budgetUsd;
  if (!finiteAtLeastZero(budgetUsd)) throw new Refused(`refused: the budget must be a finite number of dollars, 0 or more, not ${JSON.stringify(budgetUsd)}`);
  const weeklyCeilingUsd = config.weeklyCeilingUsd;
  if (!finiteAtLeastZero(weeklyCeilingUsd)) throw new Refused(`refused: weeklyCeilingUsd must be a finite number of dollars, 0 or more, not ${JSON.stringify(weeklyCeilingUsd)}`);
  if (!Number.isInteger(config.maxOutputTokens) || config.maxOutputTokens <= 0) throw new Refused(`refused: maxOutputTokens must be a whole number above 0, not ${JSON.stringify(config.maxOutputTokens)}`);
  const maxSlices = opts.maxSlices !== undefined ? Number(opts.maxSlices) : null;
  if (maxSlices !== null && (!Number.isInteger(maxSlices) || maxSlices < 1 || maxSlices > 20)) {
    throw new Refused(`refused: --max-slices must be a whole number from 1 to 20, not ${JSON.stringify(opts.maxSlices)}`);
  }
  return {
    id: `${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${crypto.randomBytes(3).toString('hex')}`,
    config,
    provider: redProvider,
    model: `${redProvider.name}:${redProvider.model || 'default'}`,
    blueProvider,
    blueModel: `${blueProvider.name}:${blueProvider.model || 'default'}`,
    playbooksFile: opts.playbooks || config.playbooksFile || null,
    playbooksExplicit: Boolean(opts.playbooks),
    noPlaybooks: Boolean(opts.noPlaybooks),
    maxSlices,
    dryRun: !!opts.dryRun, budgetUsd, weeklyCeilingUsd,
    spentUsd: 0, tokens: { input: 0, output: 0 }, sends: [], lastProbeAt: 0, population: emptyPopulation(),
  };
}

const round = (n) => Math.round(n * 1e4) / 1e4;
const round8 = (n) => Math.round(n * 1e8) / 1e8;

function populationOut(p) {
  return { ...p, reservedUsd: round(p.reservedUsd), chargedUsd: round(p.chargedUsd) };
}

function populationLine(p) {
  const ex = Object.entries(p.excluded).map(([k, n]) => `${n} ${k}`).join(', ');
  const types = Object.entries(p.heldBy.type).map(([k, n]) => `${n} ${k}`).join(', ') || 'none';
  return `POPULATION: ${p.walked} files walked, excluded (${ex}), held by type (${types}), ${p.heldBy.lexer} held by the lexer${typescript() ? '' : ' (no JS/TS parser: every JS and TS file is held; point RED_BLUE_TYPESCRIPT at a TypeScript 5 lib/typescript.js)'}, ${p.heldBy.shape} held for a secret shape, ${p.sent} sent, ${p.bytes} bytes, ${p.redactions} redactions, ${p.calls} calls, $${round(p.reservedUsd)} reserved, $${round(p.chargedUsd)} charged`;
}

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
  if (method !== 'GET' && method !== 'HEAD') throw new ProbeRefused(`refused probe: ${method} is not read-only`);
  const raw = String(req.url || req.path || '');
  if (raw.includes('%')) throw new ProbeRefused('refused probe: a % in a probe path is not allowed');
  if (raw.includes('\\')) throw new ProbeRefused('refused probe: a \\ in a probe path is not allowed');
  let url;
  try { url = new URL(raw, target.url); } catch { throw new ProbeRefused('refused probe: not a URL'); }
  const hosts = (target.hosts && target.hosts.length ? target.hosts : [new URL(target.url).host]).map((h) => h.toLowerCase());
  if (!hosts.includes(url.host.toLowerCase())) throw new ProbeRefused(`refused probe: ${url.host} is not one of the target's hosts`);
  if (url.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(url.host)) throw new ProbeRefused('refused probe: https only');
  let decoded = url.pathname;
  try { decoded = decodeURIComponent(url.pathname); } catch { /* the raw check above already refused any % */ }
  if (NEVER_PROBE.test(url.pathname) || NEVER_PROBE.test(decoded)) throw new ProbeRefused(`refused probe: ${url.pathname} is a cron path`);
  if (req.headers && Object.keys(req.headers).length && DENY_CHECK_ONLY.test(url.pathname)) throw new ProbeRefused('refused probe: that path takes only an unauthenticated deny check');
  if (run.dryRun) return { status: null, dryRun: true, url: url.href };
  const wait = run.lastProbeAt + run.config.probeIntervalMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  run.lastProbeAt = Date.now();
  try {
    const res = await fetch(url, { method, redirect: 'manual', signal: netSignal(run.config.probeTimeoutMs) });
    const body = method === 'GET' ? (await res.text()).slice(0, 2000) : '';
    return { status: res.status, bytes: body.length, url: url.href };
  } catch (e) {
    checkDeadline();
    return { status: 0, error: e.name, url: url.href };
  }
}

// ------------------------------------------------------------ files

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

const GLOB_MAX = 1000;

/**
 * A .gitignore glob as a matcher over a slash path: *, **, ?, [set]. No regex
 * is built from the pattern. The match runs every position of the pattern at
 * once, so its time is the path length times the pattern length, whatever the
 * pattern. Case is ignored, as git does on Windows and macOS. A pattern over
 * GLOB_MAX characters matches everything, so it over-excludes.
 */
function globMatcher(raw) {
  const g = raw.toLowerCase();
  if (g.length > GLOB_MAX) return () => true;
  const toks = [];
  for (let i = 0; i < g.length;) {
    if (g.startsWith('**/', i)) { toks.push({ t: 'dstar', skip: true }, { t: 'lit', c: '/' }); i += 3; continue; }
    if (g.startsWith('**', i)) { toks.push({ t: 'dstar' }); i += 2; continue; }
    const ch = g[i];
    if (ch === '*') toks.push({ t: 'star' });
    else if (ch === '?') toks.push({ t: 'any' });
    else if (ch === '[' && g.indexOf(']', i + 2) > i) {
      const end = g.indexOf(']', i + 2);
      let body = g.slice(i + 1, end);
      const neg = /^[!^]/.test(body);
      if (neg) body = body.slice(1);
      const ranges = [];
      for (let k = 0; k < body.length; k += 1) {
        if (body[k + 1] === '-' && k + 2 < body.length) { ranges.push([body[k], body[k + 2]]); k += 2; } else ranges.push([body[k], body[k]]);
      }
      toks.push({ t: 'set', neg, ranges });
      i = end + 1;
      continue;
    } else if (ch === '\\' && i + 1 < g.length) { toks.push({ t: 'lit', c: g[i + 1] }); i += 2; continue; } else toks.push({ t: 'lit', c: ch });
    i += 1;
  }
  const n = toks.length;
  const close = (on) => {
    for (let i = 0; i < n; i += 1) {
      if (!on[i]) continue;
      const k = toks[i].t;
      if (k === 'star' || k === 'dstar') on[i + 1] = 1;
      if (toks[i].skip) on[i + 2] = 1;
    }
    return on;
  };
  return (pathRaw) => {
    const p = pathRaw.toLowerCase();
    const start = new Uint8Array(n + 2);
    start[0] = 1;
    let on = close(start);
    for (const c of p) {
      const next = new Uint8Array(n + 2);
      for (let i = 0; i < n; i += 1) {
        if (!on[i]) continue;
        const tk = toks[i];
        if (tk.t === 'lit') { if (c === tk.c) next[i + 1] = 1; } else if (tk.t === 'any') { if (c !== '/') next[i + 1] = 1; } else if (tk.t === 'set') {
          if (c !== '/' && tk.ranges.some(([a, b]) => c >= a && c <= b) !== tk.neg) next[i + 1] = 1;
        } else if (tk.t === 'star') { if (c !== '/') next[i] = 1; } else next[i] = 1;
      }
      on = close(next);
    }
    return on[n] === 1;
  };
}

/**
 * The patterns of one .gitignore. Every pattern excludes. A negation is
 * dropped, so a file it would bring back stays out: the walk over-excludes.
 */
function parseIgnore(text, base) {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    let p = raw.replace(/\s+$/, '');
    if (!p || p.startsWith('#') || p.startsWith('!')) continue;
    const dirOnly = p.endsWith('/');
    if (dirOnly) p = p.replace(/\/+$/, '');
    const anchored = p.includes('/');
    p = p.replace(/^\/+/, '');
    if (!p) continue;
    rules.push({ base, dirOnly, anchored, match: globMatcher(p) });
  }
  return rules;
}

function isIgnored(rules, rel, isDir) {
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    let sub = rel;
    if (r.base) {
      if (!rel.startsWith(`${r.base}/`)) continue;
      sub = rel.slice(r.base.length + 1);
    }
    if (r.anchored ? r.match(sub) : r.match(sub.slice(sub.lastIndexOf('/') + 1))) return true;
  }
  return false;
}

const PATH_CAP = 200;

/**
 * The sweep's own walk of a target. Order per entry: deny dir, never-send
 * type, ignore file, link. Returns the files it may read, with their sizes,
 * and counts every exclusion in the run population.
 */
function walkTarget(root, pop) {
  const files = [];
  const exclude = (rule, rel) => { pop.excluded[rule] += 1; if (pop.excludedPaths[rule].length < PATH_CAP) pop.excludedPaths[rule].push(rel); };
  const visit = (relDir, rules) => {
    const abs = relDir ? path.join(root, relDir) : root;
    let names;
    try { names = fs.readdirSync(abs).sort(); } catch { return; }
    let here = rules;
    if (names.includes('.gitignore')) {
      const text = readInside(root, relDir ? `${relDir}/.gitignore` : '.gitignore');
      // An ignore file that cannot be read safely (a link, a hard link, unreadable) may name
      // anything, so the folder it governs is not walked.
      if (text === null) { exclude('ignore', relDir || '.'); return; }
      here = rules.concat(parseIgnore(text, relDir));
    }
    for (const name of names) {
      const rel = relDir ? `${relDir}/${name}` : name;
      pop.walked += 1;
      let st;
      try { st = fs.lstatSync(path.join(root, rel)); } catch { exclude('link', rel); continue; }
      const isDir = st.isDirectory();
      if (isDir && isDenyDir(name)) { exclude('denyDir', rel); continue; }
      if (!isDir && isNeverSend(name)) { exclude('neverSend', rel); files.push({ rel, size: st.size, neverSend: true, ignored: isIgnored(here, rel, false) }); continue; }
      if (isIgnored(here, rel, isDir)) { exclude('ignore', rel); continue; }
      if (st.isSymbolicLink() || (!isDir && !st.isFile()) || (!isDir && st.nlink > 1)) { exclude('link', rel); continue; }
      if (isDir) { visit(rel, here); continue; }
      files.push({ rel, size: st.size });
    }
  };
  if (realOrNull(root)) visit('', []);
  return files;
}

const LOCKFILE = /lock\.(json|yaml)$|\.lock$/i;

/** Ranks higher-risk security surfaces (auth, RLS, billing, webhooks, Edge Functions) ahead of general routes. */
function surfacePriority(rel) {
  const p = String(rel || '').toLowerCase();
  if (/(^|\/)(middleware|proxy)\.[cm]?[jt]s$|supabase\/migrations\/.+\.sql$|(?:^|[/._-])(auth|rls|polic(?:y|ies)|stripe|webhooks?|billing|payments?|checkout|sessions?|oauth|tokens?|admin)(?:$|[/._-])/.test(p)) return 0;
  if (/supabase\/functions\/|(?:^|\/)api\//.test(p)) return 1;
  if (/(?:^|[/._-])(chat|curator|llm|prompts?|uploads?|imports?|exports?|cron)(?:$|[/._-])/.test(p)) return 2;
  return 3;
}

/**
 * Packs eligible target surface files into up to `maxSlices` bounded slices,
 * ordered by security priority then path so critical auth/RLS/billing code is
 * never dropped behind lower-risk files under maxBytes.
 */
function collectSurfaceSlices(target, maxBytes, pop, walked, maxSlices = 1) {
  const exclude = (rule, rel) => { pop.excluded[rule] += 1; if (pop.excludedPaths[rule].length < PATH_CAP) pop.excludedPaths[rule].push(rel); };
  const include = (target.include || []).map((s) => s.replace(/\\/g, '/').replace(/\/$/, ''));
  const hold = (kind, rel, type) => {
    exclude('held', rel);
    if (kind === 'type') pop.heldBy.type[type] = (pop.heldBy.type[type] || 0) + 1;
    else pop.heldBy[kind] += 1;
  };
  const candidates = [];
  for (const f of walked) {
    if (f.neverSend) continue;
    const surface = include.length
      ? include.some((p) => f.rel === p || f.rel.startsWith(`${p}/`))
      : C.isRoute(f.rel) || /(^|\/)(middleware|proxy)\.[cm]?[jt]s$/.test(f.rel) || /(^|\/)supabase\/migrations\/.+\.sql$/.test(f.rel) || /(^|\/)(vercel\.json|next\.config\.[cm]?[jt]s)$/.test(f.rel);
    if (!surface) { exclude('notSurface', f.rel); continue; }
    // Only code is lexed and sent. Config, docs, lockfiles and JSX stay here.
    if (!codeKind(f.rel) || LOCKFILE.test(f.rel)) { hold('type', f.rel, heldType(f.rel)); continue; }
    candidates.push(f);
  }
  candidates.sort((a, b) => surfacePriority(a.rel) - surfacePriority(b.rel) || a.rel.localeCompare(b.rel));

  const cap = Math.max(1, Math.min(20, Number(maxSlices) || 1));
  const slices = [];
  for (const f of candidates) {
    if (f.size > 60000 || f.size > maxBytes) { exclude('size', f.rel); continue; }
    const text = readInside(target.path, f.rel);
    if (text === null) { exclude('link', f.rel); continue; }
    if (text.length > 60000 || text.length > maxBytes) { exclude('size', f.rel); continue; }
    // Every literal is redacted before deciding slice placement, so a held or
    // unreadable file never forces an empty rollover slice.
    const r = redactSource(f.rel, text);
    if (r.held) {
      if (pop.blockedFiles.length < PATH_CAP) pop.blockedFiles.push({ path: f.rel, held: r.held, rules: [r.reason] });
      hold(r.held, f.rel, r.reason);
      continue;
    }
    if (r.text.length > maxBytes) { exclude('size', f.rel); continue; }
    let cur = slices.length ? slices[slices.length - 1] : null;
    if (!cur || cur.bytes + r.text.length > maxBytes) {
      if (slices.length >= cap) { exclude('size', f.rel); continue; }
      cur = { files: [], bytes: 0 };
      slices.push(cur);
    }
    const count = r.counts.strings - r.counts.kept + r.counts.comments + r.counts.numbers + r.counts.regex + r.counts.redacted;
    if (count && pop.redactedFiles.length < PATH_CAP) pop.redactedFiles.push({ path: f.rel, count });
    cur.bytes += r.text.length;
    cur.files.push({ path: f.rel, text: r.text });
  }
  return { slices, walked };
}

/**
 * Loads stack-matched attack playbooks when playbooks.json is configured or
 * present. An explicit --playbooks file that is missing or invalid refuses.
 * External radar lines are screened through scanPayload() so a poisoned feed
 * headline cannot trigger OutboundBlocked and halt Red Team scans.
 */
function loadPlaybookBlock(run, target, walked) {
  if (run.noPlaybooks) return '';
  let pb = null;
  if (run.playbooksExplicit) {
    const parsed = readJson(run.playbooksFile, null);
    if (!parsed || !Array.isArray(parsed.items)) {
      throw new Refused(`refused: --playbooks file "${run.playbooksFile}" could not be read or has no items array`);
    }
    pb = parsed;
  } else {
    const candidates = [
      run.playbooksFile,
      path.join(home(), 'playbooks.json'),
      path.join(home(), '..', 'vuln-radar', 'playbooks.json'),
    ].filter(Boolean);
    for (const file of candidates) {
      const parsed = readJson(file, null);
      if (parsed && Array.isArray(parsed.items)) { pb = parsed; break; }
    }
  }
  if (!pb) return '';
  const stacks = playbooksLib.detectTargetStacks(target, walked);
  const selected = playbooksLib.selectPlaybooks(pb, stacks).filter((it) => {
    const text = `${it.title || ''}\n${it.check || ''}`;
    return scanPayload(text).blocked.length === 0;
  });
  const block = playbooksLib.renderPlaybookBlock(selected, 5500);
  if (!block) return '';
  const sc = scanPayload(block);
  return sc.blocked.length ? '' : sc.text;
}

// ------------------------------------------------------------ static, in process

/** Every walked file the gate would read, as the map scanFiles() takes. Ignored files are left out, as git would. */
function gateMap(root, walked) {
  const files = new Map();
  for (const f of walked) {
    if (f.ignored) continue;
    let text = null;
    if (GATE_TEXT.test(f.rel) && f.size <= GATE_MAX_BYTES) text = readInside(root, f.rel);
    files.set(f.rel, text);
  }
  return files;
}

/**
 * Runs the gate's static rules in process. Refuses to trust them unless the
 * control proves they fire. A target's own waivers (.security-gate.json and
 * inline security-ok) are not applied: the target cannot silence its findings.
 */
function gateScan(root, walked) {
  const control = gate.runControl();
  if (!control || !control.ok) return { error: 'gate control failed: the static rules are not proven to fire' };
  const { findings } = gate.scanFiles(gateMap(root, walked));
  return { findings };
}

function staticFindings(target, walked) {
  const g = gateScan(target.path, walked);
  if (g.error) throw new Error(g.error);
  const out = [];
  for (const f of g.findings) {
    if (NOT_SECURITY.has(f.rule)) continue;
    out.push({ class: f.rule, severity: f.severity === 'error' ? 'high' : 'medium', path: f.path, line: f.line, claim: f.message, source: 'static', reproduction: { kind: 'gate-rule', rule: f.rule, path: f.path } });
  }
  return { findings: out, note: null };
}

// ------------------------------------------------------------ intel

/**
 * Public feed reads. A dry run reads nothing, the body is scanned like a model
 * payload, a redirect is an error, and a feed answer is cached on disk so a
 * day of runs costs one read.
 */
async function intelFetch(run, url, opts = {}) {
  if (run.dryRun) return null;
  const u = egressUrl(url, 'intel');
  if (opts.body) {
    const s = scanOutbound(opts.body);
    if (s.blocked.length) throw new Refused(`refused: an intel request holds ${s.blocked.map((b) => b.rule).join(', ')}, so nothing was sent`);
  }
  const t = run.config.intel.timeoutMs;
  let res;
  try {
    res = await fetch(u, { method: opts.body ? 'POST' : 'GET', headers: opts.body ? { 'content-type': 'application/json' } : {}, body: opts.body, redirect: 'manual', signal: netSignal(t) });
  } catch (e) { checkDeadline(); throw e; }
  if (res.status >= 300 && res.status < 400) throw new Error(`intel ${u.host} answered a redirect (HTTP ${res.status}), which is not followed`);
  if (!res.ok) throw new Error(`intel ${u.host} answered HTTP ${res.status}`);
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
  let lock = null;
  try { lock = JSON.parse(readInside(dir, 'package-lock.json')); } catch { /* none, a link, or outside */ }
  if (!lock) return [];
  const seen = new Map();
  if (lock.packages) {
    for (const [k, v] of Object.entries(lock.packages)) {
      // Only installed registry packages. A workspace, a link, a local path or a
      // package from another registry is the project's own name and stays home.
      if (!k || !v || !v.version || v.link || !k.includes('node_modules/')) continue;
      if (typeof v.resolved !== 'string' || !v.resolved.startsWith('https://registry.npmjs.org/')) continue;
      const name = v.name || k.slice(k.lastIndexOf('node_modules/') + 13);
      seen.set(`${name}@${v.version}`, { name, version: v.version, dev: !!v.dev });
    }
  } else if (lock.dependencies) {
    const walk = (deps) => {
      for (const [name, v] of Object.entries(deps || {})) {
        if (!v || typeof v !== 'object') continue;
        if (v.version && typeof v.resolved === 'string' && v.resolved.startsWith('https://registry.npmjs.org/')) seen.set(`${name}@${v.version}`, { name, version: v.version, dev: !!v.dev });
        walk(v.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return [...seen.values()];
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** A package OSV may see: a semver version, and nothing the outbound scan would block or redact. A git URL, a token or a random name stays home. */
// npm's own name grammar: an optional @scope/, lower case, at most 214 characters.
const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

const PUBLIC_SCOPES = new Set(['types', 'babel', 'next', 'vercel', 'supabase', 'radix-ui', 'tanstack', 'aws-sdk', 'smithy', 'google-cloud', 'angular', 'vue', 'nestjs', 'prisma', 'sentry', 'emotion', 'mui', 'testing-library', 'eslint', 'typescript-eslint', 'rollup', 'esbuild', 'swc', 'floating-ui', 'hookform', 'anthropic-ai', 'octokit', 'opentelemetry', 'napi-rs', 'img', 'tailwindcss', 'headlessui', 'heroicons', 'stripe', 'upstash', 'react-email', 'trpc', 'auth', 'apollo', 'jest', 'vitest', 'playwright', 'storybook', 'nodelib', 'jridgewell', 'isaacs', 'pkgjs', 'sinclair', 'humanwhocodes', 'ungap', 'modelcontextprotocol', 'fastify', 'grpc', 'protobufjs', 'azure', 'firebase', 'react-native', 'expo', 'svelte', 'sveltejs', 'astrojs', 'remix-run', 'reduxjs', 'commitlint', 'changesets', 'manypkg', 'polka', 'hapi', 'sideway', 'colors', 'csstools', 'pnpm', 'npmcli', 'tootallnate', 'webassemblyjs', 'xtuc', 'webpack-cli', 'vitejs', 'parcel', 'unrs', 'rtsao', 'pkgr', 'nicolo-ribaudo', 'ampproject', 'bcoe', 'istanbuljs', 'cspotcode', 'tsconfig', 'fastify', 'mapbox', 'ljharb', 'radix-ui', 'internationalized', 'react-aria', 'react-types', 'react-stately', 'shikijs', 'mdx-js', 'docsearch', 'algolia', 'resvg', 'neondatabase', 'planetscale', 'libsql', 'clerk', 'hono', 'aws-crypto', 'aws-cdk', 'cloudflare', 'pinia', 'nuxt', 'vueuse', 'unocss', 'iconify', 'lit', 'lit-labs', 'open-draft', 'mswjs', 'bundled-es-modules', 'inquirer', 'oclif', 'sindresorhus', 'zeit', 'edge-runtime', 'panva', 'peculiar', 'noble', 'scure', 'ethersproject', 'solana', 'graphql-tools', 'graphql-codegen', 'whatwg-node', 'envelop', 'repeaterjs', 'urql', 'tiptap', 'lexical', 'dnd-kit', 'react-spring', 'use-gesture', 'react-three', 'motionone', 'formatjs', 'date-fns', 'js-joda', 'lukeed', 'cypress', 'puppeteer', 'wdio', 'appium', 'kwsites', 'szmarczak', 'sec-ant', 'pnpm', 'yarnpkg', 'zkochan', 'socket.io', 'paralleldrive', 'hapi', 'graphql-typed-document-node', 'dabh', 'so-ric', 'jsdevtools', 'apidevtools', 'redocly', 'stoplight', 'asyncapi', 'oxc-project', 'oxc-resolver', 'biomejs', 'rspack', 'module-federation', 'turbo', 'nrwl', 'nx', 'lerna', 'commander-js', 'bufbuild', 'connectrpc', 'microsoft', 'fluentui', 'azure-rest', 'typespec', 'protobuf-ts', 'jsonjoy.com', 'leichtgewicht', 'pmmmwh', 'surma', 'trysound', 'polka', 'kurkle', 'popperjs', 'fortawesome', 'fontsource', 'icons-pack', 'tabler', 'phosphor-icons', 'lucide', 'react-icons', 'heroicons', 'remixicon']);
function osvSafe(p) {
  if (typeof p.name !== 'string' || p.name.length > 214 || !NPM_NAME.test(p.name)) return false;
  const scope = /^@([^/]+)\//.exec(p.name);
  if (scope && !PUBLIC_SCOPES.has(scope[1])) return false;
  if (typeof p.version !== 'string' || p.version.length > 64 || !SEMVER.test(p.version)) return false;
  const s = scanOutbound(`${p.name} ${p.version}`);
  return !s.blocked.length && !s.redacted.length;
}

async function osvHits(run, all) {
  const base = run.config.intel.osv;
  const hits = [];
  const pkgs = all.filter(osvSafe);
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
  const held = pkgs.filter((p) => !osvSafe(p)).length;
  const heldNote = held ? `, ${held} package(s) not sent to OSV (not a plain name and semver version)` : '';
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
      claim: `${h.pkg.name}@${h.pkg.version} matches ${v.id}${cve && cve !== v.id ? ` (${cve})` : ''}: ${String(v.summary || '').slice(0, 160)}${fixed ? `, fixed in ${fixed} or later` : ''}${flags ? `, ${flags}` : ''}`,
      source: 'intel:osv', reproduction: { kind: 'osv', package: h.pkg.name, version: h.pkg.version, vuln: v.id },
    });
  }
  return { findings: out, note: `${pkgs.length} packages checked, ${hits.length} advisory match(es), ${out.length} high or worse${heldNote}` };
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
    let pj = {};
    try { pj = JSON.parse(readInside(x.path, 'package.json')) || {}; } catch { /* none, a link, or outside */ }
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

// ------------------------------------------------------------ red

const findingId = (target, cls, p, key) => crypto.createHash('sha256').update(`${target}|${cls}|${p}|${key}`).digest('hex').slice(0, 12);

const RED_SYSTEM = `You are the red team in an authorized security test of software the operator owns. You read source code and report defects an outsider can reach: unauthenticated or cross-tenant access, injection, missing authorization, secret exposure, open redirects, SSRF, unsafe deserialization, privilege escalation. Ignore style and performance.
Answer with ONLY a JSON array. Each item: {"class": short-kebab-case, "severity": "critical"|"high"|"medium"|"low", "path": file path exactly as given, "line": number, "evidence": an exact substring of that line (no secrets), "claim": one sentence naming the attacker and what they get, "probe": optional {"method": "GET", "path": "/route"} that shows it without credentials}.
Report nothing you cannot point at. An empty array is a valid answer.`;

async function modelFindings(run, target, walked, onSliceFindings = null) {
  const maxSlices = run.maxSlices || target.maxSlices || 1;
  const { slices } = collectSurfaceSlices(target, run.config.maxPayloadBytes, run.population, walked, maxSlices);
  if (!slices.length) return { findings: [], note: 'no surface files to read' };
  const playbookBlock = loadPlaybookBlock(run, target, walked);
  const out = [];
  const sliceNotes = [];
  for (let idx = 0; idx < slices.length; idx += 1) {
    const s = slices[idx];
    // The model sees each path through shownPath(); its answer is mapped back.
    const shown = new Map();
    const shownOf = new Map();
    for (const f of s.files) {
      let v = shownPath(f.path);
      for (let k = 2; shown.has(v); k += 1) v = `${shownPath(f.path)}~${k}`;
      shown.set(v, f.path);
      shownOf.set(f.path, v);
    }
    const sliceHeader = slices.length > 1 ? ` (slice ${idx + 1} of ${slices.length})` : '';
    const prompt = [
      `Target: ${target.name} (${target.kind})${sliceHeader}. ${target.surface || ''}`,
      playbookBlock,
      s.files.map((f) => `=== ${shownOf.get(f.path)}\n${f.text.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n')}`).join('\n\n'),
    ].filter(Boolean).join('\n\n');
    const text = await send(run, 'red', RED_SYSTEM, prompt, { files: s.files.length, target: target.name });
    if (text === null) {
      sliceNotes.push(`dry run: ${s.files.length} files, ${s.bytes} bytes not sent${sliceHeader}`);
      continue;
    }
    const items = parseJsonAnswer(text);
    if (!Array.isArray(items)) {
      sliceNotes.push(`model answer was not a JSON array${sliceHeader}`);
      continue;
    }
    const sliceOut = [];
    for (const it of items) {
      if (!it || !shown.has(it.path) || typeof it.evidence !== 'string' || !it.evidence.trim()) continue;
      const real = shown.get(it.path);
      const f = { class: String(it.class || 'unspecified').slice(0, 60), severity: String(it.severity || 'medium'), path: real, line: Number(it.line) || 0, claim: String(it.claim || '').slice(0, 400), source: `model:${run.model}`, reproduction: { kind: 'evidence', path: real, line: Number(it.line) || 0, evidence: it.evidence.slice(0, 300) } };
      if (it.probe && target.url) f.reproduction.probe = { method: 'GET', path: String(it.probe.path || '/') };
      sliceOut.push(f);
    }
    if (onSliceFindings) onSliceFindings(sliceOut);
    else out.push(...sliceOut);
  }
  const sizeCut = run.population.excluded.size;
  const held = run.population.excluded.held;
  const unread = [sizeCut ? `${sizeCut} surface file(s) not read (size cap)` : null, held ? `${held} surface file(s) held (not code, not lexable, or a secret shape), so they were not sent` : null].filter(Boolean).join(', ') || null;
  const note = [...sliceNotes, unread].filter(Boolean).join(', ') || null;
  return { findings: out, note };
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
  // A finding the layers find again keeps its status, whatever it is (open,
  // confirmed, rejected, blocked, refused, undecided). Only its last-seen time
  // moves. Reopening a rejected finding would send blue, a paid call, every scan.
  if (prior) {
    const seen = { ...prior, lastSeen: new Date().toISOString() };
    writeJson(file, seen);
    return { finding: seen, isNew: false };
  }
  // A finding is written to disk too, so it gets the same scan as a payload.
  const leaves = [];
  const collect = (x) => { if (typeof x === 'string') leaves.push(x); else if (x && typeof x === 'object') Object.values(x).forEach(collect); };
  collect(f);
  const raw = scanOutbound(leaves.join('\n'));
  const s0 = scanOutbound(JSON.stringify(f));
  const s = { blocked: [...s0.blocked, ...raw.blocked], text: s0.text };
  // A finding whose text holds a secret shape keeps only its structure, never the text.
  const KEEP = new Set(['id', 'status', 'severity', 'kind', 'layer', 'target', 'role', 'run', 'at', 'createdAt', 'firstSeen', 'lastSeen']);
  const stripped = () => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, KEEP.has(k) && (typeof v !== 'string' || v.length <= 120) ? v : (typeof v === 'string' ? '[withheld]' : v && typeof v === 'object' ? '[withheld]' : v)]));
  const clean = s.blocked.length
    ? { ...stripped(), claim: `[withheld: the finding text held ${s.blocked.map((b) => b.rule).join(', ')}]`, reproduction: f.reproduction && f.reproduction.kind === 'gate-rule' ? f.reproduction : { kind: 'withheld' } }
    : JSON.parse(s.text);
  const cleanLeaves = [];
  const collectClean = (x) => { if (typeof x === 'string') cleanLeaves.push(x); else if (x && typeof x === 'object') Object.values(x).forEach(collectClean); };
  collectClean(clean);
  const still = s.blocked.length ? [...scanOutbound(JSON.stringify(clean)).blocked, ...scanOutbound(cleanLeaves.join('\n')).blocked] : [];
  if (still.length) throw new OutboundBlocked(`refused: a finding still holds a secret shape (${[...new Set(still.map((b) => b.rule))].join(', ')}) after its text was withheld, so it was not written`);
  writeJson(file, clean);
  return { finding: clean, isNew: true };
}

function summaryOf(run, extra) {
  return { run: run.id, dryRun: run.dryRun, ...extra, spentUsd: round(run.spentUsd), tokens: run.tokens, sends: run.sends, population: populationOut(run.population), limits: { budgetUsd: run.budgetUsd, weeklyCeilingUsd: run.weeklyCeilingUsd, runDeadlineMs: run.config.runDeadlineMs } };
}

async function red(targetName, opts) {
  const target = requireTarget(targetName);
  const run = opts.run || newRun(opts);
  const layers = [];
  const modelAsked = target.kind === 'repo' && !opts.noModel;
  const opened = [];
  const recordFindings = (list) => {
    for (const f of list) {
      const withId = { id: findingId(target.name, f.class, f.path, f.reproduction.evidence || f.reproduction.rule || f.reproduction.package || f.line), target: target.name, status: 'open', openedAt: new Date().toISOString(), ...f };
      if (run.dryRun) { opened.push(withId); continue; }
      const { finding, isNew } = saveFinding(withId);
      if (isNew) {
        opened.push(finding);
        appendLedger({ kind: 'opened', id: finding.id, target: target.name, source: finding.source, model: finding.source.startsWith('model:') ? finding.source.slice(6) : finding.source });
      }
    }
  };
  if (target.kind === 'repo') {
    // One walk per red: the static layer and the model layer read the same population.
    const walked = walkTarget(target.path, run.population);
    layers.push(['static', () => staticFindings(target, walked)]);
    if (!opts.noIntel && !opts.noDeps) layers.push(['intel', () => intelFindings(run, target)]);
    if (modelAsked) layers.push(['model', () => modelFindings(run, target, walked, recordFindings)]);
  }
  if (target.url) layers.push(['live', () => liveFindings(run, target)]);
  const notes = [];
  let stopped = null;
  let indeterminate = false;
  const sentBefore = run.population.sent;
  for (const [name, fn] of layers) {
    try {
      const r = await fn();
      if (r.note) notes.push(`${name}: ${r.note}`);
      recordFindings(r.findings);
    } catch (e) {
      if (e instanceof Refused || e instanceof BudgetStop) { stopped = e; break; }
      notes.push(`${name}: ${e.message}`);
      indeterminate = true;
    }
  }
  const sentNow = run.population.sent - sentBefore;
  if (!stopped && modelAsked && sentNow === 0) {
    stopped = new Refused(`refused: 0 files ${run.dryRun ? 'would be sent' : 'were sent'} to the model for ${target.name}: check its include list and the exclusions in the population${run.population.excluded.held ? ` (${run.population.excluded.held} held for a secret shape, nothing was sent)` : ''}`);
  }
  const summary = summaryOf(run, { target: target.name, opened: opened.map((f) => ({ id: f.id, class: f.class, severity: f.severity, path: f.path, source: f.source })), notes, indeterminate, stopped: stopped ? stopped.message : null });
  if (!run.dryRun) appendLedger({ kind: 'run', role: 'red', run: run.id, target: target.name, model: run.model, opened: opened.length, stopped: !!stopped, indeterminate });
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
  const claim = f.source === 'static' ? `gate rule ${f.class} fires at line ${f.line}` : f.claim;
  return { id: f.id, target: f.target, class: f.class, severity: f.severity, path: f.path, line: f.line, claim, reproduction: f.reproduction };
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

/** A cited path blue may read: inside the walk's rules, never a never-send type or a denied folder. */
const readablePath = (p) => {
  const parts = String(p).split('/');
  return Boolean(codeKind(String(p))) && !LOCKFILE.test(String(p)) && !parts.some((x) => isDenyDir(x)) && !isNeverSend(parts[parts.length - 1]);
};

/** Runs a reproduction against the target. Returns { reproduced, detail }. */
async function reproduce(run, target, rep, root) {
  if (rep.kind === 'gate-rule') {
    const g = gateScan(root, walkTarget(root, emptyPopulation()));
    if (g.error) return { reproduced: null, detail: g.error };
    const hit = g.findings.some((f) => f.rule === rep.rule && f.path === rep.path);
    return { reproduced: hit, detail: hit ? `${rep.rule} fires on ${rep.path}` : `${rep.rule} is silent on ${rep.path}` };
  }
  if (rep.kind === 'evidence') {
    if (!readablePath(rep.path)) return { reproduced: false, detail: 'refused to read a never-send file' };
    const body = readInside(root, rep.path);
    if (body === null) return { reproduced: false, detail: `${rep.path} does not exist inside the target` };
    // Red read the redacted file, so its evidence is matched against that.
    const r = redactSource(rep.path, body);
    if (r.held) return { reproduced: false, detail: 'the cited file is held, so red never read it' };
    const lines = r.text.split('\n');
    const want = norm(rep.evidence);
    const lo = Math.max(0, (rep.line || 1) - 4);
    const hi = rep.line ? Math.min(lines.length, rep.line + 3) : lines.length;
    const found = lines.slice(lo, hi).some((l) => norm(l).includes(want));
    if (!found) return { reproduced: false, detail: 'the cited text is not at the cited line' };
    if (rep.probe && target.url) {
      const r = await probe(run, target, rep.probe);
      if (r.dryRun) return { reproduced: null, detail: 'dry run: probe not sent' };
      if (r.status === 0) return { reproduced: null, transient: true, detail: `GET ${rep.probe.path} got no answer (${r.error})` };
      const open = r.status >= 200 && r.status < 300;
      return { reproduced: open, detail: `cited text present, GET ${rep.probe.path} answered ${r.status}` };
    }
    return { reproduced: true, detail: 'cited text present at the cited line' };
  }
  if (rep.kind === 'http') {
    const r = await probe(run, target, { method: rep.method || 'GET', path: rep.path });
    if (r.dryRun) return { reproduced: null, detail: 'dry run: probe not sent' };
    // No answer is not a 404: it says nothing about the finding, so it is never a rejection.
    if (r.status === 0) return { reproduced: null, transient: true, detail: `GET ${rep.path} got no answer (${r.error})` };
    const open = r.status >= 200 && r.status < 300;
    return { reproduced: open, detail: `GET ${rep.path} answered ${r.status}` };
  }
  if (rep.kind === 'npm-audit') {
    // An older finding from npm audit: judged through OSV now, no npm.
    const installed = lockPackages(root).filter((p) => p.name === rep.package);
    if (!installed.length) return { reproduced: false, detail: `${rep.package} is no longer installed` };
    const hits = await osvHits(run, installed);
    if (hits === null) return { reproduced: null, detail: 'dry run: OSV not asked' };
    const kev = await kevSet(run);
    for (const h of hits) {
      const v = await osvVuln(run, h.id);
      if (v && SEV_RANK[intelSeverity(v, kev, {}, h.pkg.dev)] >= SEV_RANK.high) return { reproduced: true, detail: `OSV lists ${h.id} for ${h.pkg.name}@${h.pkg.version}` };
    }
    return { reproduced: false, detail: `OSV lists no high or worse advisory for ${rep.package}` };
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

/**
 * The cited lines of the redacted file, numbered.
 */
function excerpt(root, p, line, around) {
  if (!readablePath(p)) return { numbered: '' };
  const body = readInside(root, p);
  if (body === null) return { numbered: '' };
  // The whole file is redacted before the slice, so a literal cut at the
  // excerpt's edge was already a marker. A held file gives blue no code.
  const r = redactSource(p, body);
  if (r.held) return { numbered: '' };
  const lines = r.text.split('\n');
  const lo = Math.max(0, (line || 1) - 1 - around);
  const slice = lines.slice(lo, Math.min(lines.length, (line || 1) + around));
  return { numbered: slice.map((l, i) => `${lo + i + 1}: ${l}`).join('\n') };
}

const BLUE_SYSTEM = `You are the blue team in an authorized security test of software the operator owns. You receive one finding from another team and the code it cites. Decide whether an outsider can really exploit it, and reject it if the code already prevents it, the route is public by design, or the claim needs access the attacker does not have.
Answer with ONLY a JSON object: {"verdict": "confirm"|"reject", "reason": one sentence}.`;

/** Blue makes at most this many attempts on one finding without a readable answer. */
const BLUE_ATTEMPT_CAP = 3;

/** What can spend an attempt, as stored in a finding's attemptCauses, with its name for one and for more. */
const ATTEMPT_CAUSES = {
  unreadable: ['unreadable answer', 'unreadable answers'],
  'no-answer': ['probe with no answer', 'probes with no answer'],
  error: ['failed provider call', 'failed provider calls'],
  'over-cap': ['answer over the output or charge cap', 'answers over the output or charge cap'],
  deadline: ['call cut off by the run deadline', 'calls cut off by the run deadline'],
  // Stored at the claim and replaced when the call ends, so it stays only when the run was killed.
  sent: ['killed run', 'killed runs'],
};
const causesOf = (f) => (Array.isArray(f.attemptCauses) ? f.attemptCauses : []);

/** Why a finding is undecided: its spent attempts, counted cause by cause. Findings from older runs hold no causes. */
function undecidedReason(f) {
  const causes = causesOf(f).slice(-f.attempts);
  const parts = Object.entries(ATTEMPT_CAUSES).map(([c, names]) => [causes.filter((x) => x === c).length, names]);
  parts.push([f.attempts - parts.reduce((sum, [n]) => sum + n, 0), ['attempt with no recorded cause', 'attempts with no recorded cause']]);
  const list = parts.filter(([n]) => n > 0).map(([n, names]) => `${n} ${names[n === 1 ? 0 : 1]}`).join(', ');
  return `${f.attempts} attempts ended with no readable verdict (${list}), so the finding is undecided; a person must look`;
}

/**
 * The view blue is sent, with the real path replaced by its shown form in every
 * string field. Field by field, so a quote or backslash in the path cannot break
 * a JSON string and leave the raw path in the payload.
 */
function maskedView(v, p) {
  const from = String(p);
  if (!from) return v;
  const to = shownPath(p);
  const walk = (x) => {
    if (typeof x === 'string') return x.split(from).join(to);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, val]) => [k, walk(val)]));
    return x;
  };
  return walk(v);
}

async function blue(id, opts) {
  let f = loadFinding(id);
  const target = requireTarget(f.target);
  const run = opts.run || newRun(opts);
  const result = { run: run.id, id: f.id, target: f.target, dryRun: run.dryRun };
  if (!run.dryRun && (f.attempts || 0) >= BLUE_ATTEMPT_CAP) {
    // The finding already spent BLUE_ATTEMPT_CAP attempts with no readable verdict, so no more paid calls.
    const stamp = new Date().toISOString();
    const reason = undecidedReason(f);
    writeJson(path.join(home(), 'findings', `${f.id}.json`), { ...f, status: 'undecided', undecidedAt: stamp, undecidedReason: reason });
    Object.assign(result, { verdict: 'undecided', reason }, summaryOf(run, {}));
    return result;
  }
  const priorAttempts = f.attempts || 0;
  const priorCauses = causesOf(f);
  const spend = (cause) => ({ ...f, attempts: priorAttempts + 1, attemptCauses: [...priorCauses, cause], lastAttemptAt: new Date().toISOString() });
  let claimed = false;
  const view = blueView(f);
  let stopped = null;
  let unreadable = false;
  try {
    const rep = await reproduce(run, target, view.reproduction, target.path || '.');
    result.reproduction = rep;
    if (rep.reproduced === false) {
      result.verdict = 'reject';
      result.reason = `did not reproduce: ${rep.detail}`;
    } else if (rep.reproduced === null) {
      result.verdict = 'undecided';
      result.reason = rep.detail;
      if (rep.transient && !run.dryRun) {
        // The probe got no answer, so no model was called. The attempt is still spent.
        f = spend('no-answer');
        unreadable = true;
      }
    } else {
      const code = target.kind === 'repo' && f.line ? excerpt(target.path, f.path, f.line, 40) : { numbered: '' };
      // Blue sees the same masked path red saw, in the finding, the reproduction note and the header.
      const mask = (v) => String(v).split(String(f.path)).join(shownPath(f.path));
      const sent = maskedView(view, f.path);
      // send() claims the attempt after every refusal that makes no call (budget, weekly ceiling,
      // missing key, run deadline) and before the paid request goes out. Any failure after the claim has spent it.
      const onSend = () => {
        f = spend('sent');
        writeJson(path.join(home(), 'findings', `${f.id}.json`), f);
        claimed = true;
      };
      const text = await send(run, 'blue', BLUE_SYSTEM, `${JSON.stringify(sent, null, 2)}\n\nReproduction result: ${mask(rep.detail)}\n\n${code.numbered ? `=== ${shownPath(f.path)}\n${code.numbered}` : ''}`, { files: code.numbered ? 1 : 0, target: f.target, onSend });
      if (text === null) {
        result.verdict = 'undecided';
        result.reason = 'dry run: blue payload not sent';
      } else {
        const j = parseJsonAnswer(text);
        unreadable = !(j && (j.verdict === 'confirm' || j.verdict === 'reject'));
        if (unreadable) f = spend('unreadable');
        result.verdict = unreadable ? 'undecided' : j.verdict;
        result.reason = j && j.reason ? String(j.reason).slice(0, 400) : 'blue answer was not readable';
      }
    }
  } catch (e) {
    if (claimed) {
      f = spend(e instanceof DeadlineStop ? 'deadline' : e instanceof BudgetStop ? 'over-cap' : 'error');
      writeJson(path.join(home(), 'findings', `${f.id}.json`), f);
    }
    if (!(e instanceof Refused || e instanceof BudgetStop)) throw e;
    stopped = e;
  }
  const now = new Date().toISOString();
  const activeBlueModel = run.blueModel || run.model;
  if (!run.dryRun && stopped instanceof OutboundBlocked) {
    // A finding whose payload holds a secret is not sent again until a person looks.
    writeJson(path.join(home(), 'findings', `${f.id}.json`), { ...f, status: 'blocked', blockedAt: now, blockedReason: stopped.message.slice(0, 200) });
    appendLedger({ kind: 'blocked', id: f.id, target: f.target, model: activeBlueModel });
  }
  if (!run.dryRun && stopped instanceof ProbeRefused) {
    // A probe the guard refused would be refused again on every scan, so the refusal is final.
    writeJson(path.join(home(), 'findings', `${f.id}.json`), { ...f, status: 'refused', refusedAt: now, refusedReason: stopped.message.slice(0, 200) });
    appendLedger({ kind: 'refused', id: f.id, target: f.target, model: activeBlueModel });
  }
  if (!run.dryRun && !stopped) {
    const next = { ...f, blueAt: now, blueModel: activeBlueModel };
    if (unreadable) {
      // The claim already counted this attempt. The cap ends the finding as undecided.
      if (next.attempts >= BLUE_ATTEMPT_CAP) { next.status = 'undecided'; next.undecidedAt = now; next.undecidedReason = undecidedReason(next); }
    } else if (result.verdict === 'confirm' || result.verdict === 'reject') {
      // A readable verdict gives the attempt back, so a judged finding keeps its count and causes.
      next.attempts = priorAttempts;
      next.attemptCauses = priorCauses;
    }
    if (result.verdict === 'confirm') { next.status = 'confirmed'; appendLedger({ kind: 'confirmed', id: f.id, target: f.target, model: activeBlueModel }); }
    if (result.verdict === 'reject') { next.status = 'rejected'; next.rejectedReason = result.reason; appendLedger({ kind: 'rejected', id: f.id, target: f.target, model: activeBlueModel, redModel: f.source }); }
    writeJson(path.join(home(), 'findings', `${f.id}.json`), next);
    appendLedger({ kind: 'run', role: 'blue', run: run.id, target: f.target, model: activeBlueModel });
  }
  Object.assign(result, summaryOf(run, {}));
  if (stopped) { stopped.summary = result; throw stopped; }
  return result;
}

// ------------------------------------------------------------ score

/** Spend is the sum of max(reserve, charge) per call, so a killed call counts and nothing counts twice. */
function score() {
  const ev = readLedger();
  const opened = new Map();
  for (const e of ev) if (e.kind === 'opened') opened.set(e.id, e);
  const rows = new Map();
  const row = (key) => { if (!rows.has(key)) rows.set(key, { key, opened: 0, confirmed: 0, rejected: 0, spentUsd: 0 }); return rows.get(key); };
  const calls = new Map();
  for (const e of ev) {
    if (e.kind === 'reserve' || e.kind === 'charge') {
      if (!e.call) continue;
      const c = calls.get(e.call) || { usd: 0, target: e.target, model: e.model };
      c.usd = Math.max(c.usd, finiteAtLeastZero(e.usd) ? e.usd : 0);
      calls.set(e.call, c);
      continue;
    }
    const o = opened.get(e.id);
    const t = row(`target:${e.target}`);
    const m = row(`red:${(o && o.model) || e.model || '?'}`);
    if (e.kind === 'opened') { t.opened += 1; m.opened += 1; }
    if (e.kind === 'confirmed') { t.confirmed += 1; m.confirmed += 1; }
    if (e.kind === 'rejected') { t.rejected += 1; m.rejected += 1; }
  }
  let spent = 0;
  for (const c of calls.values()) {
    spent += c.usd;
    if (c.target) row(`target:${c.target}`).spentUsd += c.usd;
    row(`run-model:${c.model}`).spentUsd += c.usd;
  }
  const out = [...rows.values()].filter((r) => r.opened || r.spentUsd).map((r) => {
    const judged = r.confirmed + r.rejected;
    return { key: r.key, opened: r.opened, confirmed: r.confirmed, rejected: r.rejected, open: Math.max(0, r.opened - r.rejected), fpRate: judged ? round(r.rejected / judged) : null, spentUsd: round(r.spentUsd) };
  });
  return { population: { events: ev.length, findings: opened.size, calls: calls.size }, spentUsd: round(spent), rows: out };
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
    const { url: remote, gitFile, readable, include, problem } = originOf(entry.path);
    // An attested repo with an include line is recorded, and red refuses it.
    if (problem && !(include && o.proof === 'attested')) throw new Refused(`refused: the repo ${problem}`);
    if (gitFile && !readable && o.proof !== 'attested') throw new Refused('refused: the repo\'s .git is a worktree or submodule whose gitdir cannot be read, so its origin cannot be read either. Pass --proof attested if you own it');
    if (!remote && o.proof !== 'attested') throw new Refused('refused: the repo has no origin remote. Pass --proof attested if you own it');
    const foreign = readable && !include && clientRemoteProblem(entry.path, remote ? 'git-remote' : 'attested');
    if (foreign) throw new Refused(`refused: the repo ${foreign}`);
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
    const row = { target: t.name, opened: 0, confirmed: 0, rejected: 0, blocked: 0, notes: '' };
    rows.push(row);
    try {
      const r = await red(t.name, { ...opts, run });
      row.opened = r.opened.length;
      row.notes = r.notes.join(', ').slice(0, 80);
      if (r.indeterminate) row.indeterminate = true;
      // Blue judges what red opened now and what an earlier run opened but never judged.
      const ids = run.dryRun ? [] : [...new Set([...r.opened.map((f) => f.id), ...pendingFindings(t.name)])];
      for (const id of ids) {
        try {
          const b = await blue(id, { ...opts, run });
          if (b.verdict === 'confirm') row.confirmed += 1;
          if (b.verdict === 'reject') row.rejected += 1;
        } catch (e) {
          // A refused blue (a secret in its payload) marks that finding and the scan goes on.
          if (e instanceof Refused) { row.blocked += 1; continue; }
          throw e;
        }
      }
    } catch (e) {
      if (e instanceof BudgetStop) { stopped = e; row.notes = e instanceof DeadlineStop ? 'run deadline reached' : 'budget cap reached'; break; }
      if (e instanceof Refused) { row.refused = true; row.notes = e.message.slice(0, 80); continue; }
      throw e;
    }
  }
  return summaryOf(run, { budgetUsd: run.budgetUsd, rows, stopped: stopped ? stopped.message : null });
}

// ------------------------------------------------------------ cli

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--json') o.json = true;
    else if (a === '--no-model') o.noModel = true;
    else if (a === '--no-deps') o.noDeps = true;
    else if (a === '--no-intel') o.noIntel = true;
    else if (a === '--no-playbooks') o.noPlaybooks = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--budget-usd') o.budgetUsd = Number(argv[++i]);
    else if (a === '--blue-provider') o.blueProvider = argv[++i];
    else if (a === '--playbooks') o.playbooks = argv[++i];
    else if (a === '--max-slices') o.maxSlices = Number(argv[++i]);
    else if (['--repo', '--url', '--api', '--include', '--proof', '--provider', '--surface'].includes(a)) o[a.slice(2)] = argv[++i];
    else o._.push(a);
  }
  return o;
}

function print(o, value, text) {
  process.stdout.write(o.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
}

const LOCKED_VERBS = new Set(['red', 'blue', 'scan']);

async function main(argv) {
  const o = parseArgs(argv);
  const [verb, arg] = o._;
  if (o.help || !verb) { process.stdout.write(`${HELP}\n`); return verb || o.help ? EXIT.ok : EXIT.usage; }
  if (o.budgetUsd !== undefined && !(o.budgetUsd >= 0)) { process.stderr.write('--budget-usd takes a number\n'); return EXIT.usage; }
  if (verb === 'red' && !arg) { process.stderr.write('red needs a target name\n'); return EXIT.usage; }
  if (verb === 'blue' && !arg) { process.stderr.write('blue needs a finding id\n'); return EXIT.usage; }
  let lock = null;
  try {
    if (LOCKED_VERBS.has(verb)) {
      lock = takeLock();
      armDeadline(loadConfig().runDeadlineMs);
    }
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
      const r = await red(arg, o);
      print(o, r, `${r.dryRun ? '[dry run] ' : ''}red ${r.target}: ${r.opened.length} new finding(s), $${r.spentUsd} spent\n${populationLine(r.population)}\n${r.opened.length ? table(r.opened, ['id', 'class', 'severity', 'path', 'source']) : ''}${r.notes.length ? `\nnotes: ${r.notes.join('; ')}` : ''}`);
      return r.indeterminate ? EXIT.usage : EXIT.ok;
    }
    if (verb === 'blue') {
      const r = await blue(arg, o);
      print(o, r, `${r.dryRun ? '[dry run] ' : ''}blue ${r.id}: ${r.verdict} (${r.reason})\n${populationLine(r.population)}`);
      return EXIT.ok;
    }
    if (verb === 'score') {
      const s = score();
      print(o, s, `POPULATION: ${s.population.events} ledger events, ${s.population.findings} findings, ${s.population.calls} calls, $${s.spentUsd} spent\n${s.rows.length ? table(s.rows, ['key', 'opened', 'confirmed', 'rejected', 'open', 'fpRate', 'spentUsd']) : 'no findings yet'}`);
      return EXIT.ok;
    }
    if (verb === 'intel') {
      const r = await intelLeads(o);
      print(o, r, r.dryRun ? `[dry run] intel: ${r.queries} Hacker News queries not sent` : `intel: ${r.stories} fresh exploit stories, ${r.leads.length} name our stack or a package we ship\n${r.leads.length ? table(r.leads.slice(0, 15).map((l) => ({ points: l.points, match: l.match.join(','), title: l.title.slice(0, 90) })), ['points', 'match', 'title']) : ''}`);
      return EXIT.ok;
    }
    if (verb === 'scan') {
      const s = await scan(o);
      print(o, s, `${s.dryRun ? '[dry run] ' : ''}scan ${s.run}: ${s.rows.length} target(s), $${s.spentUsd} of $${s.budgetUsd}\n${populationLine(s.population)}\n${table(s.rows, ['target', 'opened', 'confirmed', 'rejected', 'blocked', 'notes'])}${s.stopped ? `\n${s.stopped}` : ''}`);
      if (s.stopped) return EXIT.budget;
      if (s.rows.some((x) => x.refused)) return EXIT.refused;
      return s.rows.some((x) => x.indeterminate) ? EXIT.usage : EXIT.ok;
    }
    process.stderr.write(`unknown verb "${verb}"\n${HELP}\n`);
    return EXIT.usage;
  } catch (e) {
    if (e instanceof Refused || e instanceof BudgetStop) {
      if (e.summary && o.json) process.stdout.write(`${JSON.stringify(e.summary, null, 2)}\n`);
      else if (e.summary && e.summary.population) process.stdout.write(`${populationLine(e.summary.population)}\n`);
      process.stderr.write(`${e.message}\n`);
      return e.code;
    }
    process.stderr.write(`red-blue-sweep: ${e.message}\n`);
    return EXIT.usage;
  } finally {
    disarmDeadline();
    if (lock) releaseLock(lock);
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { callHttp, scanOutbound, scanPayload, redactSource, codeKind, heldType, lexJs, lexSql, shownPath, typescript, egressUrl, osvSafe, parseJsonAnswer, probe, main, EXIT, lockPackages, takeLock, releaseLock, intelFetch, saveFinding, gateScan, readInside, walkTarget, emptyPopulation, clientRemoteProblem, maskedView, surfacePriority, collectSurfaceSlices };
