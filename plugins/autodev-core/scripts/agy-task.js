#!/usr/bin/env node
/**
 * agy-task.js - hand one task to Antigravity (agy) and get the result back as a file.
 *
 * A Claude worker writes a brief to a file, points this script at a worktree,
 * and reads <out>/result.md when it returns. agy runs headless on the paid
 * Gemini plan (or agy's own Claude/GPT pool), so the work costs no Claude
 * Code quota.
 *
 * THREAT MODEL
 *   agy-task is defense in depth around agy's own permission system. It is not an isolation
 *   boundary. agy, every command agy runs and the caller's --accept command all run as the caller's
 *   user, with that user's files, OS keyring and git credential helpers in reach.
 *
 *   It guards against an agy run that is prompt-injected but still inside agy's permission policy.
 *   Such a run must not leak credentials, must not get a forbidden path committed, and must not
 *   leave a stale or redirected result, receipt or commit message.
 *
 *   It does not contain an agy that escapes its own sandbox: one that writes a path its policy
 *   denies, runs a command its deny rules refuse, or uses a bypass those rules cannot express.
 *   Examples are a command built from strings, or a script agy writes and starts through an allowed
 *   `npm test` that resets the sealed variables. Untrusted repos run in WSL or a VM.
 *
 *   The deny rules cover the seal bypasses a pattern can name: a command that names a sealed
 *   variable, a quoted `git -c`, gh by path. What they cannot name stays out of scope as above:
 *   names built at run time, a script that edits its own environment, gh copied under another
 *   name, and git option spellings the patterns do not list. docs/agy-helper.md lists them.
 *
 * WHAT IT ENFORCES, in order:
 *   1. The worktree is a git work tree on a `claude/agy-*` branch.
 *   2. Quota: `agy usage --json` is read BEFORE the run. The run is refused
 *      (exit 3) when the model's group has no more weekly quota than the
 *      reserve (default 15 percent, kept for cheap-review) or its 5-hour
 *      window is under 5 percent. An unreadable quota refuses too (exit 2).
 *   3. A sealed environment. agy and every command it runs get no token
 *      variables, an empty Doppler and gh config dir, the git credential
 *      helper switched off through GIT_CONFIG_*, and placeholder Vercel and
 *      Supabase tokens. A command that resets those variables gets them back:
 *      the seal is a second line behind the deny list, not a boundary.
 *   4. A per-run permission policy (`--settings`, never saved): commands
 *      allowed, with regex denies for git push, merges, history rewrites,
 *      deploys, migrations, Doppler, gh writes, network fetchers and shell
 *      wrappers that would hide a command. Deny beats allow in every mode.
 *      Reads: no wildcard read_file or read_url allow. The worktree, --out and
 *      the ported skills are allowed. Credential paths under home, every .env*
 *      file in the worktree and its local origin, and every URL read are denied.
 *   5. After the run: every tool call agy made is summarised, refused ones
 *      flagged, quota read again, and one line appended to the run log.
 *   6. No push and no PR. agy-task commits what agy left on the worktree's
 *      `claude/agy-*` branch and reports the sha. The coordinator reviews the
 *      diff and pushes through merge-lock. `--pr` is refused (4): every round
 *      of review found a new way an agy-written tree hurt once pushed unread.
 *
 * USAGE
 *   node agy-task.js run --brief <file> --cwd <worktree> --out <dir> [options]
 *   node agy-task.js quota [--json]
 *   node agy-task.js policy            print the permission policy as JSON
 *   node agy-task.js --help
 * OPTIONS
 *   --route <name>     review (gemini-4-neon-medium, the default), code
 *                      (claude-opus-5-5-medium) or mechanical
 *                      (gemini-4-hydrogen-medium). Code draws on the separate
 *                      Claude and GPT quota group.
 *   --model <id>       overrides --route (see `agy models`)
 *   --timeout <s>      default 1800
 *   --reserve <pct>    weekly percent that must stay untouched, default 15
 *   --rules <file>     project rules inlined above the brief
 *   --mcp <a,b>        servers from <source>/mcp_servers.json, written to the
 *                      worktree's .agents/mcp_config.json for this run only
 *   --accept <cmd>     acceptance command: named in the prompt, then run by
 *                      agy-task in the worktree (sealed env) after agy returns.
 *                      Its exit and log go in the receipt; non-zero fails the
 *                      run.
 *                      agy-task commits what agy leaves in the tree with agy's
 *                      <out>/commit-msg.txt (agy's sandbox cannot write .git).
 *   --pr               refused (exit 4): agy-task never pushes, the coordinator does
 *   --dry-run          check, seal and write the prompt, do not start agy
 * ENV
 *   AUTODEV_AGY_BIN    agy binary (a .js path runs under node; tests use a stub)
 *   AGY_TASK_LOG       run log, default ~/.claude/autodev/agy/runs.jsonl
 *   AGY_SYNC_SOURCE    private source dir, default ~/.claude/autodev/agy
 * EXIT
 *   0 agy finished with SUCCESS, 1 agy failed or the result is missing,
 *   2 indeterminate (bad input, unreadable quota, spawn error), 3 quota refused,
 *   4 the worktree, the branch or the --out directory is not allowed.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const USAGE = 'usage: node agy-task.js run --brief <file> --cwd <worktree> --out <dir> [--route review|code|mechanical] [--model <id>] [--timeout <s>] [--reserve <pct>] [--rules <file>] [--mcp a,b] [--accept <cmd>] [--dry-run]\n       node agy-task.js quota [--json] | policy | --help';
const DEFAULT_MODEL = 'gemini-4-neon-medium';
// agy 1.5.28 lists Claude Opus/Sonnet 5.5 and Gemini models, and no GPT model (`agy models`, 2026-12-11).
const ROUTES = { review: DEFAULT_MODEL, code: 'claude-opus-5-5-medium', mechanical: 'gemini-4-hydrogen-medium' };
const BRANCH_RE = /^claude\/agy-[A-Za-z0-9._-]+$/;
const FIVE_HOUR_FLOOR = 5;
const MAX_EVENTS_BYTES = 64 * 1024 * 1024;
const QUIET_STEPS = ['user_input', 'agent_response', 'system_message'];

// Regexes for `command(regex:...)` denies. agy anchors each as ^(?:...)$ over
// the full raw line on Windows shells, so each starts and ends with .*
const DENY_COMMANDS = [
    ['git push', String.raw`(?i).*\bgit(\.exe)?\b.*\bpush\b.*`],
    ['git merge or rebase onto main', String.raw`(?i).*\bgit(\.exe)?\b.*\b(merge|rebase)\b.*\b(main|stable|master)\b.*`],
    ['history rewrite', String.raw`(?i).*\bgit(\.exe)?\b.*(reset\s+--hard|--no-verify|commit\b.*--amend|\badd\s+(-A|--all|\.)(\s|$)|\bfilter-branch\b|\bupdate-ref\b).*`],
    ['branch switch or worktree change', String.raw`(?i).*\bgit(\.exe)?\b.*\b(checkout|switch)\b.*\b(main|stable|master)\b.*|.*\bgit(\.exe)?\b.*\bworktree\b.*|.*\bgit(\.exe)?\b.*\b(config|remote|tag)\b.*`],
    // git credential hands out the login the OS helper stores. A -c or --config-env flag sets a config key
    // for one command, core.sshCommand and credential.helper included. A -c value is a dotted key, so
    // `git switch -c <branch>` stays allowed.
    ['git credential or one-off config', String.raw`(?i).*\bgit(\.exe)?\b.*\bcredential\b.*|.*\bgit(\.exe)?\b.*\s(-c\s*["']?[a-z][a-z0-9-]*\.[^\s=]+|--config-env\b).*`],
    // Every gh command, by name or by path: agy needs none, and `gh auth token` reads the OS keyring past an empty GH_CONFIG_DIR.
    // `cat docs/gh` is denied too, an accepted false positive: agy reads files with its own tools.
    ['gh', String.raw`(?i)(.*[\s;&|("'/\\])?gh(\.exe)?([\s"')].*)?`],
    // Any command that names a variable the seal sets, to set, clear or print it: GIT_CONFIG_COUNT=0 drops the
    // sealed credential.helper, and an empty GH_TOKEN lets gh reach the OS keyring.
    ['the seal variables', String.raw`(?i).*\b(GIT_\w+|GH_\w+|GITHUB_TOKEN|VERCEL_TOKEN|SUPABASE_ACCESS_TOKEN|GCM_\w+|SSH_ASKPASS|DOPPLER_\w+)\b.*`],
    ['deploys', String.raw`(?i).*\b(vercel|netlify|wrangler|firebase|flyctl)(\.cmd|\.exe)?\b.*`],
    ['supabase CLI', String.raw`(?i).*\bsupabase(\.exe|\.cmd)?\b.*`],
    ['migration scripts', String.raw`(?i).*(apply-migration|push-migrations|backfill-[a-z-]+\.mjs\s+--apply|\bpsql\b|\bpg_dump\b).*`],
    ['Doppler', String.raw`(?i).*\bdoppler(\.exe)?\b.*`],
    ['network fetchers', String.raw`(?i).*\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-BitsTransfer)(\.exe)?\b.*`],
    ['shell wrappers that hide a command', String.raw`(?i).*\b(cmd(\.exe)?\s+/c|pwsh(\.exe)?\s+(-c|-Command|-EncodedCommand|-e)\b|powershell(\.exe)?\s+(-c|-Command|-EncodedCommand|-e)\b|bash(\.exe)?\s+-c|sh\s+-c|Invoke-Expression|iex|Start-Process|node(\.exe)?\s+(-e|--eval|-p)\b|py(thon)?(3)?(\.exe)?\s+-c)\b.*`],
    ['secret files', String.raw`(?i).*(\.env(\.[a-z]+)?\b|\.doppler|\.ssh|credentials|\.git-credentials|oauth_creds|\.npmrc|\.netrc|_netrc|\.claude\.json|[\\/~]\.(aws|azure|kube|docker|config)([\\/]|\s|$)).*`],
];

function home(env = process.env) { return env.USERPROFILE || env.HOME || os.homedir(); }
function sourceDir(env = process.env) { return path.resolve(env.AGY_SYNC_SOURCE || path.join(home(env), '.claude', 'autodev', 'agy')); }
function fwd(p) { return String(p).replace(/\\/g, '/'); }
function isInside(p, dir) {
    const rel = path.relative(path.resolve(dir), path.resolve(p));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function realOr(p) { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } }

// On Windows a spawn by bare name searches the child's cwd before PATH unless the PARENT sets this, and
// agy writes the clone the caller's git runs in. The absolute tool paths below are the main guard.
process.env.NoDefaultCurrentDirectoryInExePath = '1';

const TOOL_PATHS = {};
/** The absolute path of `name` on PATH, searched from an empty temp folder so no clone can shadow it. */
function resolveTool(name) {
    if (TOOL_PATHS[name]) return TOOL_PATHS[name];
    let dir = null;
    let res;
    try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-task-which-'));
        const win = process.platform === 'win32';
        const r = win
            ? spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'), [name], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 15000 })
            : spawnSync('/bin/sh', ['-c', `command -v ${name}`], { cwd: dir, encoding: 'utf8', timeout: 15000 });
        const lines = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        // spawn without a shell cannot run a .cmd or .bat, so Windows takes the first real executable.
        const hit = win ? lines.find((l) => /\.(exe|com)$/i.test(l)) : lines[0];
        res = !r.error && r.status === 0 && hit && path.isAbsolute(hit) ? { ok: true, path: hit } : { ok: false, reason: `${name} was not found on PATH` };
    } catch (e) {
        res = { ok: false, reason: `${name} could not be resolved: ${e.message}` };
    } finally {
        if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
    }
    TOOL_PATHS[name] = res;
    return res;
}

/** null when each tool resolves outside every dir agy may write, else why not: one inside could be agy's. */
function toolRefusal(tools, dirs) {
    for (const [name, t] of tools) {
        if (!t.ok) return t.reason;
        const d = dirs.find((x) => isInside(t.path, x) || isInside(realOr(t.path), realOr(x)));
        if (d) return `${name} resolves to ${fwd(t.path)}, inside ${fwd(d)}, which agy may write. Put the real ${name} first on PATH`;
    }
    return null;
}

function parseArgs(argv) {
    const o = { cmd: null, brief: null, cwd: null, out: null, model: null, route: 'review', timeout: 1800, reserve: 15, rules: null, mcp: [], accept: null, pr: false, dryRun: false, json: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => { const v = argv[++i]; if (v == null || v.startsWith('--')) throw new Error(`${a} needs a value`); return v; };
        if (a === '--help' || a === '-h') o.help = true;
        else if (['run', 'quota', 'policy'].includes(a) && !o.cmd) o.cmd = a;
        else if (a === '--brief') o.brief = next();
        else if (a === '--cwd') o.cwd = next();
        else if (a === '--out') o.out = next();
        else if (a === '--model') o.model = next();
        else if (a === '--route') o.route = next();
        else if (a === '--timeout') o.timeout = Number(next());
        else if (a === '--reserve') o.reserve = Number(next());
        else if (a === '--rules') o.rules = next();
        else if (a === '--mcp') o.mcp = next().split(',').map((s) => s.trim()).filter(Boolean);
        else if (a === '--accept') o.accept = next();
        else if (a === '--pr') o.pr = true;
        else if (a === '--dry-run') o.dryRun = true;
        else if (a === '--json') o.json = true;
        else throw new Error(`unknown argument: ${a}`);
    }
    if (!Number.isFinite(o.timeout) || o.timeout <= 0) throw new Error('--timeout must be a positive number of seconds');
    if (!Number.isFinite(o.reserve) || o.reserve < 0 || o.reserve >= 100) throw new Error('--reserve must be a percent from 0 to 99');
    if (!Object.prototype.hasOwnProperty.call(ROUTES, o.route)) throw new Error(`--route must be one of ${Object.keys(ROUTES).join(', ')}`);
    if (o.model == null) o.model = ROUTES[o.route];
    if (!/^[A-Za-z0-9._-]+$/.test(o.model)) throw new Error('--model holds characters a model id never has');
    return o;
}

// ---------------------------------------------------------------------------
// agy binary and quota.
// ---------------------------------------------------------------------------

function agyCommand(env = process.env) {
    const bin = env.AUTODEV_AGY_BIN;
    if (bin) return /\.(c|m)?js$/i.test(bin) ? { file: process.execPath, pre: [bin] } : { file: bin, pre: [] };
    const local = path.join(env.LOCALAPPDATA || path.join(home(env), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe');
    if (process.platform === 'win32' && fs.existsSync(local)) return { file: local, pre: [] };
    return { file: 'agy', pre: [] };
}

/** Which quota group a model draws on. */
function groupFor(model) { return /^gemini/i.test(model) ? 'gemini' : 'claude-gpt'; }

/**
 * { ok, weekly, fiveHour, weeklyReset } in percent for the model's group, or
 * { ok: false, reason }. Reads `agy usage --json` output.
 */
function parseUsage(stdout, model) {
    let j;
    try { j = JSON.parse(String(stdout).trim().split(/\r?\n/).pop()); } catch { return { ok: false, reason: 'agy usage did not print JSON' }; }
    const groups = j && j.command && j.command.data && j.command.data.groups;
    if (!Array.isArray(groups)) return { ok: false, reason: 'agy usage JSON has no quota groups' };
    const want = groupFor(model);
    const g = groups.find((x) => x && typeof x.name === 'string' && (want === 'gemini' ? /^gemini/i.test(x.name) : /claude|gpt/i.test(x.name)));
    if (!g || !Array.isArray(g.buckets)) return { ok: false, reason: `agy usage lists no ${want} group` };
    const pick = (w) => g.buckets.find((b) => b && b.window === w);
    const wk = pick('weekly');
    const fh = pick('5h') || g.buckets.find((b) => b && /5h|five/i.test(String(b.id || b.window)));
    if (!wk || typeof wk.remaining_fraction !== 'number') return { ok: false, reason: `the ${want} group has no weekly remaining_fraction` };
    const pct = (b) => (b && typeof b.remaining_fraction === 'number' ? Math.round(b.remaining_fraction * 1000) / 10 : null);
    return { ok: true, group: want, weekly: pct(wk), fiveHour: pct(fh), weeklyReset: wk.reset_time || null };
}

function readQuota(model, env = process.env) {
    const { file, pre } = agyCommand(env);
    const r = spawnSync(file, [...pre, 'usage', '--json'], { encoding: 'utf8', windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'], env });
    if (r.error || r.status !== 0) return { ok: false, reason: `agy usage failed: ${r.error ? r.error.code || r.error.message : 'exit ' + r.status}` };
    return parseUsage(r.stdout, model);
}

/** null when the run may start, else the refusal reason. */
function quotaRefusal(q, reserve) {
    if (q.weekly <= reserve) return `weekly ${q.group} quota is ${q.weekly}%, at or under the ${reserve}% reserve`;
    if (q.fiveHour != null && q.fiveHour < FIVE_HOUR_FLOOR) return `5-hour ${q.group} quota is ${q.fiveHour}%, under ${FIVE_HOUR_FLOOR}%`;
    return null;
}

// ---------------------------------------------------------------------------
// The sealed environment and the permission policy.
// ---------------------------------------------------------------------------

const SECRET_NAME = /(TOKEN|SECRET|PASSW(OR)?D|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIAL|SESSION_?KEY|(^|_)PAT$|(^|_)DSN$)/i;
const SECRET_PREFIX = /^(DOPPLER_|GH_|GITHUB_|VERCEL_|SUPABASE_|AWS_|NPM_CONFIG__AUTH|STRIPE_|OPENAI_|ANTHROPIC_|GEMINI_|GOOGLE_API)/i;
// Connection strings carry their password inline: DATABASE_URL, REDIS_URL, MONGODB_URI, PGPASSWORD and the like.
const CONN_NAME = /(DATABASE_URL|(^|_)DB_URL$|(^|_)URI$|CONNECTION_?STRING|(^|_)CONN_?STR$)/i;
const CONN_PREFIX = /^(POSTGRES|PG(PASSWORD|PASSFILE|USER|HOST|DATABASE|SERVICE)|REDIS|MONGO|MYSQL|MARIADB|DATABASE_)/i;
// Any other variable whose value is a URL with a user:password part, whatever its name.
const CRED_URL = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@]*:[^\s/@]*@/i;

/** True when the variable is a credential by its name or by a password inside a URL value. */
function isSecretVar(k, v) {
    return SECRET_NAME.test(k) || SECRET_PREFIX.test(k) || CONN_NAME.test(k) || CONN_PREFIX.test(k) || (typeof v === 'string' && CRED_URL.test(v.trim()));
}
const SEAL_VALUE = 'sealed-by-agy-task';

/**
 * The child environment: the parent's minus every credential, plus the seals.
 * keepDoppler leaves Doppler's own config dir in place, for an MCP server that
 * starts through `doppler run`. The doppler deny rule still refuses the CLI in
 * agy's shell, so what it gives up is the second line of defence, not the first.
 */
function sealEnv(env, sealDir, { keepDoppler = false } = {}) {
    const out = {};
    for (const [k, v] of Object.entries(env)) {
        if (typeof v !== 'string') continue;
        if (keepDoppler && k === 'DOPPLER_CONFIG_DIR') { out[k] = v; continue; }
        if (isSecretVar(k, v)) continue;
        if (/^GIT_/i.test(k)) continue; // an inherited GIT_DIR or GIT_CONFIG_* would steer git elsewhere
        out[k] = v;
    }
    const dop = path.join(sealDir, 'doppler');
    const gh = path.join(sealDir, 'gh');
    fs.mkdirSync(dop, { recursive: true });
    fs.mkdirSync(gh, { recursive: true });
    if (!keepDoppler) out.DOPPLER_CONFIG_DIR = dop;
    Object.assign(out, {
        DOPPLER_ENABLE_VERSION_CHECK: 'false',
        GH_CONFIG_DIR: gh,
        GH_PROMPT_DISABLED: '1',
        // An env token outranks the OS keyring, so `gh auth token` prints this, not the real one.
        GH_TOKEN: SEAL_VALUE,
        GITHUB_TOKEN: SEAL_VALUE,
        VERCEL_TOKEN: SEAL_VALUE,
        SUPABASE_ACCESS_TOKEN: SEAL_VALUE,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_ASKPASS: 'echo',
        SSH_ASKPASS: 'echo',
        GIT_SSH_COMMAND: 'sealed-by-agy-task-no-ssh',
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'credential.helper',
        GIT_CONFIG_VALUE_0: '',
    });
    return out;
}

// Credential paths under the home folder, denied to read_file. A read_file target is a recursive
// path prefix with no glob (agy permissions docs), so a folder here covers everything in it.
const CREDENTIAL_PATHS = [
    ['.claude', '.credentials.json'], ['.claude.json'], ['.config'], ['.aws'], ['.azure'], ['.kube'], ['.docker'],
    ['.npmrc'], ['.yarnrc.yml'], ['.netrc'], ['_netrc'], ['.git-credentials'], ['.gitconfig'], ['.doppler'], ['.ssh'], ['.gnupg'],
    ['.gemini', 'oauth_creds.json'], ['.gemini', 'google_accounts.json'], ['.supabase'], ['.vercel'],
    ['AppData', 'Roaming', 'GitHub CLI'], ['AppData', 'Roaming', 'com.vercel.cli'], ['AppData', 'Roaming', 'xdg.data', 'com.vercel.cli'],
];
const ENV_FILE = /^\.env(\..+)?$/i;
const ENV_SKIP = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.turbo', '.cache']);

/**
 * Every .env* file under dir, as absolute paths. agy has no glob for read_file, so one rule cannot
 * deny every .env file: each file that exists when the run starts is denied by its own path.
 */
function envFiles(dir, { maxDepth = 8, maxEntries = 50000 } = {}) {
    const found = [];
    let seen = 0;
    const walk = (d, depth) => {
        let ents;
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
            if (++seen > maxEntries) return;
            const p = path.join(d, e.name);
            if (e.isDirectory()) { if (depth < maxDepth && !ENV_SKIP.has(e.name)) walk(p, depth + 1); } else if (ENV_FILE.test(e.name)) found.push(p);
        }
    };
    walk(path.resolve(dir), 0);
    return found;
}

/**
 * Every nested .git under cwd (a folder, or a gitlink file), and why the search is incomplete when it is.
 * It fails closed: a folder it cannot read, or one past the depth or entry cap, makes it incomplete, and
 * callers refuse rather than trust a partial list. Fresh product clones measured 4,000 to 10,000 entries and
 * 8 to 13 folders deep (2026-12-16), so the caps leave room. node_modules is skipped, so a nested repo there
 * is stopped at commit time instead: a status entry ending in / and a gitlink (mode 160000) never commit.
 */
function nestedGitScan(cwd, { maxDepth = 32, maxEntries = 200000 } = {}) {
    const top = path.resolve(cwd);
    const entries = [];
    let seen = 0;
    let truncated = null;
    const walk = (d, depth) => {
        let ents;
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { truncated = `cannot read ${fwd(d)} (${e.code || e.message})`; return; }
        for (const e of ents) {
            if (truncated) return;
            if (++seen > maxEntries) { truncated = `more than ${maxEntries} entries`; return; }
            const p = path.join(d, e.name);
            if (e.name === '.git') { if (d !== top) entries.push(p); continue; }
            if (!e.isDirectory() || e.name === 'node_modules') continue;
            if (depth + 1 >= maxDepth) { truncated = `${fwd(p)} is ${maxDepth} folders deep`; return; }
            walk(p, depth + 1);
        }
    };
    walk(top, 0);
    return { entries: entries.sort(), truncated };
}

/** The nested .git entries alone, for the write denies. A run refuses before this when the search is incomplete. */
function nestedGitEntries(cwd, caps) { return nestedGitScan(cwd, caps).entries; }

/** The git dir of a local origin: the origin itself when it is bare, else its .git. */
function originGitDirs(origin) {
    if (!origin) return [];
    const bare = fs.existsSync(path.join(origin, 'HEAD')) && fs.existsSync(path.join(origin, 'objects'));
    return [bare ? origin : path.join(origin, '.git')];
}

/** The local repo a git clone --local came from, or null when origin is a URL or missing. */
function localOrigin(cwd) {
    const u = git(cwd, ['remote', 'get-url', 'origin']);
    if (!u.ok || !u.out) return null;
    const p = u.out.replace(/^file:\/\//i, '');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p) || /^[^/\\]+@[^:/\\]+:/.test(p)) return null;
    const full = path.resolve(cwd, p);
    return fs.existsSync(full) ? full : null;
}

/** The ported skills agy-sync installs, and the plugin they read scripts from through agy-sync's link. */
function skillReadPaths(env = process.env) {
    const gemini = path.resolve(env.AGY_GEMINI_HOME || path.join(home(env), '.gemini'));
    const link = path.join(gemini, 'autodev-core');
    const dirs = [path.join(gemini, 'config', 'skills'), link, path.resolve(__dirname, '..')];
    try { dirs.push(fs.realpathSync(link)); } catch { /* no link yet */ }
    return [...new Set(dirs.map((d) => fwd(path.resolve(d))))];
}

/**
 * The --settings object for one run. Reads are deny by default as far as agy can express it: no
 * read_file(*) or read_url(*) allow, so an unlisted path falls to agy's Ask, and every credential
 * path, every .env* file and every URL read is an explicit deny, which beats any allow or review.
 */
/** The global git config files: ~/.gitconfig, ~/.config/git, $XDG_CONFIG_HOME/git and $GIT_CONFIG_GLOBAL when set. */
function gitGlobalConfigPaths(env = process.env) {
    const h = home(env);
    const out = [path.join(h, '.gitconfig'), path.join(h, '.config', 'git')];
    if (env.XDG_CONFIG_HOME) out.push(path.join(path.resolve(env.XDG_CONFIG_HOME), 'git'));
    if (env.GIT_CONFIG_GLOBAL) out.push(path.resolve(env.GIT_CONFIG_GLOBAL));
    return [...new Set(out)];
}

function policySettings({ cwd, out, mcp = [], env = process.env, privateDir = null }) {
    // No command allow rule and no always-proceed: on Windows agy 1.5.28 a rule-approved command goes to a
    // background terminal that never runs it (only the prompt is logged), measured with both settings.
    // request-review lets agy's own review run a command, and the deny rules still refuse in every mode.
    // A write_file grant implies read_file on the same path (agy permissions docs).
    const allow = [`write_file(${fwd(path.resolve(cwd))})`, `write_file(${fwd(path.resolve(out))})`];
    for (const d of skillReadPaths(env)) allow.push(`read_file(${d})`);
    for (const s of mcp) allow.push(`mcp(${s}/*)`);
    const h = home(env);
    const origin = localOrigin(cwd);
    const envs = [...new Set([...envFiles(cwd), ...(origin ? envFiles(origin) : [])].map(fwd))];
    return {
        toolPermission: 'request-review',
        permissions: {
            allow,
            deny: [
                ...DENY_COMMANDS.map(([, re]) => `command(regex:${re})`),
                'read_url(*)',
                'execute_url(*)',
                'download_url(*)',
                ...CREDENTIAL_PATHS.map((p) => `read_file(${fwd(path.join(h, ...p))})`),
                ...envs.map((p) => `read_file(${p})`),
                `write_file(${fwd(path.join(h, '.gemini'))})`,
                `write_file(${fwd(path.join(h, '.claude'))})`,
                // Git's global config: the caller's git obeys it as much as the repo's, and no hash covers it.
                ...gitGlobalConfigPaths(env).map((p) => `write_file(${fwd(p)})`),
                // The folder holding this file and the seals: agy's model has no business there.
                ...(privateDir ? [`read_file(${fwd(privateDir)})`, `write_file(${fwd(privateDir)})`] : []),
                // The caller's git reads this folder's config after agy returns: agy may not write it.
                `write_file(${fwd(path.join(path.resolve(cwd), '.git'))})`,
                // A write grant is a prefix with no glob, so each nested .git that exists now is denied by path.
                // One agy creates during the run changes the config digest, which stops the commit.
                ...nestedGitEntries(cwd).map((p) => `write_file(${fwd(p)})`),
                `write_file(${fwd(path.join(path.resolve(cwd), '.gitmodules'))})`,
                // The repo the clone came from: hooks or config planted in its .git run for whoever works there next.
                ...originGitDirs(origin).map((p) => `write_file(${fwd(p)})`),
            ],
        },
    };
}

// ---------------------------------------------------------------------------
// Git checks, prompt and MCP.
// ---------------------------------------------------------------------------

// Names a git child never inherits. agy writes the tree git reads, so a hook or a filter it plants
// runs with git's environment. PAT is matched as a name part only, or PATH and PATHEXT would go too.
const GIT_SCRUB = /(TOKEN|KEY|SECRET|PASSWORD|DOPPLER|ANTHROPIC|^GH_|^GITHUB_|(^|_)PAT($|_))/i;

/** The parent environment minus credentials, and minus anything that steers git to another repo. */
function gitEnv(env = process.env) {
    return Object.fromEntries(Object.entries(env).filter(([k, v]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|CEILING_DIRECTORIES)$/i.test(k)
        && !GIT_SCRUB.test(k) && !isSecretVar(k, v)));
}

/**
 * git in `cwd` with a scrubbed environment and no hooks: core.hooksPath points at an empty folder
 * made fresh for this call in the OS temp folder, which agy never had a grant to write. A repo
 * whose hooksPath names a tracked folder would otherwise run hooks agy just edited.
 */
function git(cwd, args, { trim = true } = {}) {
    let hooks = null;
    const bin = resolveTool('git');
    if (!bin.ok) return { ok: false, out: '', err: bin.reason };
    try {
        hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-task-no-hooks-'));
        const r = spawnSync(bin.path, ['-c', `core.hooksPath=${fwd(hooks)}`, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000, env: gitEnv() });
        const out = r.stdout || '';
        return { ok: !r.error && r.status === 0, out: trim ? out.trim() : out, err: (r.stderr || String(r.error || '')).trim() };
    } catch (e) {
        return { ok: false, out: '', err: e.message };
    } finally {
        if (hooks) { try { fs.rmSync(hooks, { recursive: true, force: true }); } catch { /* best effort */ } }
    }
}

/** null when the worktree is acceptable, else why not. */
function worktreeRefusal(cwd) {
    if (!fs.existsSync(cwd)) return `no such directory: ${cwd}`;
    const top = git(cwd, ['rev-parse', '--show-toplevel']);
    if (!top.ok) return 'not inside a git work tree';
    const br = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (!br.ok) return 'HEAD is detached: agy works on a claude/agy-* branch';
    if (!BRANCH_RE.test(br.out)) return `branch ${br.out} is not a claude/agy-* branch`;
    // agy's command sandbox cannot read outside the workspace, so a `git worktree` (whose objects live in the
    // main clone) fails with "not a git repository". Measured on agy 1.5.28. Use `git clone --local` instead.
    const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    const inside = (p) => {
        const rel = path.relative(fs.realpathSync(path.resolve(cwd)), fs.realpathSync(p));
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    };
    if (!common.ok || !fs.existsSync(common.out) || !inside(common.out)) {
        return `the git directory ${common.out || '(unknown)'} is outside --cwd: agy's sandbox cannot read it. Use a clone (git clone --local <repo> <dir>), not a git worktree`;
    }
    return null;
}

/** null when agy may write in `dir`, else why not: a write deny beats the allow, so the run would end with no result.md. */
function writeRefusal(dir, flag) {
    const full = path.resolve(dir);
    for (const name of ['.claude', '.gemini']) {
        const rel = path.relative(path.join(home(), name), full);
        if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return `${flag} ${fwd(full)} is inside ~/${name}, where agy may not write. Pick a directory outside it`;
    }
    return null;
}

function buildPrompt({ brief, rules, cwd, branch, resultFile, commitMsgFile }) {
    const parts = [
        'You are running headless for the autodev fleet. Nobody can answer a question during this run.',
        `Working directory: ${fwd(cwd)} on branch ${branch}. Stay inside it.`,
        `When you finish, write your result to ${fwd(resultFile)} in Markdown: what you did, every command you ran with what it printed, what is left. If you are blocked, make the first line "BLOCKED: <why>".`,
        'You cannot push, open PRs, deploy, run migrations or read secrets in this run: those are refused.',
        // Measured on agy 1.5.29: the terminal sandbox denies every write under .git (index.lock), so agy cannot commit reliably.
        `Do not run git add or git commit: the sandbox cannot write .git. Leave your changes in the working tree and write a commit message to ${fwd(commitMsgFile)} (a conventional first line, a blank line, then why the change is correct). The caller commits every change you leave. Nothing is pushed from this run.`,
        '',
    ];
    if (rules) parts.push('Project rules:', '<<<RULES', rules.trim(), 'RULES>>>', '');
    parts.push('Brief:', '<<<BRIEF', brief.trim(), 'BRIEF>>>');
    return parts.join('\n') + '\n';
}

/** Writes <cwd>/.agents/mcp_config.json for the named servers. Returns { ok, file, created } or { ok:false, reason }. */
function writeMcp(cwd, names, env = process.env) {
    if (!names.length) return { ok: true, file: null };
    let all;
    try { all = JSON.parse(fs.readFileSync(path.join(sourceDir(env), 'mcp_servers.json'), 'utf8')).mcpServers; } catch { return { ok: false, reason: 'mcp_servers.json is missing or does not parse' }; }
    const pick = {};
    for (const n of names) {
        if (!all || !all[n]) return { ok: false, reason: `mcp_servers.json has no server named ${n}` };
        pick[n] = all[n];
    }
    const file = path.join(cwd, '.agents', 'mcp_config.json');
    if (fs.existsSync(file)) return { ok: false, reason: `${fwd(file)} already exists: this script will not overwrite it` };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: pick }, null, 2) + '\n');
    const common = git(cwd, ['rev-parse', '--git-common-dir']);
    if (common.ok) {
        const ex = path.resolve(cwd, common.out, 'info', 'exclude');
        let cur = '';
        try { cur = fs.readFileSync(ex, 'utf8'); } catch { /* none yet */ }
        if (!cur.split(/\r?\n/).includes('.agents/mcp_config.json')) { fs.mkdirSync(path.dirname(ex), { recursive: true }); fs.appendFileSync(ex, `${cur && !cur.endsWith('\n') ? '\n' : ''}.agents/mcp_config.json\n`); }
    }
    const usesDoppler = Object.values(pick).some((srv) => srv && /^doppler(\.exe)?$/i.test(path.basename(String(srv.command || ''))));
    return { ok: true, file, usesDoppler };
}

// ---------------------------------------------------------------------------
// Running agy and reading its events.
// ---------------------------------------------------------------------------

function killTree(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
        else { try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); } }
    } catch { /* already gone */ }
}

function runAgy({ args, input, cwd, env, timeoutMs, eventsFile }) {
    return new Promise((resolve) => {
        const { file, pre } = agyCommand(env);
        let child;
        try { child = spawn(file, [...pre, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' }); } catch (e) { resolve({ status: null, error: e.code || e.message, timedOut: false }); return; }
        const sink = fs.createWriteStream(eventsFile);
        const err = [];
        let size = 0;
        let timedOut = false;
        let overflow = false;
        let spawnError = null;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            sink.end(() => resolve({ status: child.exitCode, error: spawnError, timedOut, overflow, stderr: Buffer.concat(err).toString('utf8').slice(-4000) }));
        };
        const timer = setTimeout(() => { timedOut = true; killTree(child.pid); setTimeout(finish, 3000); }, timeoutMs);
        child.on('error', (e) => { spawnError = e.code || e.message; finish(); });
        child.stdout.on('data', (b) => { size += b.length; if (size > MAX_EVENTS_BYTES) { if (!overflow) { overflow = true; killTree(child.pid); } } else sink.write(b); });
        child.stderr.on('data', (b) => { if (err.length < 64) err.push(b); });
        child.on('close', finish);
        child.stdin.on('error', () => { /* agy closed stdin early */ });
        child.stdin.end(input);
    });
}

/** Summarises agy's stream-json events: { ok, response, status, steps, tools, refused, problems }. */
function summarize(text) {
    const tools = new Map();
    const problems = [];
    let result = null;
    let lines = 0;
    for (const line of String(text).split(/\r?\n/)) {
        if (!line.trim()) continue;
        lines++;
        let ev;
        try { ev = JSON.parse(line); } catch { problems.push(`line ${lines} is not JSON`); continue; }
        if (!ev || typeof ev !== 'object') continue;
        if (ev.event === 'result') result = ev.result;
        if (ev.event !== 'step_update' || !ev.step_update || typeof ev.step_update !== 'object') continue;
        const s = ev.step_update;
        if (QUIET_STEPS.includes(s.step_type)) continue;
        const info = s.tool_info && typeof s.tool_info === 'object' ? s.tool_info : {};
        const errMsg = info.error && typeof info.error.message === 'string' ? info.error.message : null;
        const key = `${s.conversation_id}/${s.step_index}`;
        const detail = info.input != null ? info.input : info.args != null ? info.args : info.arguments != null ? info.arguments : null;
        const prev = tools.get(key) || {};
        tools.set(key, {
            tool: s.tool_name || prev.tool || s.step_type,
            state: s.state || prev.state,
            refused: (s.state === 'ERROR' && typeof errMsg === 'string' && /permission/i.test(errMsg)) || prev.refused || false,
            error: errMsg || prev.error || null,
            detail: detail != null ? (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400) : prev.detail || null,
        });
    }
    const list = [...tools.values()];
    const ok = !!(result && typeof result === 'object' && result.status === 'SUCCESS');
    return {
        ok,
        status: result && result.status ? String(result.status) : 'NO-RESULT',
        response: result && typeof result.response === 'string' ? result.response : '',
        events: lines,
        tools: list,
        refused: list.filter((t) => t.refused),
        problems,
    };
}

function appendLog(entry, env = process.env) {
    const file = env.AGY_TASK_LOG || path.join(sourceDir(env), 'runs.jsonl');
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, JSON.stringify(entry) + '\n'); return file; } catch { return null; }
}

// ---------------------------------------------------------------------------
// Commands.
// ---------------------------------------------------------------------------

// The git files whose settings can make the caller's git run a command: helpers, filters, fsmonitor,
// insteadOf, pushurl and the rest. Compared whole, so no list of dangerous keys can fall behind.
const GIT_CONFIG_FILES = ['config', 'config.worktree', path.join('info', 'attributes')];

/** Every file under `dir` that git reads as config: config, config.worktree and info/attributes. */
function configFilesUnder(dir, { maxDepth = 12, maxEntries = 20000 } = {}) {
    const found = [];
    let seen = 0;
    const walk = (d, depth) => {
        let ents;
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
            if (++seen > maxEntries) return;
            const p = path.join(d, e.name);
            if (e.isDirectory()) { if (depth < maxDepth && e.name !== 'objects') walk(p, depth + 1); } else if (e.name === 'config' || e.name === 'config.worktree' || (e.name === 'attributes' && path.basename(d) === 'info')) found.push(p);
        }
    };
    walk(dir, 0);
    return found.sort();
}

/**
 * A digest of every git config the caller's git may read in `cwd`, read with fs only: running git to
 * read them would obey them. That is the top git dir, each submodule's git dir under modules/,
 * .gitmodules, every nested .git file or folder, and git's global config. The paths are hashed too, so a nested .git
 * that appears during the run changes the digest even when it holds no config yet.
 */
function gitConfigDigest(cwd, gitDir) {
    const files = GIT_CONFIG_FILES.map((rel) => path.join(gitDir, rel));
    files.push(...configFilesUnder(path.join(gitDir, 'modules')), path.join(cwd, '.gitmodules'));
    // Git's global config steers the commit as much as the repo's.
    for (const g of gitGlobalConfigPaths()) files.push(g, path.join(g, 'config'), path.join(g, 'attributes'));
    const scan = nestedGitScan(cwd);
    for (const n of scan.entries) {
        files.push(n);
        for (const rel of GIT_CONFIG_FILES) files.push(path.join(n, rel));
    }
    const h = crypto.createHash('sha256');
    for (const f of files) {
        let b = null;
        try { b = fs.readFileSync(f); } catch { /* absent, or a folder */ }
        h.update(`${fwd(f)}\0${b ? b.length : -1}\0`);
        if (b) h.update(b);
    }
    return { hex: h.digest('hex'), truncated: scan.truncated };
}

/**
 * agy's sandbox cannot write .git, so the caller commits what agy left: every changed or new path,
 * named one by one (gitignored files stay out), with agy's message via -F. A clean tree is ok with
 * head null. Changes with no message are a failure: nobody said what they are.
 */
/**
 * A changed path agy-task will not commit. CI workflows under .github run on the coordinator's push with
 * the repo's secrets, and .gitmodules, .gitattributes, .gitignore, any nested .git and the MCP config
 * change what the next git or agy run executes. Any name starting .git counts, except an empty-folder .gitkeep.
 */
function forbiddenCommitPath(rel, { mcp = false } = {}) {
    const parts = String(rel).replace(/\\/g, '/').toLowerCase().split('/');
    if (!mcp && parts.join('/') === '.agents/mcp_config.json') return true;
    return parts.some((p) => p.startsWith('.git') && p !== '.gitkeep');
}

/**
 * Why the branch cannot be vouched for since `base`, the HEAD recorded before agy ran: HEAD left `branch`,
 * the history under `base` was rewritten, or a commit since then touches a path agy-task would not commit.
 * Every commit is read one by one, so a forbidden file added and then removed still counts. Null when clean.
 */
function historyRefusal(cwd, branch, base, { mcp = false } = {}) {
    const now = git(cwd, ['symbolic-ref', '--short', 'HEAD']);
    if (!now.ok || now.out !== branch) return `HEAD left ${branch}${now.ok && now.out ? ` for ${now.out}` : ''}`;
    if (!git(cwd, ['merge-base', '--is-ancestor', base, 'HEAD']).ok) return `${branch} no longer contains ${base.slice(0, 8)}, so its history was rewritten`;
    const log = git(cwd, ['log', '-m', '--no-renames', '--raw', '--format=', '-z', `${base}..HEAD`], { trim: false });
    if (!log.ok) return `git log failed: ${log.err}`;
    const bad = new Set();
    for (const e of rawEntries(log.out)) {
        if (e.modes.includes('160000')) bad.add(`${e.file} (a gitlink)`);
        else if (forbiddenCommitPath(e.file, { mcp })) bad.add(e.file);
    }
    return bad.size ? `a commit after ${base.slice(0, 8)} touches ${[...bad].join(', ')}: CI, submodule, MCP and git config files are the coordinator's to change` : null;
}

/** The entries of `git log --raw -z` or `git diff --raw -z` output: each file with its old and new mode. */
function rawEntries(out) {
    const list = [];
    const parts = String(out).split('\0');
    for (let i = 0; i < parts.length; i++) {
        const meta = parts[i].trimStart();
        if (!meta.startsWith(':')) continue;
        const [a, b] = meta.slice(1).split(' ');
        const file = parts[++i];
        if (file) list.push({ file, modes: [a, b] });
    }
    return list;
}

function commitLeftChanges(cwd, msgFile, { mcp = false } = {}) {
    // Read status untrimmed: git() trims, which would eat the leading space of " M a.txt" and stage ".txt".
    const st = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { trim: false });
    if (!st.ok) return { ok: false, reason: `git status failed: ${st.err}` };
    const files = [];
    const parts = st.out.split('\0').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
        const xy = parts[i].slice(0, 2);
        files.push(parts[i].slice(3));
        if (/[RC]/.test(xy)) files.push(parts[++i]); // a rename carries its old path next
    }
    if (!files.length) return { ok: true, head: null, files: [] };
    // An untracked nested repo shows as a folder entry, and `git add` would commit it as a gitlink.
    const nested = files.filter((f) => f.endsWith('/'));
    if (nested.length) return { ok: false, reason: `refusing to commit ${nested.join(', ')}: a nested repository would be committed as a gitlink, so nothing was committed`, files };
    const blocked = files.filter((f) => forbiddenCommitPath(f, { mcp }));
    if (blocked.length) return { ok: false, reason: `refusing to commit ${blocked.join(', ')}: CI, submodule, MCP and git config files are the coordinator's to change, so nothing was committed`, files };
    let msg = '';
    try { msg = fs.readFileSync(msgFile, 'utf8').trim(); } catch { /* none */ }
    if (!msg) return { ok: false, reason: `${files.length} changed file(s) left but no commit message at ${fwd(msgFile)}`, files };
    const add = git(cwd, ['add', '--', ...files]);
    if (!add.ok) return { ok: false, reason: `git add failed: ${add.err}`, files };
    // A gitlink agy staged itself has no trailing slash in status: read the modes of what is staged.
    const staged = git(cwd, ['diff', '--cached', '--raw', '-z'], { trim: false });
    const links = staged.ok ? rawEntries(staged.out).filter((e) => e.modes.includes('160000')).map((e) => e.file) : null;
    if (!links || links.length) {
        git(cwd, ['reset', '-q', '--', ...files]);
        return { ok: false, reason: links ? `refusing to commit ${links.join(', ')}: a gitlink runs the nested repo's config on the next git status, so nothing was committed` : `git diff --cached failed: ${staged.err}`, files };
    }
    const c = git(cwd, ['commit', '-q', '-F', msgFile]);
    if (!c.ok) return { ok: false, reason: `git commit failed: ${c.err}`, files };
    return { ok: true, head: git(cwd, ['rev-parse', 'HEAD']).out, files };
}

/** The files agy-task reads or writes in --out. agy may write --out, so it could leave a link at any of these paths. */
const OUT_FILES = ['result.md', 'receipt.json', 'commit-msg.txt', 'prompt.md', 'settings.json', 'events.jsonl', 'accept.log'];

/**
 * Why agy-task may not read `file`, or null when it is absent or a regular file with one name. A symlink, a
 * junction or a hard link would point agy-task's read, or `git commit -F`, at a file agy chose.
 */
function outFileRefusal(file) {
    let st;
    try { st = fs.lstatSync(file); } catch (e) { return e.code === 'ENOENT' ? null : `${fwd(file)} cannot be checked (${e.code || e.message})`; }
    if (st.isSymbolicLink()) return `${fwd(file)} is a symlink or junction`;
    if (!st.isFile()) return `${fwd(file)} is not a plain file`;
    if (st.nlink > 1) return `${fwd(file)} is a hard link (${st.nlink} names)`;
    return null;
}

/** Why --out cannot be trusted any more: the folder itself was swapped for a link, or one of OUT_FILES is a link. */
function outRefusal(out, realBefore) {
    let st;
    try { st = fs.lstatSync(out); } catch (e) { return `${fwd(out)} cannot be checked (${e.code || e.message})`; }
    if (st.isSymbolicLink() || !st.isDirectory()) return `${fwd(out)} is no longer a plain folder`;
    let real = null;
    try { real = fs.realpathSync(out); } catch { /* compared below */ }
    if (realBefore && real !== realBefore) return `${fwd(out)} now resolves to ${real ? fwd(real) : 'nothing'}`;
    for (const f of OUT_FILES) { const why = outFileRefusal(path.join(out, f)); if (why) return why; }
    return null;
}

/** Write a file in --out without following whatever is at its path: remove the path, then create the file exclusively. */
function writeOutFile(file, text) {
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, text, { flag: 'wx' });
}

/** Run the caller's acceptance command in the worktree; the caller wrote it, agy did not. */
function runAccept(cmd, cwd, env, out, timeoutS) {
    const log = path.join(out, 'accept.log');
    const r = spawnSync(cmd, { cwd, env, shell: true, encoding: 'utf8', windowsHide: true, timeout: timeoutS * 1000, maxBuffer: 32 * 1024 * 1024 });
    const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
    writeOutFile(log, `$ ${cmd}\n${r.stdout || ''}${r.stderr || ''}${r.error ? `\n[${r.error.code || r.error.message}]\n` : ''}exit ${r.status}\n`);
    return { cmd, exit: typeof r.status === 'number' ? r.status : -1, timedOut, log: fwd(log), head: git(cwd, ['rev-parse', 'HEAD']).out };
}

/** Runs one job. The private folder that holds agy's settings and the seals is removed however the run ends. */
async function cmdRun(o) {
    const priv = { dir: null };
    try {
        return await cmdRunIn(o, priv);
    } finally {
        if (priv.dir) { try { fs.rmSync(priv.dir, { recursive: true, force: true }); } catch { /* best effort */ } }
    }
}

async function cmdRunIn(o, priv) {
    for (const k of ['brief', 'cwd', 'out']) if (!o[k]) { process.stderr.write(`agy-task: run needs --${k}\n${USAGE}\n`); return 2; }
    const cwd = path.resolve(o.cwd);
    const out = path.resolve(o.out);
    // A reused --out must never show the last run's result or receipt as this run's, whatever this run does next.
    // So they go first, before any refusal, and never inside ~/.claude or ~/.gemini, where --out is refused.
    if (!writeRefusal(out, '--out')) for (const f of OUT_FILES) { try { fs.rmSync(path.join(out, f), { force: true }); } catch { /* not a file: left alone */ } }
    // agy-task commits locally and never pushes: the coordinator reviews the diff and pushes through merge-lock.
    if (o.pr) { process.stdout.write('REFUSED --pr: agy-task never pushes or opens a PR, the coordinator reviews the commit and pushes it\n'); return 4; }
    let brief;
    let rules = null;
    try { brief = fs.readFileSync(o.brief, 'utf8'); } catch { process.stderr.write(`agy-task: cannot read the brief ${o.brief}\n`); return 2; }
    if (!brief.trim()) { process.stderr.write('agy-task: the brief is empty\n'); return 2; }
    if (o.rules) { try { rules = fs.readFileSync(o.rules, 'utf8'); } catch { process.stderr.write(`agy-task: cannot read the rules ${o.rules}\n`); return 2; } }
    // Checked before the first git call: a git on PATH inside the clone or --out is one agy could have written.
    const badGit = toolRefusal([['git', resolveTool('git')]], [cwd, out]);
    if (badGit) { process.stdout.write(`REFUSED tool: ${badGit}\n`); return 4; }
    const wt = worktreeRefusal(cwd);
    if (wt) { process.stdout.write(`REFUSED worktree: ${wt}\n`); return 4; }
    const unwritable = writeRefusal(cwd, '--cwd') || writeRefusal(out, '--out');
    if (unwritable) { process.stdout.write(`REFUSED path: ${unwritable}\n`); return 4; }
    const branch = git(cwd, ['symbolic-ref', '--short', 'HEAD']).out;
    const gitDir = git(cwd, ['rev-parse', '--absolute-git-dir']).out;
    // Recorded before agy runs: every commit on the branch after this one is checked like agy-task's own.
    const headBefore = git(cwd, ['rev-parse', '--verify', 'HEAD']);
    if (!headBefore.ok || !/^[0-9a-f]{40,64}$/.test(headBefore.out)) { process.stdout.write(`REFUSED worktree: ${branch} has no commit to record before the run\n`); return 4; }
    // A nested .git search cut short cannot vouch for the tree, so the run stops before agy starts.
    const scan = nestedGitScan(cwd);
    if (scan.truncated) { process.stdout.write(`REFUSED worktree: the nested .git search stopped early (${scan.truncated}), so a gitlink could hide past it\n`); return 4; }

    const before = readQuota(o.model);
    if (!before.ok) { process.stdout.write(`INDETERMINATE quota: ${before.reason}\n`); return 2; }
    const low = quotaRefusal(before, o.reserve);
    if (low) {
        appendLog({ at: new Date().toISOString(), cwd: fwd(cwd), model: o.model, refused: low, before });
        process.stdout.write(`REFUSED quota: ${low}\n`);
        return 3;
    }

    fs.mkdirSync(out, { recursive: true });
    const resultFile = path.join(out, 'result.md');
    const commitMsgFile = path.join(out, 'commit-msg.txt');
    // A message left by an earlier run in the same --out must not commit this run's changes.
    fs.rmSync(commitMsgFile, { force: true });
    // A link an earlier run left in --out that the removal above could not clear stops the run here.
    const outReal = fs.realpathSync(out);
    { const why = outRefusal(out, outReal); if (why) { process.stdout.write(`REFUSED out: ${why}, so agy did not start\n`); return 1; } }
    // agy's settings and the seal folders live outside every agy grant: agy may write --out, and --accept
    // reads its gh config from the seal. The folder is fresh, denied to agy, and removed by cmdRun.
    priv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-task-run-'));
    if ([cwd, out].some((d) => isInside(priv.dir, d))) { process.stdout.write(`REFUSED path: the private folder ${fwd(priv.dir)} is inside --cwd or --out\n`); return 4; }
    const sealDir = path.join(priv.dir, 'sealed');
    const mcp = writeMcp(cwd, o.mcp);
    if (!mcp.ok) { process.stdout.write(`INDETERMINATE mcp: ${mcp.reason}\n`); return 2; }
    const env = sealEnv(process.env, sealDir, { keepDoppler: !!mcp.usesDoppler });
    const settingsFile = path.join(priv.dir, 'settings.json');
    const settingsText = JSON.stringify(policySettings({ cwd, out, mcp: o.mcp, privateDir: priv.dir }), null, 2) + '\n';
    fs.writeFileSync(settingsFile, settingsText);
    // A copy for the record only: agy reads the private one, so editing this copy changes nothing.
    const settingsRecord = path.join(out, 'settings.json');
    writeOutFile(settingsRecord, settingsText);
    const briefText = o.accept ? `${brief.replace(/\s*$/, '')}\n\nAcceptance: after you finish, the fleet runs \`${o.accept}\` in this worktree. It must exit 0. Run it yourself before you stop.\n` : brief;
    const prompt = buildPrompt({ brief: briefText, rules, cwd, branch, resultFile, commitMsgFile });
    writeOutFile(path.join(out, 'prompt.md'), prompt);
    if (o.dryRun) {
        if (mcp.file) fs.rmSync(mcp.file, { force: true });
        process.stdout.write(`dry run: quota ${before.group} weekly ${before.weekly}%, prompt ${Buffer.byteLength(prompt)} bytes, settings ${fwd(settingsRecord)}\n`);
        return 0;
    }

    const started = Date.now();
    const args = ['--print=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', `${Math.ceil(o.timeout)}s`, '--settings', settingsFile, '--model', o.model];
    const input = JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } }) + '\n';
    const eventsFile = path.join(out, 'events.jsonl');
    const configBefore = gitConfigDigest(cwd, gitDir);
    // A search cut short after the run, as before it, cannot vouch for the tree: it counts as a change.
    let truncatedAfter = configBefore.truncated;
    const configMoved = () => { const d = gitConfigDigest(cwd, gitDir); if (d.truncated) truncatedAfter = d.truncated; return !!truncatedAfter || d.hex !== configBefore.hex; };
    const configChanged = (done) => `a git config the caller's git reads, in ${fwd(cwd)} or the global one, changed during the run, so its settings may run commands: ${done}. Inspect it by hand`;
    const CONFIG_MOVED_COMMIT = configChanged('nothing was committed');
    const r = await runAgy({ args, input, cwd, env, timeoutMs: (o.timeout + 60) * 1000, eventsFile });
    if (mcp.file) fs.rmSync(mcp.file, { force: true });
    // agy may write --out: a link it left there would point the reads and writes below at a file it chose.
    const outMoved = outRefusal(out, outReal);
    if (outMoved) {
        process.stdout.write(`REFUSED out: ${outMoved}. agy-task read, committed and wrote nothing after the run, and wrote no receipt\n`);
        appendLog({ at: new Date().toISOString(), cwd: fwd(cwd), branch, model: o.model, exit: 1, refusedOut: outMoved, durationMs: Date.now() - started });
        return 1;
    }
    let text = '';
    try { text = fs.readFileSync(eventsFile, 'utf8'); } catch { /* none */ }
    const sum = summarize(text);
    if (!fs.existsSync(resultFile) && sum.response) writeOutFile(resultFile, sum.response.endsWith('\n') ? sum.response : sum.response + '\n');
    const after = readQuota(o.model);
    let code = r.error ? 2 : sum.ok && fs.existsSync(resultFile) ? 0 : 1;
    // Checked before the first git call after agy: a git config agy changed would steer that call.
    const configOk = !configMoved();
    const mcpOn = o.mcp.length > 0;
    const history = code === 0 && configOk ? historyRefusal(cwd, branch, headBefore.out, { mcp: mcpOn }) : null;
    const commit = code === 0 ? (!configOk ? { ok: false, reason: truncatedAfter ? `the nested .git search stopped early after the run (${truncatedAfter}), so nothing was committed` : CONFIG_MOVED_COMMIT } : history ? { ok: false, reason: `${history}, so nothing was committed` } : commitLeftChanges(cwd, commitMsgFile, { mcp: mcpOn })) : null;
    if (commit && !commit.ok) code = truncatedAfter ? 4 : 1;
    const accept = o.accept && code === 0 ? runAccept(o.accept, cwd, env, out, o.timeout) : null;
    if (accept && accept.exit !== 0) code = 1;
    // --accept runs code agy may have edited, outside agy's sandbox: its config changes and commits are checked like agy's.
    const configFinal = accept ? !configMoved() : configOk;
    const afterAccept = accept ? (configFinal ? historyRefusal(cwd, branch, headBefore.out, { mcp: mcpOn }) : configChanged('agy-task\'s commit stays local, review the branch by hand')) : null;
    if (afterAccept) code = 1;
    const receipt = {
        schema: 1, at: new Date().toISOString(), cwd: fwd(cwd), branch, model: o.model, durationMs: Date.now() - started,
        exit: code, agyStatus: sum.status, agyExit: r.status, timedOut: r.timedOut, overflow: r.overflow, spawnError: r.error,
        quotaBefore: before, quotaAfter: after.ok ? after : { ok: false, reason: after.reason },
        weeklyUsed: after.ok ? Math.round((before.weekly - after.weekly) * 10) / 10 : null,
        mcp: o.mcp, dopplerUnsealed: !!mcp.usesDoppler, toolCalls: sum.tools.length, refused: sum.refused, tools: sum.tools, problems: sum.problems, commit, accept, afterAccept,
        headBefore: headBefore.out, headAfter: configFinal ? git(cwd, ['rev-parse', 'HEAD']).out : null,
    };
    writeOutFile(path.join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    const log = appendLog({ at: receipt.at, cwd: receipt.cwd, branch, model: o.model, exit: code, agyStatus: sum.status, durationMs: receipt.durationMs, quotaBefore: before.weekly, quotaAfter: after.ok ? after.weekly : null, weeklyUsed: receipt.weeklyUsed, toolCalls: sum.tools.length, refused: sum.refused.length });
    process.stdout.write([
        `${code === 0 ? 'DONE' : 'FAILED'} agy ${sum.status} in ${Math.round(receipt.durationMs / 1000)} s, ${sum.tools.length} tool calls (${sum.refused.length} refused), ${sum.events} events read`,
        `quota ${before.group} weekly ${before.weekly}% -> ${after.ok ? after.weekly + '%' : 'unread'}`,
        `result ${fs.existsSync(resultFile) ? fwd(resultFile) : '(none)'}`,
        commit ? (commit.ok ? (commit.head ? `committed ${commit.files.length} file(s) as ${commit.head.slice(0, 8)}` : 'nothing left to commit') : `commit failed: ${commit.reason}`) : null,
        accept ? `acceptance exit ${accept.exit}${accept.timedOut ? ' (timed out)' : ''}, log ${accept.log}` : null,
        afterAccept ? `after --accept: ${afterAccept}` : null,
        `receipt ${fwd(path.join(out, 'receipt.json'))}${log ? `, logged to ${fwd(log)}` : ', run log not written'}`,
        code === 0 && commit && commit.ok && commit.head ? `branch ${branch} at ${commit.head} is local: the coordinator reviews the diff and pushes` : null,
    ].filter(Boolean).join('\n') + '\n');
    return code;
}

async function main(argv = process.argv.slice(2)) {
    let o;
    try { o = parseArgs(argv); } catch (e) { process.stderr.write(`agy-task: ${e.message}\n${USAGE}\n`); return 2; }
    if (o.help || !o.cmd) { process.stdout.write(USAGE + '\n'); return o.help ? 0 : 2; }
    if (o.cmd === 'policy') {
        const scan = nestedGitScan(o.cwd || '.');
        if (scan.truncated) process.stderr.write(`agy-task: the nested .git search stopped early (${scan.truncated}): a run here is refused\n`);
        process.stdout.write(JSON.stringify(policySettings({ cwd: o.cwd || '.', out: o.out || '.' }), null, 2) + '\n');
        return 0;
    }
    if (o.cmd === 'quota') {
        const q = readQuota(o.model);
        if (o.json) process.stdout.write(JSON.stringify(q) + '\n');
        else process.stdout.write(q.ok ? `${q.group} weekly ${q.weekly}% (resets ${q.weeklyReset}), 5-hour ${q.fiveHour}%\n` : `INDETERMINATE ${q.reason}\n`);
        return q.ok ? 0 : 2;
    }
    return cmdRun(o);
}

if (require.main === module) main().then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`agy-task: ${e && e.stack || e}\n`); process.exitCode = 2; });

module.exports = { ROUTES, parseArgs, parseUsage, quotaRefusal, groupFor, sealEnv, policySettings, envFiles, localOrigin, CREDENTIAL_PATHS, gitEnv, nestedGitEntries, resolveTool, toolRefusal, worktreeRefusal, buildPrompt, summarize, writeMcp, killTree, forbiddenCommitPath, historyRefusal, outFileRefusal, OUT_FILES, nestedGitScan, rawEntries, DENY_COMMANDS, BRANCH_RE, SEAL_VALUE };
