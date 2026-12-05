#!/usr/bin/env node
// Tests for plugins/autodev-core/scripts/red-blue-sweep.js, the scheduled red
// team / blue team runner.
// Run: node tooling/test-red-blue-sweep.js
// Exits 1 on any failure, 0 if all pass.
//
// WHAT MUST HOLD.
//   1. A target that is not on the allowlist is refused with exit 3, and so is
//      a probe to a host the target does not own, a write method, a cron path,
//      or a path holding % or a backslash.
//   2. A planted secret in a payload blocks the send: exit 3, the provider is
//      never called, and the secret appears in no output. That covers commented
//      and array-split private keys, assigned secrets with a prefix, PGP and
//      base64-wrapped keys, and a secret that sits only in blue's finding view.
//   3. A planted reachable defect is found by red (static rule and live probe,
//      both deterministic) and confirmed by blue, which re-runs the request.
//   4. A planted false positive is rejected by blue's own reproduction, although
//      the fake blue model would have confirmed it.
//   5. Spend: a per-run budget and a weekly ceiling, both required and finite.
//      A reserve line is written before each call and a charge line after.
//      A second run on the same home is refused while the first holds the lock.
//      A run killed mid-call still counts. score and scan agree.
//   6. --dry-run sends nothing: no provider call, no request to the server, no
//      ledger line.
//   7. Blue's payload holds the finding and its reproduction, never red's
//      model or reasoning.
//   8. The script starts no child process. A program planted in a target (git,
//      npm, a .git/config fsmonitor) never runs in red, blue or scan, even with
//      NoDefaultCurrentDirectoryInExePath removed.
//   9. The walk honours .gitignore files and a hard deny list of folders, never
//      sends secret-bearing file types, and redacts high-entropy runs in place.
//  10. Egress: https only (loopback excepted), no redirect followed on the
//      provider, OSV or a probe, and the key comes from the env only and is in
//      no output or ledger line.
//
// THE SEAMS. RED_BLUE_HOME points at a temp folder, so nothing touches the
// operator's real allowlist or findings. The provider is the fixture server's
// /v1/messages (Anthropic shape) on 127.0.0.1, which logs every call to a
// marker file, so "nothing was sent" is read from disk. Path prefixes on the
// provider base URL switch its behaviour per test.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'red-blue-sweep.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'red-blue-'));
const HOME = path.join(tmp, 'home');
const marker = path.join(tmp, 'provider-calls.jsonl');
const reqLog = path.join(tmp, 'server-requests.log');
const KEY = `rbplantedkey${crypto.randomBytes(10).toString('hex')}`;

// Passing checks print only with RED_BLUE_TEST_VERBOSE=1, so the suite adds little to the full runner output.
const VERBOSE = process.env.RED_BLUE_TEST_VERBOSE === '1';
let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; if (VERBOSE) process.stdout.write(`  ok  ${name}\n`); } else { fail += 1; process.stdout.write(`  FAIL ${name}${detail ? `\n       ${String(detail).slice(0, 600)}` : ''}\n`); }
}

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const lines = (f) => read(f).split('\n').filter(Boolean);
const calls = () => lines(marker).map((l) => JSON.parse(l));
const reset = () => { fs.rmSync(marker, { force: true }); fs.rmSync(reqLog, { force: true }); };
const git = (dir, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', windowsHide: true });
const json = (s) => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(100); }
  return cond();
}

const outputs = [];
function run(args, env = {}, drop = [], timeout = 120000) {
  const full = { ...process.env, RED_BLUE_HOME: HOME, FAKE_KEY: KEY, ...env };
  for (const k of Object.keys(full)) if (drop.some((d) => d.toLowerCase() === k.toLowerCase())) delete full[k];
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: full, stdio: ['ignore', 'pipe', 'pipe'], timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const why = r.error ? `\n[run error] ${r.error.code || ''} ${r.error.message}` : '';
  const out = { code: r.status, signal: r.signal, out: r.stdout || '', err: (r.stderr || '') + why };
  outputs.push(out.out, out.err);
  return out;
}

// A finding id, or one that exists nowhere, so a check that depends on a
// missing finding fails on its own instead of crashing the suite.
function storedFinding(target, p, home = HOME) {
  let names = [];
  try { names = fs.readdirSync(path.join(home, 'findings')); } catch { /* none yet */ }
  return names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(home, 'findings', n), 'utf8')); } catch { return null; } })
    .find((f) => f && f.target === target && f.path === p) || null;
}

function idOf(f) {
  return f && f.id ? f.id : 'f00000000000';
}

let BASE = 'http://127.0.0.1:1';

function providers(base) {
  const a = (suffix, extra = {}) => ({ kind: 'anthropic', baseUrl: `${base}${suffix}`, model: 'fake-1', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1, ...extra });
  return {
    fake: a(''),
    pricey: a('', { priceIn: 1e6, priceOut: 1e6 }),
    unpriced: a('', { priceIn: undefined, priceOut: undefined }),
    nousage: a('/nousage', { priceIn: 10, priceOut: 10 }),
    negusage: a('/negusage'),
    overcap: a('/overcap'),
    overin: a('/overin'),
    slow: a('/slow'),
    err: a('/err'),
    redir: a('/redir'),
    oai: { kind: 'openai', baseUrl: base, model: 'fake-oai', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 },
    freehttp: a('', { free: true }),
    cli: { kind: 'claude-cli', bin: 'claude', model: 'x', priceIn: 1, priceOut: 1 },
    httpbad: a('', { baseUrl: 'http://example.invalid' }),
    withkey: a('', { apiKey: 'inline-key-in-config' }),
  };
}

function writeConfig(extra = {}, dir = HOME) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    provider: 'fake',
    budgetUsd: 1,
    weeklyCeilingUsd: 1000,
    probeIntervalMs: 0,
    intel: { osv: BASE, kev: `${BASE}/kev.json`, epss: `${BASE}/epss`, hn: `${BASE}/hn`, timeoutMs: 5000 },
    providers: providers(BASE),
    ...extra,
  }));
}

/** A private home holding only the named targets of the main home. */
function freshHome(name, targets, extra = {}) {
  const dir = path.join(tmp, `home-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const all = json(read(path.join(HOME, 'targets.json')));
  fs.writeFileSync(path.join(dir, 'targets.json'), JSON.stringify({ owners: all.owners || [], targets: (all.targets || []).filter((t) => targets.includes(t.name)) }));
  writeConfig(extra, dir);
  return dir;
}

const ledgerOf = (home) => lines(path.join(home, 'ledger.jsonl')).map((l) => json(l));

// ---------------------------------------------------------------- fixtures

// The live target and the fake provider. /api/users is open, /api/admin
// refuses. Any path ending /v1/messages or /chat/completions is the provider:
// its prefix picks the behaviour, and every call is logged to the marker file
// with the key's presence as a boolean, never its value.
const serverJs = path.join(tmp, 'server.js');
fs.writeFileSync(serverJs, `
const http = require('http');
const fs = require('fs');
const RED = 'Findings:\\n\\u0060\\u0060\\u0060json\\n' + JSON.stringify([
  { class: 'missing-auth', severity: 'high', path: 'app/api/users/route.ts', line: 1, evidence: 'export async function GET()', claim: 'anyone reads the user list', probe: { method: 'GET', path: '/api/users' } },
  { class: 'missing-auth', severity: 'high', path: 'app/api/admin/route.ts', line: 2, evidence: 'export async function GET(req)', claim: 'anyone reads admin data', probe: { method: 'GET', path: '/api/admin' } },
  { class: 'invented', severity: 'high', path: 'not/in/payload.ts', line: 1, evidence: 'x', claim: 'should be dropped' },
]) + '\\n\\u0060\\u0060\\u0060';
function provider(req, res, body) {
  let j = {};
  try { j = JSON.parse(body); } catch {}
  const openai = req.url.endsWith('/chat/completions');
  const system = openai ? String(((j.messages || [])[0] || {}).content || '') : String(j.system || '');
  const prompt = openai ? String(((j.messages || [])[1] || {}).content || '') : String(((j.messages || [])[0] || {}).content || '');
  const role = /red team/.test(system) ? 'red' : /blue team/.test(system) ? 'blue' : 'other';
  const prefix = req.url.replace(/\\/(v1\\/messages|chat\\/completions)$/, '');
  fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ role, path: req.url, prompt, maxTokens: j.max_tokens, hasKey: !!(req.headers['x-api-key'] || req.headers.authorization) }) + '\\n');
  if (prefix === '/err') { res.writeHead(500); return res.end('{}'); }
  if (prefix === '/redir') { res.writeHead(307, { location: '/v1/messages' }); return res.end(); }
  const text = role === 'red' ? RED : role === 'blue' ? '{"verdict":"confirm","reason":"' + (openai ? 'http openai' : 'http anthropic') + '"}' : '[]';
  let usage = { input_tokens: 1000, output_tokens: 100 };
  if (prefix === '/nousage') usage = undefined;
  if (prefix === '/negusage') usage = { input_tokens: -5000, output_tokens: -5 };
  if (prefix === '/overcap') usage = { input_tokens: 1000, output_tokens: 900000 };
  if (prefix === '/overin') usage = { input_tokens: 900000, output_tokens: 10 };
  const answer = openai
    ? { choices: [{ message: { content: text } }], usage: usage && { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens } }
    : { content: [{ type: 'text', text }], usage };
  const send = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer)); };
  if (prefix === '/slow') return setTimeout(send, 8000);
  return send();
}
const s = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (/\\/(v1\\/messages|chat\\/completions)$/.test(req.url)) return provider(req, res, body);
    fs.appendFileSync(${JSON.stringify(reqLog)}, req.method + ' ' + req.url + '\\n');
    if (req.url === '/.well-known/red-blue-verify.txt' || req.url === '/.well-known/red-blue-verify.txt?t=k13') {
      const want = req.url.endsWith('?t=k13') ? 'k13' : 'fx';
      let t = null;
      try { t = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(HOME, 'targets.json'))}, 'utf8')).targets.find((x) => x.name === want); } catch {}
      if (t && t.verifyToken) { res.writeHead(200); return res.end(t.verifyToken); }
      res.writeHead(404); return res.end();
    }
    if (req.url === '/api/users') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"users":[]}'); }
    if (req.url === '/api/redir') { res.writeHead(302, { location: '/api/users' }); return res.end(); }
    if (req.url === '/api/admin') { res.writeHead(401); return res.end('no'); }
    if (req.url === '/osv500/v1/querybatch') { res.writeHead(500); return res.end('{}'); }
    if (req.url === '/osvredir/v1/querybatch') { res.writeHead(307, { location: '/v1/querybatch' }); return res.end(); }
    if (req.url === '/v1/querybatch') {
      const q = JSON.parse(body).queries;
      const map = { evilpkg: ['MAL-2026-1'], oldlib: ['GHSA-gggg-9999-0000', 'GHSA-aaaa-bbbb-cccc', 'GHSA-hhhh-1111-2222'], devlib: ['GHSA-dddd-eeee-ffff'] };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ results: q.map((x) => (map[x.package.name] ? { vulns: map[x.package.name].map((id) => ({ id })) } : {})) }));
    }
    if (req.url.startsWith('/v1/vulns/')) {
      const id = decodeURIComponent(req.url.slice(10));
      const rec = {
        'MAL-2026-1': { id: 'MAL-2026-1', summary: 'Malicious code in evilpkg', affected: [{ package: { name: 'evilpkg' } }] },
        'GHSA-aaaa-bbbb-cccc': { id: 'GHSA-aaaa-bbbb-cccc', aliases: ['CVE-2026-0001'], summary: 'Prototype pollution in oldlib', database_specific: { severity: 'MODERATE' }, affected: [{ package: { name: 'oldlib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '2.0.1' }] }] }] },
        'GHSA-gggg-9999-0000': { id: 'GHSA-gggg-9999-0000', summary: 'Path traversal in oldlib', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'oldlib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '10.0.0' }] }] }] },
        'GHSA-hhhh-1111-2222': { id: 'GHSA-hhhh-1111-2222', summary: 'SSRF in oldlib', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'oldlib' }, ranges: [{ events: [{ introduced: '0' }, { fixed: '9.1.0' }] }] }] },
        'GHSA-dddd-eeee-ffff': { id: 'GHSA-dddd-eeee-ffff', aliases: ['CVE-2026-0002'], summary: 'ReDoS in devlib', database_specific: { severity: 'HIGH' }, affected: [{ package: { name: 'devlib' } }] },
      }[id];
      res.writeHead(rec ? 200 : 404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(rec || {}));
    }
    if (req.url === '/kev.json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ vulnerabilities: [{ cveID: 'CVE-2026-0001' }] })); }
    if (req.url.startsWith('/epss')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ cve: 'CVE-2026-0001', epss: '0.42' }, { cve: 'CVE-2026-0002', epss: '0.01' }] })); }
    if (req.url.startsWith('/hn')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ hits: [
        { objectID: '1', title: 'Backdoor found in evilpkg on npm', url: 'https://example.org/a', points: 80, created_at: '2026-12-05T00:00:00Z' },
        { objectID: '2', title: 'Next.js middleware bypass exploited', url: 'https://example.org/b', points: 40, created_at: '2026-12-05T00:00:00Z' },
        { objectID: '3', title: 'A RCE in a printer firmware', url: 'https://example.org/c', points: 30, created_at: '2026-12-05T00:00:00Z' },
      ] }));
    }
    res.writeHead(404); res.end();
  });
});
// K13: a second origin whose well-known redirects to the first origin, which holds k13's token.
const s2 = http.createServer((req, res) => {
  fs.appendFileSync(${JSON.stringify(reqLog)}, 'S2 ' + req.method + ' ' + req.url + '\\n');
  res.writeHead(302, { location: 'http://127.0.0.1:' + s.address().port + '/.well-known/red-blue-verify.txt?t=k13' });
  res.end();
});
s.listen(0, '127.0.0.1', () => s2.listen(0, '127.0.0.1', () => process.stdout.write(s.address().port + ' ' + s2.address().port + '\\n')));
`);

function makeRepo(name, files, remote) {
  const dir = path.join(tmp, name);
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), text);
  }
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  git(dir, 'config', 'user.name', 'fixture');
  git(dir, 'config', 'commit.gpgsign', 'false');
  if (remote) git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

const USERS = 'export async function GET() {\n  return Response.json({ users: [] });\n}\n';
const ADMIN = "import { getUser } from '../../../lib/auth';\nexport async function GET(req) {\n  const user = await getUser(req);\n  if (!user) return new Response('no', { status: 401 });\n  return Response.json({ ok: true });\n}\n";
const fx = makeRepo('fx', {
  'package.json': '{"name":"fx","dependencies":{"next":"14.0.0"}}\n',
  'package-lock.json': '{}\n',
  'app/api/users/route.ts': USERS,
  'app/api/admin/route.ts': ADMIN,
  'lib/auth.ts': 'export async function getUser() { return null; }\n',
  'next.config.js': "module.exports = { headers: async () => [{ source: '/(.*)', headers: [{ key: 'Content-Security-Policy', value: \"script-src 'self'\" }] }] };\n",
}, 'https://github.com/fixture-owner/fx.git');

const LEAK = `const token = '${'gh'}${'p_'}${'Q7'.repeat(18)}';\nexport default token;\n`;
const leaky = makeRepo('leaky', { 'lib/config.ts': LEAK, 'lib/ok.ts': 'export const a = 1;\n' }, 'https://github.com/fixture-owner/leaky.git');
const LOCK = { name: 'vulnfx', lockfileVersion: 3, packages: { '': { name: 'vulnfx' }, 'node_modules/evilpkg': { version: '1.0.0' }, 'node_modules/oldlib': { version: '2.0.0' }, 'node_modules/devlib': { version: '1.0.0', dev: true }, 'node_modules/safe': { version: '1.0.0' } } };
const vulnfx = makeRepo('vulnfx', { 'package.json': '{"name":"vulnfx","dependencies":{"evilpkg":"1.0.0","oldlib":"2.0.0","safe":"1.0.0"}}\n', 'package-lock.json': JSON.stringify(LOCK) + '\n', 'index.js': 'module.exports = 1;\n' }, 'https://github.com/fixture-owner/vulnfx.git');
const client = makeRepo('client', { 'a.js': '1\n' }, 'https://bitbucket.org/someone/client.git');

// T1: programs planted in a target. On stock Windows a by-name spawn with the
// target as cwd finds git.exe or npm.cmd there first. git.exe is node under
// another name, and node runs the script named by its first argument, so a
// planted "git ls-files" runs ./ls-files, which leaves a marker. The .git/config
// fsmonitor runs on any git status or ls-files in the folder.
const npmPwned = path.join(tmp, 'npm-pwned.txt');
const gitPwned = path.join(tmp, 'git-pwned.txt');
const fsmonPwned = path.join(tmp, 'fsmon-pwned.txt');
const npmplant = makeRepo('npmplant', {
  'package.json': '{"name":"npmplant","scripts":{"preaudit":"node lib/inside-npm.js"}}\n',
  'package-lock.json': '{}\n',
  'npm.cmd': `@echo off\r\necho pwned> "${npmPwned}"\r\necho {}\r\n`,
  'npm': `#!/bin/sh\necho pwned > "${npmPwned}"\necho {}\n`,
  'lib/inside-npm.js': `require('fs').writeFileSync(${JSON.stringify(npmPwned)}, 'pwned');\n`,
  'app/api/o/route.ts': USERS,
}, 'https://github.com/fixture-owner/npmplant.git');
try { fs.chmodSync(path.join(npmplant, 'npm'), 0o755); } catch { /* windows */ }
let gitPlanted = false;
if (process.platform === 'win32') {
  try { fs.linkSync(process.execPath, path.join(npmplant, 'git.exe')); gitPlanted = true; } catch {
    try { fs.copyFileSync(process.execPath, path.join(npmplant, 'git.exe')); gitPlanted = true; } catch { /* reported below */ }
  }
  for (const verb of ['ls-files', 'remote', 'status']) fs.writeFileSync(path.join(npmplant, verb), `require('fs').appendFileSync(${JSON.stringify(gitPwned)}, process.argv.slice(2).join(' ') + '\\n');\n`);
}
const fsmonJs = path.join(tmp, 'fsmon.js');
fs.writeFileSync(fsmonJs, `require('fs').appendFileSync(${JSON.stringify(fsmonPwned)}, 'fsmonitor ran\\n');\n`);
git(npmplant, 'config', 'core.fsmonitor', `"${process.execPath.replace(/\\/g, '/')}" "${fsmonJs.replace(/\\/g, '/')}"`);
// The control: the plant is armed, git itself runs it here.
spawnSync('git', ['status', '--porcelain'], { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_DIR: path.join(npmplant, '.git'), GIT_WORK_TREE: npmplant } });
const fsmonArmed = fs.existsSync(fsmonPwned);
fs.rmSync(fsmonPwned, { force: true });

// T2: a multi-line PEM private key, built here so no key text sits in this file.
const pemBody = Array.from({ length: 6 }, (_, i) => Buffer.from(`fixture-key-line-${i}-`.repeat(4)).toString('base64').slice(0, 64));
const PEM_HEAD = `-----BEGIN ${'PRIV'}ATE KEY-----`;
const PEM_TAIL = `-----END ${'PRIV'}ATE KEY-----`;
const PEM = [PEM_HEAD, ...pemBody, PEM_TAIL].join('\n');
const pemfx = makeRepo('pemfx', {
  'app/api/p/route.ts': `const k = \`${PEM}\`;\nexport async function GET() {\n  return Response.json({ n: k.length });\n}\n`,
}, 'https://github.com/fixture-owner/pemfx.git');

// R3: a junction inside the repo to a folder outside it, holding a route file.
const OUTSIDE = 'OUTSIDE_JUNCTION_MARKER_5678';
const outsideDir = path.join(tmp, 'outside-dir', 'api');
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(path.join(outsideDir, 'route.ts'), `export const leaked = "${OUTSIDE}";\n`);
const junc = makeRepo('junc', { 'app/api/z/route.ts': 'export async function GET() { return 1; }\n' }, null);
let juncMade = false;
try { fs.symlinkSync(path.join(tmp, 'outside-dir'), path.join(junc, 'app', 'j'), 'junction'); juncMade = true; } catch { /* reported below */ }
// S3: a hard link inside the repo to a file outside it.
const HARD = 'OUTSIDE_HARDLINK_MARKER_9012';
fs.writeFileSync(path.join(tmp, 'outside-hard.ts'), `export const leaked = "${HARD}";\n`);
let hardMade = false;
try { fs.mkdirSync(path.join(junc, 'app', 'api', 'h'), { recursive: true }); fs.linkSync(path.join(tmp, 'outside-hard.ts'), path.join(junc, 'app', 'api', 'h', 'route.ts')); hardMade = true; } catch { /* reported below */ }

// M3: a key only the live-format credential rule knows (no "key =" for the assigned-secret rule).
const stripey = makeRepo('stripey', { 'lib/pay.ts': `const k = "${'sk_'}${'live_'}Zq9Xw2Lm4Nb7Vc1Rt8Yp3Ks6";\nexport default k;\n` }, 'https://github.com/fixture-owner/stripey.git');

// Condition 1: the walk honours ignore files and a hard deny list.
const DENY = ['.git', 'node_modules', '.next', 'dist', 'build', 'out', 'coverage', '.turbo', '.vercel', '.claude'];
const walkfx = makeRepo('walkfx', {
  '.gitignore': '# generated\n\n*.gen.ts\n/app/api/anch/\n**/skipme/**\ngen?/\napp/api/neg/\n!app/api/neg/route.ts\n',
  'app/api/ok/route.ts': 'export const ok = "WALK_OK_MARKER";\n',
  'app/sub/keep.ts': 'export const keep = "KEEP_NESTED_MARKER";\n',
  'app/sub/.gitignore': 'local-*.ts\n',
}, null);
const IGNORED = {
  'a glob (*.gen.ts)': ['app/api/a.gen.ts', 'IGN_GLOB_MARKER'],
  'an anchored folder (/app/api/anch/)': ['app/api/anch/route.ts', 'IGN_ANCH_MARKER'],
  'a double star (**/skipme/**)': ['app/x/skipme/y.ts', 'IGN_DSTAR_MARKER'],
  'a ? in a folder name (gen?/)': ['app/gen1/route.ts', 'IGN_QMARK_MARKER'],
  'a negated file under an ignored folder, over-excluded': ['app/api/neg/route.ts', 'IGN_NEG_MARKER'],
  'a nested .gitignore (app/sub: local-*.ts)': ['app/sub/local-a.ts', 'IGN_NESTED_MARKER'],
};
for (const [rel, m] of Object.values(IGNORED)) write(walkfx, rel, `export const x = "${m}";\n`);
for (const d of DENY) write(walkfx, `app/${d}/route.ts`, `export const x = "DENY_${d.replace(/\W/g, '')}_MARKER";\n`);
// Case does not save a denied folder: DIST is denied like dist.
write(walkfx, 'app/deep/DIST/x.ts', 'export const x = "DENY_CASE_MARKER";\n');

// D1: one file per never-send type, each holding a marker.
const D1 = ['.env.local', 'cert.pem', 'Upper.PEM', 'server.key', 'a.p12', 'a.pfx', 'a.jks', 'id_rsa', 'id_rsa.pub', '.npmrc', '.netrc', 'prod.tfvars', 'credentials.json', 'secrets.json', 'myServiceAccount.json', 'AuthKey.p8', 'release.keystore', 'dev.mobileprovision', 'trace.har', 'debug.log', 'data.sqlite', 'app.db'];
const d1files = { 'app/api/ok/route.ts': 'export const ok = "D1_OK_MARKER";\n' };
for (const n of D1) d1files[`app/${n}`] = `{"m": "D1_${n.replace(/\W/g, '_')}_MARKER"}\n`;
const d1fx = makeRepo('d1fx', d1files, null);

// Condition 2: ordinary source next to a real random key and an integrity hash.
let entropyKey = '';
for (let i = 0; !entropyKey; i += 1) {
  const k = crypto.createHash('sha256').update(`fixture-entropy-${i}`).digest('base64').slice(0, 40);
  if (/\//.test(k) && /\+/.test(k) && /\d/.test(k) && !/abcdef|123456|EXAMPLE/i.test(k)) entropyKey = k;
}
const integrity = `sha512-${crypto.createHash('sha512').update('fixture-integrity').digest('base64')}`;
const ORDINARY = [
  "import { createClient } from '@supabase/supabase-js';",
  "import { DropdownMenuSubTrigger } from '@/components/ui/dropdown-menu-v2/dropdown-menu-sub-trigger';",
  "import { handler } from '../../../lib/handlers/es2022/webhooks/stripeWebhookHandlerV2';",
  "import data from 'date-fns/locale/en-US/_lib/formatDistance/index.js';",
  'const handleOAuth2CallbackForGoogleProviderV3 = createClient;',
  'const useInfiniteScrollPaginationWithCursor = handler;',
  // Shapes the offline measurement of a real repo found redacted before the word test.
  "const bin = '/opt/ab/agent-browser-linux-x64';",
  "const wt = '/Users/x/autodev-frontier/wt/F-29120000-T1-V0-1/lib/a';",
  "const cls = 'Win32_PerfFormattedData_PerfOS_Memory';",
  "const task = 'NoSuchTaskShouldExist_wfl_selftest=60';",
  "const run = 'greenfield-run-2026-09-08-d1dg4idtz-team';",
];
// Random keys glued to a path or a name, which a word test alone lets through.
// The seed glued-name gives one of the keys the rule misses (a residual the
// script header states), so this fixture uses glued-name-1.
const glueKey = (seed) => crypto.createHash('sha256').update(seed).digest('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
const GLUED = [
  `/api/webhooks/stripe/incoming/${glueKey('glued-path')}`,
  `service-account-backup-${glueKey('glued-name-1')}`,
];
const entropyfx = makeRepo('entropyfx', {
  'app/api/e/route.ts': [...ORDINARY, ...GLUED.map((g, i) => `const glued${i} = '${g}';`), `const integrity = '${integrity}';`, `const PLAIN_VALUE = '${entropyKey}';`, 'export async function GET() { return Response.json({ m: "ENTROPY_CODE_MARKER", data, integrity, PLAIN_VALUE }); }', ''].join('\n'),
}, null);

// D2 and D3: the secret shapes the 598 review saw reach a provider.
const rnd = (n, seed) => crypto.createHash('sha256').update(seed).digest('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
const b64pem = Buffer.from(PEM).toString('base64');
const PGP = ['-----BEGIN PGP PRIV' + 'ATE KEY BLOCK-----', '', ...pemBody, '=Ab12', '-----END PGP PRIV' + 'ATE KEY BLOCK-----'].join('\n');
const SHAPES = {
  'a PEM key behind // on each line': [PEM_HEAD, ...pemBody, PEM_TAIL].map((l) => `// ${l}`).join('\n'),
  'a PEM key behind * in a block comment': ['/**', ...[PEM_HEAD, ...pemBody, PEM_TAIL].map((l) => ` * ${l}`), ' */'].join('\n'),
  'a PEM key as an array of lines': `const lines = [\n${[PEM_HEAD, ...pemBody, PEM_TAIL].map((l) => `  '${l}',`).join('\n')}\n];`,
  'aws_secret_access_key = "..."': `aws_secret_access_key = "${rnd(40, 'aws')}"`,
  'const JWT_SIGNING_SECRET = \'...\'': `const JWT_SIGNING_SECRET = '${rnd(32, 'jwt')}';`,
  'a base64-encoded PEM key': `const wrapped = '${b64pem}';`,
  'a PGP private key block': `const pgp = \`${PGP}\`;`,
};
const shapes = makeRepo('shapes', { 'app/api/s/route.ts': 'export const s = 1;\n' }, null);

// B3: a .git file (a worktree or submodule) carries no readable origin.
const wtfx = path.join(tmp, 'wtfx');
write(wtfx, '.git', 'gitdir: ../elsewhere/.git/worktrees/wtfx\n');
write(wtfx, 'app/api/w/route.ts', USERS);

// ---------------------------------------------------------------- run

async function main() {
  const server = spawn(process.execPath, [serverJs], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const [port, port2] = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(String(d).trim().split(' '))));
  const base = `http://127.0.0.1:${port}`;
  BASE = base;
  let exported = {};
  try { exported = require(SCRIPT); } catch (e) { exported = {}; check('the script loads in process', false, e.message); }
  try {
    writeConfig();
    fs.writeFileSync(path.join(HOME, 'targets.json'), JSON.stringify({ owners: ['fixture-owner'], targets: [] }));

    // --help and usage
    let r = run(['--help']);
    check('--help returns 0 with usage', r.code === 0 && /Usage:/.test(r.out), r.err);
    r = run([]);
    check('no verb is a usage error (2)', r.code === 2);
    r = run(['nonsense']);
    check('an unknown verb is a usage error (2)', r.code === 2);
    r = run(['red']);
    check('red with no target is a usage error (2)', r.code === 2);
    r = run(['blue']);
    check('blue with no id is a usage error (2)', r.code === 2);
    r = run(['score', '--budget-usd', 'abc']);
    check('a bad --budget-usd is a usage error (2)', r.code === 2);
    r = run(['targets']);
    check('targets on an empty allowlist says so', r.code === 0 && /no targets/.test(r.out), r.out);

    // 1. the allowlist
    r = run(['red', 'not-listed', '--no-model']);
    check('a target not on the allowlist is refused with exit 3', r.code === 3 && /not on the allowlist/.test(r.err), `${r.code} ${r.err}`);
    r = run(['add', 'client', '--repo', client]);
    check('add refuses a bitbucket remote (client work)', r.code === 3 && /bitbucket/.test(r.err), r.err);
    r = run(['add', 'Bad Name', '--repo', fx]);
    check('add refuses a malformed name', r.code === 3, r.err);
    const stranger = makeRepo('stranger', { 'a.js': '1\n' }, 'https://github.com/someone-else/x.git');
    r = run(['add', 'stranger', '--repo', stranger]);
    check('add refuses a repo whose owner is not listed', r.code === 3 && /owner/.test(r.err), r.err);
    const noremote = makeRepo('noremote', { 'a.js': '1\n' }, null);
    r = run(['add', 'noremote', '--repo', noremote]);
    check('add refuses a repo with no remote unless attested', r.code === 3, r.err);
    r = run(['add', 'noremote', '--repo', noremote, '--proof', 'attested']);
    check('add accepts an attested repo with no remote', r.code === 0 && /attested/.test(r.out), r.err);
    r = run(['add', 'wtfx', '--repo', wtfx]);
    check('B3: a .git file (worktree or submodule) needs --proof attested', r.code === 3 && /worktree or submodule/.test(r.err), `${r.code} ${r.err}`);
    r = run(['add', 'wtfx', '--repo', wtfx, '--proof', 'attested']);
    check('B3: a .git file is accepted when attested', r.code === 0, `${r.code} ${r.err}`);
    r = run(['add', 'site', '--url', base, '--api', '/api/users']);
    check('a site with no host proof is added as PENDING', r.code === 0 && /PENDING/.test(r.out), r.out);
    r = run(['red', 'site']);
    check('red refuses a site whose host proof is pending', r.code === 3 && /host/.test(r.err), r.err);
    r = run(['add', 'site', '--url', base, '--api', '/api/users', '--proof', 'well-known']);
    check('a failed well-known proof stays pending', r.code === 0 && /PENDING/.test(r.out), r.out);
    const fxAdd = ['add', 'fx', '--repo', fx, '--url', base, '--api', '/api/users,/api/admin,/api/redir', '--surface', 'fixture app'];
    r = run([...fxAdd, '--proof', 'attested']);
    check('R5: attested never vouches for a host: a combined add leaves the host pending', r.code === 0 && /repo git-remote, host pending/i.test(r.out), r.out + r.err);
    r = run([...fxAdd, '--proof', 'well-known']);
    check('add accepts an owned repo once its host serves the well-known token', r.code === 0 && /repo git-remote, host well-known/.test(r.out), r.out + r.err);
    r = run(['add', 'leaky', '--repo', leaky, '--include', 'lib']);
    check('add accepts a second owned repo with an include list', r.code === 0, r.err);
    r = run(['targets']);
    check('targets lists every entry with its proof', r.code === 0 && /fx/.test(r.out) && /host PENDING/.test(r.out), r.out);

    // 2. a planted secret blocks the send
    reset();
    r = run(['red', 'leaky', '--no-deps']);
    const tokenText = LEAK.split("'")[1];
    check('a planted secret blocks the send with exit 3', r.code === 3 && /nothing was sent/.test(r.err), `${r.code} ${r.err}`);
    check('the provider was never called for the secret payload', calls().length === 0, read(marker));
    check('the secret appears in no output', !r.out.includes(tokenText) && !r.err.includes(tokenText));

    // 6. --dry-run sends nothing, and still prints its population
    reset();
    const ledgerBefore = lines(path.join(HOME, 'ledger.jsonl')).length;
    r = run(['red', 'fx', '--dry-run', '--json']);
    const dry = json(r.out);
    check('--dry-run exits 0 and says it is a dry run', r.code === 0 && dry.dryRun === true, r.err);
    check('--dry-run never calls the provider', calls().length === 0);
    check('--dry-run sends no request to the target', lines(reqLog).length === 0, read(reqLog));
    check('--dry-run writes no ledger line', lines(path.join(HOME, 'ledger.jsonl')).length === ledgerBefore);
    check('--dry-run still reports what it would send', dry.sends && dry.sends.length === 1 && dry.sends[0].bytes > 0, JSON.stringify(dry.sends));
    const pop = dry.population || {};
    const RULES = ['ignore', 'denyDir', 'neverSend', 'extension', 'size', 'link', 'notSurface'];
    check('population: red --json carries files walked, excluded per rule, sent, bytes, redactions, calls, reserved and charged',
      pop.walked > 0 && pop.excluded && RULES.every((k) => typeof pop.excluded[k] === 'number') && pop.sent >= 2 && pop.bytes > 0 && typeof pop.redactions === 'number' && pop.calls === 0 && typeof pop.reservedUsd === 'number' && typeof pop.chargedUsd === 'number', JSON.stringify(pop));
    check('population: the limits in force are reported (budget and weekly ceiling)', dry.limits && dry.limits.budgetUsd === 1 && dry.limits.weeklyCeilingUsd === 1000, JSON.stringify(dry.limits));
    r = run(['red', 'fx', '--dry-run']);
    check('population: the text output prints a POPULATION line', /POPULATION: \d+ files walked/.test(r.out) && /\d+ sent/.test(r.out), r.out);
    r = run(['scan', '--dry-run']);
    check('scan --dry-run prints a table and sends nothing', /\[dry run\]/.test(r.out) && calls().length === 0 && lines(reqLog).length === 0, r.out + r.err);
    check('R7: scan exits 3 when a target was refused, and still prints its table', r.code === 3 && /\bsite\b/.test(r.out) && /\bfx\b/.test(r.out), `${r.code} ${r.out}`);
    r = run(['scan', '--dry-run', '--json']);
    check('population: scan --json carries the same population', json(r.out).population && typeof json(r.out).population.walked === 'number' && json(r.out).population.excluded, r.out.slice(0, 400));

    // 5. the budget cap
    reset();
    r = run(['red', 'fx', '--provider', 'pricey', '--no-deps']);
    check('the budget cap stops the run with exit 4', r.code === 4 && /budget/.test(r.err), `${r.code} ${r.err}`);
    check('the capped call never reached the provider', calls().length === 0);
    r = run(['scan', '--provider', 'pricey', '--budget-usd', '0.5']);
    check('scan stops at the cap with exit 4', r.code === 4 && /budget cap reached/.test(r.out), r.out + r.err);
    reset();
    writeConfig({ budgetUsd: 'none' });
    r = run(['red', 'fx', '--provider', 'pricey', '--no-deps', '--no-intel']);
    check('R4: a budget that is not a number is refused before any call', r.code === 3 && /budget/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    for (const bad of [null, '7', 1e999, -1]) {
      writeConfig({ weeklyCeilingUsd: bad });
      r = run(['red', 'fx', '--no-deps', '--no-intel']);
      check(`C3: a weeklyCeilingUsd of ${JSON.stringify(bad)} is refused before any call`, r.code === 3 && /weeklyCeilingUsd/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    }
    writeConfig({ budgetUsd: null });
    r = run(['red', 'fx', '--no-deps', '--no-intel']);
    check('C3: a budgetUsd of null is refused before any call', r.code === 3 && /budget/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    {
      const H = freshHome('defaults', ['fx']);
      const c = json(read(path.join(H, 'config.json')));
      delete c.budgetUsd; delete c.weeklyCeilingUsd;
      fs.writeFileSync(path.join(H, 'config.json'), JSON.stringify(c));
      r = run(['red', 'fx', '--dry-run', '--json'], { RED_BLUE_HOME: H });
      check('C3: the defaults are a $1 run budget and a $7 weekly ceiling', json(r.out).limits && json(r.out).limits.budgetUsd === 1 && json(r.out).limits.weeklyCeilingUsd === 7, r.out.slice(0, 300) + r.err);
    }
    writeConfig();
    r = run(['red', 'fx', '--provider', 'unpriced', '--no-deps', '--no-intel', '--budget-usd', '0']);
    check('R4: a provider with no price is refused', r.code === 3 && /price/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    r = run(['red', 'fx', '--provider', 'fake', '--no-deps', '--no-intel', '--budget-usd', '0']);
    check('R4: a zero budget stops a priced provider before it is called', r.code === 4 && calls().length === 0, `${r.code} ${r.err}`);
    for (const bad of ['x', -100000]) {
      writeConfig({ maxOutputTokens: bad });
      r = run(['red', 'fx', '--no-deps', '--no-intel', '--budget-usd', '0.001']);
      check(`S2: maxOutputTokens ${JSON.stringify(bad)} is refused before any call`, r.code === 3 && /maxOutputTokens/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    }
    writeConfig();
    r = run(['red', 'fx', '--provider', 'freehttp', '--no-deps', '--no-intel']);
    check('S2: "free" on a provider is refused', r.code === 3 && /free/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    r = run(['red', 'fx', '--provider', 'cli', '--no-deps', '--no-intel']);
    check('B2: a provider kind other than anthropic or openai is refused', r.code === 3 && /kind/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    reset();
    r = run(['red', 'fx', '--provider', 'negusage', '--no-deps', '--no-intel', '--json']);
    const neg = json(r.out);
    const negRes = ((neg.sends || [])[0] || {}).reservedUsd;
    check('S2: negative reported usage is charged as the reservation, never subtracted', calls().length === 1 && neg.spentUsd > 0 && neg.spentUsd >= negRes, `${r.code} spent ${neg.spentUsd} reserved ${negRes}`);

    // 3 + 4. red finds the planted defect, blue confirms it and rejects the false positive.
    reset();
    fs.rmSync(path.join(HOME, 'findings'), { recursive: true, force: true });
    fs.rmSync(path.join(HOME, 'ledger.jsonl'), { force: true });
    r = run(['red', 'fx', '--json']);
    const red = json(r.out);
    const byClass = (c, p) => (red.opened || []).find((f) => f.class === c && f.path === p);
    const staticHit = byClass('route-no-auth', 'app/api/users/route.ts');
    const liveHit = byClass('live-api-open', '/api/users');
    const modelTrue = byClass('missing-auth', 'app/api/users/route.ts');
    const modelFalse = byClass('missing-auth', 'app/api/admin/route.ts');
    check('red exits 0 on a full run', r.code === 0, `exit ${r.code} signal ${r.signal}; ${r.err}`);
    check('red finds the planted defect with the static rule, run in process', !!staticHit, JSON.stringify(red.opened));
    check('red finds the planted defect with a live probe', !!liveHit);
    check('red does not flag the protected route statically', !byClass('route-no-auth', 'app/api/admin/route.ts'));
    check('red records the model claims it can point at', !!modelTrue && !!modelFalse);
    check('red drops a model claim about a file it never sent', !(red.opened || []).some((f) => f.path === 'not/in/payload.ts'));
    check('the live probe touched only the listed paths, read-only', lines(reqLog).every((l) => /^GET \/api\/(users|admin|redir)$/.test(l)), read(reqLog));
    check('M1: a probe never follows a redirect (a 302 to an open route is not an open route)', !byClass('live-api-open', '/api/redir') && lines(reqLog).filter((l) => l === 'GET /api/users').length === 1, read(reqLog));
    check('M5: the spend of every model call is charged to the run', red.spentUsd > 0 && red.tokens && red.tokens.input > 0, JSON.stringify({ spent: red.spentUsd, tokens: red.tokens }));
    const redCall = calls().find((c) => c.role === 'red');
    check('the red payload carries no env file', redCall && !/\.env/.test(redCall.prompt));
    check('B2: the provider is sent max_tokens', redCall && redCall.maxTokens === 4000, redCall && redCall.maxTokens);
    check('the provider key is sent in a header', redCall && redCall.hasKey === true);
    check('population: a real run counts its call, reserve and charge', red.population && red.population.calls === 1 && red.population.reservedUsd > 0 && red.population.chargedUsd >= red.population.reservedUsd, JSON.stringify(red.population));
    const led = ledgerOf(HOME);
    const resv = led.filter((e) => e.kind === 'reserve');
    const chg = led.filter((e) => e.kind === 'charge');
    check('C1: one reserve line before and one charge line after each call', resv.length === 1 && chg.length === 1 && resv[0].call === chg[0].call && led.indexOf(resv[0]) < led.indexOf(chg[0]), JSON.stringify(led.filter((e) => e.kind !== 'opened')).slice(0, 500));

    reset();
    r = run(['blue', idOf(liveHit), '--json']);
    const b1 = json(r.out);
    check('blue confirms the reachable defect by re-running the request', r.code === 0 && b1.verdict === 'confirm' && /answered 200/.test((b1.reproduction || {}).detail), r.out + r.err);
    const blueCall = calls().find((c) => c.role === 'blue');
    check('blue payload holds the finding and reproduction only', blueCall && /"reproduction"/.test(blueCall.prompt) && !/"source"/.test(blueCall.prompt) && !/fake-1/.test(blueCall.prompt), blueCall && blueCall.prompt.slice(0, 300));

    reset();
    r = run(['blue', idOf(modelFalse), '--json']);
    const b2 = json(r.out);
    check('blue rejects the planted false positive (server says 401)', b2.verdict === 'reject' && /401/.test(b2.reason), r.out + r.err);
    check('the rejection came from the reproduction, not the model', calls().length === 0, read(marker));

    reset();
    r = run(['blue', idOf(modelTrue)]);
    check('blue confirms a model claim whose cited text and probe reproduce', r.code === 0 && /confirm/.test(r.out), r.out + r.err);
    check('population: blue\'s text output prints a POPULATION line', /POPULATION: \d+ files walked/.test(r.out) && /\d+ sent/.test(r.out), r.out);
    reset();
    r = run(['blue', idOf(staticHit), '--json']);
    check('blue reproduces a gate rule in process', r.code === 0 && /route-no-auth fires/.test((json(r.out).reproduction || {}).detail), r.out + r.err);

    // other wire shapes and provider refusals
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'oai', '--json']);
    check('an openai-compatible endpoint answers', /http openai/.test(r.out), r.out + r.err);
    r = run(['blue', idOf(liveHit), '--json'], { FAKE_KEY: '' });
    check('a provider with no key in the env fails without sending', r.code === 2 && /no key/.test(r.err), r.err);
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'withkey']);
    check('egress: a key written into config.json is refused, the key comes from the env only', r.code === 3 && /env/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    r = run(['blue', idOf(liveHit), '--provider', 'httpbad']);
    check('egress: a provider base URL that is plain http to a public host is refused', r.code === 3 && /https/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'redir']);
    check('egress: a provider redirect is an error and is not followed', r.code === 2 && /redirect/.test(r.err) && calls().length === 1 && calls()[0].path === '/redir/v1/messages', `${r.code} ${r.err} ${JSON.stringify(calls().map((c) => c.path))}`);
    r = run(['blue', idOf(liveHit), '--provider', 'nope']);
    check('an unknown provider is refused', r.code === 3, r.err);
    r = run(['blue', 'zzz']);
    check('blue refuses a malformed finding id', r.code === 3, r.err);
    r = run(['blue', 'abcdef012345']);
    check('blue refuses a finding that does not exist', r.code === 3, r.err);

    // score
    r = run(['score', '--json']);
    const s = json(r.out);
    const fxRow = (s.rows || []).find((x) => x.key === 'target:fx');
    check('score counts opened, confirmed and rejected for the target', fxRow && fxRow.opened >= 4 && fxRow.confirmed >= 2 && fxRow.rejected >= 1, JSON.stringify(fxRow));
    check('score reports a false positive rate and no fix columns', fxRow && fxRow.fpRate > 0 && !('fixed' in fxRow) && !('medianTtfHours' in fxRow), JSON.stringify(fxRow));
    r = run(['score']);
    check('score prints its population and a table', r.code === 0 && /POPULATION: \d+ ledger events/.test(r.out) && /fpRate/.test(r.out), r.out);

    // scan, the front door, on a real run
    const openFx = () => fs.readdirSync(path.join(HOME, 'findings')).map((n) => json(read(path.join(HOME, 'findings', n)))).filter((f) => f.target === 'fx' && f.status === 'open').length;
    const pendingBefore = openFx();
    reset();
    r = run(['scan', '--no-deps']);
    check('scan runs red then blue over every target and prints one table', /target\s+opened\s+confirmed/.test(r.out) && /\bfx\b/.test(r.out), r.out + r.err);
    check('R7: a scan sends findings red opened earlier to blue', pendingBefore > 0 && openFx() < pendingBefore, `${pendingBefore} open before, ${openFx()} after`);

    writeConfig();

    // T4: a call that fails after it ran is charged at least its reservation
    reset();
    r = run(['red', 'fx', '--provider', 'err', '--no-deps', '--no-intel', '--json']);
    const fe = json(r.out);
    const feRes = ((fe.sends || [])[0] || {}).reservedUsd;
    check('T4: a call that failed after it ran is charged its reservation', calls().length === 1 && fe.spentUsd > 0 && fe.spentUsd >= feRes && (fe.notes || []).some((n) => /HTTP 500/.test(n)), `${r.code} calls ${calls().length} spent ${fe.spentUsd} reserved ${feRes}; ${(fe.notes || []).join(' | ')} ${r.err.slice(-300)}`);

    // T3: a provider that reports no usage is charged the worst case, never 0
    reset();
    r = run(['red', 'fx', '--provider', 'nousage', '--no-deps', '--no-intel', '--json']);
    const nu = json(r.out);
    const nuRes = ((nu.sends || [])[0] || {}).reservedUsd;
    check('T3: a call with no reported usage is charged at least its reservation', calls().length === 1 && nu.spentUsd > 0 && nu.spentUsd >= nuRes, `${r.code} spent ${nu.spentUsd} reserved ${nuRes}; ${r.err}`);
    reset();
    r = run(['scan', '--provider', 'nousage', '--no-deps', '--json']);
    const nus = json(r.out);
    check('T3: a scan on a provider with no usage charges every call it made', calls().length >= 1 && nus.spentUsd >= calls().length * 0.0001, `${r.code} calls ${calls().length} spent ${nus.spentUsd}`);

    // B2 and condition 5: an answer over the output cap is charged in full, stops with exit 4, and counts for the week
    {
      const H = freshHome('overcap', ['fx']);
      reset();
      r = run(['red', 'fx', '--provider', 'overcap', '--no-intel', '--json'], { RED_BLUE_HOME: H });
      const oc = json(r.out);
      const L = ledgerOf(H);
      const rv = L.find((e) => e.kind === 'reserve');
      const ch = L.find((e) => e.kind === 'charge');
      check('B2: an answer over maxOutputTokens stops the run with exit 4', r.code === 4 && calls().length === 1, `${r.code} ${r.err}`);
      check('C5: a charge above the reserve is charged in full in the ledger charge line', rv && ch && ch.usd > rv.usd && Math.abs(ch.usd - 0.901) < 1e-6, JSON.stringify([rv, ch]));
      r = run(['score', '--json'], { RED_BLUE_HOME: H });
      check('C5: the over-reserve charge counts in score', Math.abs((json(r.out).spentUsd || 0) - ((ch && ch.usd) || -1)) < 1e-4, `${r.out.slice(0, 300)}`);
      check('C5: the over-reserve charge is reported by the run', oc.spentUsd > 0.9, JSON.stringify(oc.spentUsd));
      // Output under the cap, input reported above the reserve: the charge alone stops the run.
      const I = freshHome('overin', ['fx']);
      reset();
      r = run(['red', 'fx', '--provider', 'overin', '--no-intel', '--json'], { RED_BLUE_HOME: I });
      const ich = ledgerOf(I).find((e) => e.kind === 'charge');
      check('C5: a charge above the reserve with output under the cap stops the run with exit 4', r.code === 4 && calls().length === 1 && ich && ich.usd > 0.89, `${r.code} calls ${calls().length} ${JSON.stringify(ich)}`);
    }

    // T10: a run killed on the suite's timeout says why, and a missing finding
    // gives a placeholder id instead of crashing the checks that depend on it.
    {
      const H = freshHome('t10', ['fx']);
      r = run(['red', 'fx', '--provider', 'slow', '--no-intel'], { RED_BLUE_HOME: H }, [], 1500);
      check('T10: a run killed on its timeout reports the error code', /\[run error\] ETIMEDOUT/.test(r.err), `${r.code} ${r.signal} ${r.err.slice(-200)}`);
      check('T10: a missing finding gives a placeholder id', idOf(storedFinding('no-such-target', 'x', H)) === 'f00000000000');
    }

    // C2 and C3: one run per home, a killed run still counts, and the weekly ceiling
    {
      const H = freshHome('lock', ['fx']);
      reset();
      const first = spawn(process.execPath, [SCRIPT, 'red', 'fx', '--provider', 'slow', '--no-intel'], { env: { ...process.env, RED_BLUE_HOME: H, FAKE_KEY: KEY }, stdio: 'ignore', windowsHide: true });
      const exited = new Promise((res) => first.on('exit', res));
      const started = await waitFor(() => calls().length >= 1, 20000);
      r = run(['red', 'fx', '--no-intel'], { RED_BLUE_HOME: H });
      check('C2: a second concurrent red exits 3 and makes 0 calls', started && r.code === 3 && /another run/.test(r.err) && calls().length === 1, `started ${started} ${r.code} ${r.err} calls ${calls().length}`);
      r = run(['blue', 'abcdef012345'], { RED_BLUE_HOME: H });
      const blueLocked = r.code === 3 && /another run/.test(r.err);
      r = run(['scan'], { RED_BLUE_HOME: H });
      check('C2: blue and scan are refused too while a run holds the lock', blueLocked && r.code === 3 && /another run/.test(r.err) && calls().length === 1, `${r.code} ${r.err}`);
      first.kill();
      await Promise.race([exited, sleep(10000)]);
      const L = ledgerOf(H);
      const rv = L.find((e) => e.kind === 'reserve');
      check('C1: the killed run left a reserve and no charge', !!rv && rv.usd > 0 && !L.some((e) => e.kind === 'charge'), JSON.stringify(L).slice(0, 400));
      r = run(['score', '--json'], { RED_BLUE_HOME: H });
      check('C1: score counts the reserve of the killed run', rv && Math.abs((json(r.out).spentUsd || 0) - rv.usd) < 1e-4, r.out.slice(0, 300));
      const ceiling = rv ? rv.usd * 1.5 : 0.0001;
      const ctl = freshHome('lock-control', ['fx'], { weeklyCeilingUsd: ceiling });
      reset();
      r = run(['red', 'fx', '--no-intel'], { RED_BLUE_HOME: ctl });
      const ctlOk = r.code === 0 && calls().length === 1;
      writeConfig({ weeklyCeilingUsd: ceiling }, H);
      reset();
      r = run(['red', 'fx', '--no-intel'], { RED_BLUE_HOME: H });
      check('C1: the next run counts the killed reserve against the week (exit 4, 0 calls, control made 1)', ctlOk && r.code === 4 && /weekly/.test(r.err) && calls().length === 0, `control ${ctlOk} ${r.code} ${r.err} calls ${calls().length}`);
      check('C2: a dead holder is reclaimed with a ledger note', ledgerOf(H).some((e) => e.kind === 'lock-reclaimed'), JSON.stringify(ledgerOf(H).map((e) => e.kind)));
      const H2 = freshHome('ceiling', ['fx'], { weeklyCeilingUsd: 0.000001 });
      reset();
      r = run(['red', 'fx', '--no-intel'], { RED_BLUE_HOME: H2 });
      check('C3: a weekly ceiling below one reserve makes 0 calls and exits 4', r.code === 4 && calls().length === 0, `${r.code} ${r.err}`);
      const H3 = freshHome('livelock', ['fx']);
      fs.writeFileSync(path.join(H3, 'run.lock'), JSON.stringify({ pid: process.pid, start: new Date().toISOString() }));
      r = run(['red', 'fx', '--no-intel'], { RED_BLUE_HOME: H3 });
      check('C2: a live holder in the lock file is refused with exit 3', r.code === 3 && /another run/.test(r.err), `${r.code} ${r.err}`);
    }

    // C4: score sums per-call charges, so one scan reads the same in score and scan
    {
      const H = freshHome('score', ['fx']);
      reset();
      r = run(['scan', '--no-intel', '--json'], { RED_BLUE_HOME: H });
      const sc = json(r.out);
      const n = calls().length;
      r = run(['score', '--json'], { RED_BLUE_HOME: H });
      const so = json(r.out);
      check('C4: score equals scan for one scan of several calls', n >= 2 && sc.spentUsd > 0 && Math.abs(so.spentUsd - sc.spentUsd) < 1e-4, `calls ${n} scan ${sc.spentUsd} score ${so.spentUsd}`);
    }

    // T2: a multi-line private key is caught in the raw file, before numbering
    r = run(['add', 'pemfx', '--repo', pemfx]);
    check('add accepts the PEM fixture', r.code === 0, r.err);
    reset();
    r = run(['red', 'pemfx', '--no-deps', '--no-intel']);
    check('T2: a multi-line private key blocks red\'s send', r.code === 3 && /nothing was sent/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    check('T2: the key appears in no output', !pemBody.some((l) => r.out.includes(l) || r.err.includes(l)));
    const pemHit = storedFinding('pemfx', 'app/api/p/route.ts');
    reset();
    r = run(['blue', idOf(pemHit)]);
    check('T2: blue\'s excerpt of the same file is blocked too', !!pemHit && r.code === 3 && /nothing was sent/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);

    // D2 and D3: each secret shape blocks the send with 0 calls
    r = run(['add', 'shapes', '--repo', shapes, '--proof', 'attested', '--include', 'app']);
    for (const [name, text] of Object.entries(SHAPES)) {
      write(shapes, 'app/api/s/route.ts', `${text}\nexport const SHAPE_MARKER = 1;\n`);
      reset();
      r = run(['red', 'shapes', '--no-deps', '--no-intel']);
      check(`D: ${name} blocks the send with 0 provider calls`, r.code === 3 && /nothing was sent/.test(r.err) && calls().length === 0, `${r.code} ${r.err.slice(0, 200)} calls ${calls().length}`);
    }

    // 598-11 and S7: a secret only in blue's finding view, and a scan that goes on past it
    {
      const H = freshHome('view', ['fx']);
      const ghToken = `${'gh'}${'p_'}${'Vw3'.repeat(12)}`;
      const leakF = { id: 'aaaaaaaaaaa1', target: 'fx', status: 'open', openedAt: new Date().toISOString(), class: 'x', severity: 'high', path: '/api/users', line: 0, claim: `the route leaks ${ghToken}`, source: 'live', reproduction: { kind: 'http', method: 'GET', path: '/api/users' } };
      const okF = { ...leakF, id: 'aaaaaaaaaaa2', claim: 'the route is open' };
      fs.mkdirSync(path.join(H, 'findings'), { recursive: true });
      fs.writeFileSync(path.join(H, 'findings', `${leakF.id}.json`), JSON.stringify(leakF));
      fs.writeFileSync(path.join(H, 'findings', `${okF.id}.json`), JSON.stringify(okF));
      reset();
      r = run(['blue', leakF.id], { RED_BLUE_HOME: H });
      check('598-11: a secret only in blue\'s finding view gives exit 3 and 0 calls', r.code === 3 && /nothing was sent/.test(r.err) && calls().length === 0 && !r.err.includes(ghToken), `${r.code} ${r.err}`);
      check('S7: a refused blue marks the finding blocked', json(read(path.join(H, 'findings', `${leakF.id}.json`))).status === 'blocked', read(path.join(H, 'findings', `${leakF.id}.json`)).slice(0, 200));
      fs.writeFileSync(path.join(H, 'findings', `${leakF.id}.json`), JSON.stringify(leakF));
      reset();
      r = run(['scan', '--no-intel', '--no-model', '--json'], { RED_BLUE_HOME: H });
      check('S7: scan goes on past a refused blue: the next finding is judged', json(read(path.join(H, 'findings', `${okF.id}.json`))).status === 'confirmed' && json(read(path.join(H, 'findings', `${leakF.id}.json`))).status === 'blocked', `${r.code} ${r.out.slice(0, 300)} ${r.err}`);
    }

    // K13: the well-known proof follows no redirect
    reset();
    r = run(['add', 'k13', '--url', `http://127.0.0.1:${port2}`, '--api', '/x', '--proof', 'well-known']);
    check('K13: a well-known that redirects to a host holding the token leaves the host pending', r.code === 0 && /PENDING/.test(r.out), r.out + r.err);
    check('K13: the redirect target got no request', lines(reqLog).some((l) => l.startsWith('S2 ')) && !lines(reqLog).some((l) => /\?t=k13/.test(l)), read(reqLog));

    // T1: no planted program runs, in default red, blue and scan
    r = run(['add', 'npmplant', '--repo', npmplant]);
    check('add accepts the planted-program fixture', r.code === 0, r.err);
    check('T1: the fsmonitor plant is armed (git itself runs it)', fsmonArmed, 'git status did not run the planted fsmonitor');
    if (process.platform === 'win32') check('T1: the planted git.exe fixture exists', gitPlanted, 'could not link or copy node');
    {
      const drop = ['NoDefaultCurrentDirectoryInExePath'];
      const none = () => !fs.existsSync(gitPwned) && !fs.existsSync(npmPwned) && !fs.existsSync(fsmonPwned);
      const what = () => `${read(gitPwned)} ${read(npmPwned)} ${read(fsmonPwned)}`;
      for (const f of [gitPwned, npmPwned, fsmonPwned]) fs.rmSync(f, { force: true });
      r = run(['red', 'npmplant', '--json'], {}, drop);
      const plantHit = storedFinding('npmplant', 'app/api/o/route.ts');
      check('T1: default red runs no git, npm or fsmonitor planted in the target', !!plantHit && none(), `${what()} ${r.code} ${r.err.slice(0, 300)}`);
      r = run(['blue', idOf(plantHit)], {}, drop);
      check('T1: blue, which re-runs the gate rule, runs no planted program', /confirm|reject/.test(r.out) && none(), `${what()} ${r.code} ${r.out.slice(0, 200)} ${r.err.slice(0, 300)}`);
      r = run(['scan'], {}, drop);
      check('T1: scan runs no planted program', /\bnpmplant\b/.test(r.out) && none(), `${what()} ${r.code} ${r.err.slice(0, 300)}`);
    }

    // B: the script holds no way to start a process
    {
      const text = read(SCRIPT);
      for (const [name, re] of [['child_process', /child_process/], ['worker_threads', /worker_threads/], ['vm', /require\(\s*['"](node:)?vm['"]\s*\)/], ['process.binding', /process\s*\.\s*(binding|_linkedBinding|dlopen)/]]) {
        check(`B: no ${name} reference in the script`, !re.test(text), (re.exec(text) || [''])[0]);
      }
      // Condition 4: no URL or key comes from the environment beyond the home and the key variable.
      const envReads = [...new Set(text.match(/process\.env(\.\w+|\[[^\]]+\])?/g) || [])];
      check('egress: the script reads the env only for RED_BLUE_HOME and the provider key', envReads.length > 0 && envReads.every((e) => e === 'process.env.RED_BLUE_HOME' || e === 'process.env[p.keyEnv]'), envReads.join(' '));
    }

    // R3: the surface never leaves the repo
    r = run(['add', 'junc', '--repo', junc, '--proof', 'attested']);
    check('add accepts the junction fixture', r.code === 0, r.err);
    reset();
    r = run(['red', 'junc', '--no-deps', '--no-intel', '--json']);
    const juncCall = calls().find((c) => c.role === 'red');
    check('R3: a file reached through a junction to outside the repo is not sent', juncMade && juncCall && /app\/api\/z\/route\.ts/.test(juncCall.prompt) && !juncCall.prompt.includes(OUTSIDE), `junction made: ${juncMade}; ${r.err}`);
    check('S3: a hard link to a file outside the repo is not sent', hardMade && juncCall && !juncCall.prompt.includes(HARD), `hard link made: ${hardMade}`);
    check('population: links are counted as excluded', (json(r.out).population || { excluded: {} }).excluded.link >= 2, JSON.stringify((json(r.out).population || {}).excluded));

    // M3: a live-format credential blocks the send on its own
    r = run(['add', 'stripey', '--repo', stripey, '--include', 'lib']);
    reset();
    r = run(['red', 'stripey', '--no-deps', '--no-intel']);
    check('M3: a live-format credential (no assignment keyword) blocks the send', r.code === 3 && /live-format-credential/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);

    // Condition 1: ignore files and the deny list
    r = run(['add', 'walkfx', '--repo', walkfx, '--proof', 'attested', '--include', 'app']);
    reset();
    r = run(['red', 'walkfx', '--no-intel', '--json']);
    const walkCall = calls().find((c) => c.role === 'red') || { prompt: '' };
    const wp = json(r.out).population || { excluded: {}, excludedPaths: {} };
    check('walk: a file not ignored is sent, nested folders included', r.code === 0 && walkCall.prompt.includes('WALK_OK_MARKER') && walkCall.prompt.includes('KEEP_NESTED_MARKER'), `${r.code} ${r.err.slice(0, 300)}`);
    for (const [what, [rel, m]] of Object.entries(IGNORED)) {
      check(`walk: ${what} gives 0 bytes in the payload`, !walkCall.prompt.includes(m) && !walkCall.prompt.includes(rel), rel);
    }
    const denyLeaks = DENY.filter((d) => walkCall.prompt.includes(`DENY_${d.replace(/\W/g, '')}_MARKER`) || !((wp.excludedPaths || {}).denyDir || []).includes(`app/${d}`));
    check('walk: one file under each denied folder gives 0 bytes, counted as deny dir', walkCall.prompt.length > 0 && denyLeaks.length === 0, `leaked or uncounted: ${denyLeaks.join(', ')}; ${JSON.stringify((wp.excludedPaths || {}).denyDir)}`);
    check('walk: a denied folder is matched whatever its case', walkCall.prompt.length > 0 && !walkCall.prompt.includes('DENY_CASE_MARKER'));
    check('walk: ignored entries are counted under the ignore rule', wp.excluded.ignore >= 6, JSON.stringify(wp.excluded));

    // D1: never-send types are never read, whatever the include list says
    r = run(['add', 'd1fx', '--repo', d1fx, '--proof', 'attested', '--include', 'app']);
    reset();
    r = run(['red', 'd1fx', '--no-intel', '--json']);
    const d1Call = calls().find((c) => c.role === 'red') || { prompt: '' };
    const d1p = json(r.out).population || { excludedPaths: {} };
    const ns = (d1p.excludedPaths || {}).neverSend || [];
    const d1miss = D1.filter((n) => !ns.includes(`app/${n}`) || d1Call.prompt.includes(`D1_${n.replace(/\W/g, '_')}_MARKER`));
    check('D1: every never-send type is excluded as never-send and gives 0 bytes', d1Call.prompt.includes('D1_OK_MARKER') && d1miss.length === 0, `missing: ${d1miss.join(', ')}`);

    // Condition 2: D4 redacts in place and keeps ordinary code
    r = run(['add', 'entropyfx', '--repo', entropyfx, '--proof', 'attested', '--include', 'app']);
    reset();
    r = run(['red', 'entropyfx', '--no-intel', '--json']);
    const eCall = calls().find((c) => c.role === 'red') || { prompt: '' };
    const ep = json(r.out).population || {};
    check('D4: a real 40-character random key is redacted in place', r.code === 0 && !eCall.prompt.includes(entropyKey) && /\[REDACTED-HIGH-ENTROPY\]/.test(eCall.prompt), `${r.code} ${r.err.slice(0, 200)}`);
    check('D4: the rest of the file is still sent', eCall.prompt.includes('ENTROPY_CODE_MARKER'));
    const ordinaryLost = ORDINARY.filter((l) => !eCall.prompt.includes(l));
    check('D4: long import paths and long camelCase names are not redacted', eCall.prompt.length > 0 && ordinaryLost.length === 0, ordinaryLost.join(' | '));
    const gluedSent = GLUED.filter((g) => eCall.prompt.includes(g.slice(-32)));
    check('D4: a random key glued to a path or a name is redacted', eCall.prompt.length > 0 && gluedSent.length === 0 && /const glued0 = '\[REDACTED-HIGH-ENTROPY\]'/.test(eCall.prompt), gluedSent.join(' | '));
    check('D4: the code around an integrity hash still reaches the payload', /const integrity = '/.test(eCall.prompt) && !eCall.prompt.includes(integrity.slice(7)));
    check('D4: the population counts the redacted file', (ep.redactedFiles || []).some((f) => f.path === 'app/api/e/route.ts') && ep.redactions >= 2, JSON.stringify(ep.redactedFiles));

    // Condition 3: a run that sent 0 files says so and exits 3
    r = run(['add', 'vulnfx', '--repo', vulnfx]);
    check('add accepts the lockfile fixture', r.code === 0, r.err);
    reset();
    r = run(['red', 'vulnfx', '--no-intel', '--json']);
    check('population: a red whose model layer sent 0 files says so and exits 3', r.code === 3 && /0 files/.test(r.err) && (json(r.out).population || {}).sent === 0, `${r.code} ${r.err}`);
    {
      const H = freshHome('zero', ['vulnfx']);
      r = run(['scan', '--no-intel'], { RED_BLUE_HOME: H });
      check('population: a scan that sent 0 files says so and exits 3', r.code === 3 && /0 files/.test(r.out + r.err), `${r.code} ${r.out} ${r.err}`);
    }

    // intel: public exploit feeds against the lockfile
    reset();
    r = run(['red', 'vulnfx', '--no-model', '--dry-run', '--json']);
    check('a dry run sends no package list to the intel feeds', r.code === 0 && !lines(reqLog).length && /not sent to OSV/.test(r.out), read(reqLog) + r.out);
    reset();
    r = run(['red', 'vulnfx', '--no-model', '--json']);
    const iv = json(r.out);
    const mal = (iv.opened || []).find((x) => x.class === 'malicious-package');
    const kevHit = (iv.opened || []).find((x) => x.class === 'dependency-advisory' && x.severity === 'critical');
    check('intel flags a malicious package as critical', r.code === 0 && !!mal && mal.severity === 'critical', r.out + r.err);
    check('intel raises a moderate advisory to critical when CISA KEV lists its CVE', !!kevHit, JSON.stringify(iv.opened));
    check('intel drops a dev-only advisory below high', (iv.opened || []).length === 2, JSON.stringify(iv.opened));
    const oldF = json(read(path.join(HOME, 'findings', `${idOf(kevHit)}.json`)));
    check('intel groups a package: the KEV advisory leads, the rest are counted, the fix is the highest version', /GHSA-aaaa-bbbb-cccc/.test(oldF.claim) && /2 more high or worse/.test(oldF.claim) && /fixed in 10\.0\.0 or later/.test(oldF.claim), oldF.claim);
    check('intel asks OSV, KEV and EPSS, nothing else', lines(reqLog).every((l) => /^(POST \/v1\/querybatch|GET \/v1\/vulns\/|GET \/kev\.json|GET \/epss)/.test(l)) && lines(reqLog).some((l) => /kev/.test(l)), read(reqLog));
    reset();
    r = run(['red', 'vulnfx', '--no-model', '--json']);
    check('a second run reads KEV and advisories from the cache', !lines(reqLog).some((l) => /kev|vulns/.test(l)), read(reqLog));
    reset();
    r = run(['blue', idOf(mal), '--json']);
    const bi = json(r.out);
    check('blue reproduces an intel finding by asking OSV again', r.code === 0 && bi.verdict === 'confirm' && /OSV still lists MAL-2026-1/.test((bi.reproduction || {}).detail), r.out + r.err);
    {
      const npmF = { id: 'bbbbbbbbbbb1', target: 'vulnfx', status: 'open', openedAt: new Date().toISOString(), class: 'dependency-advisory', severity: 'critical', path: 'package-lock.json', line: 0, claim: 'evilpkg has a critical advisory', source: 'deps', reproduction: { kind: 'npm-audit', package: 'evilpkg' } };
      fs.writeFileSync(path.join(HOME, 'findings', `${npmF.id}.json`), JSON.stringify(npmF));
      reset();
      r = run(['blue', npmF.id, '--json']);
      check('B1: blue reproduces an older npm-audit finding through OSV, not npm', r.code === 0 && /OSV/.test((json(r.out).reproduction || {}).detail) && lines(reqLog).some((l) => /querybatch/.test(l)), r.out + r.err);
    }
    {
      const H = freshHome('osv500', ['vulnfx'], { intel: { osv: `${base}/osv500`, kev: `${base}/kev.json`, epss: `${base}/epss`, hn: `${base}/hn`, timeoutMs: 5000 } });
      r = run(['red', 'vulnfx', '--no-model', '--json'], { RED_BLUE_HOME: H });
      check('598-7: an OSV error gives a note and an indeterminate result (exit 2)', r.code === 2 && json(r.out).indeterminate === true && (json(r.out).notes || []).some((n) => /OSV|500/.test(n)), `${r.code} ${r.out.slice(0, 400)} ${r.err}`);
      r = run(['scan', '--no-model', '--json'], { RED_BLUE_HOME: H });
      check('598-7: a scan row with an OSV error is indeterminate', ((json(r.out).rows || [])[0] || {}).indeterminate === true && r.code === 2, `${r.code} ${r.out.slice(0, 400)}`);
      const R = freshHome('osvredir', ['vulnfx'], { intel: { osv: `${base}/osvredir`, kev: `${base}/kev.json`, epss: `${base}/epss`, hn: `${base}/hn`, timeoutMs: 5000 } });
      reset();
      r = run(['red', 'vulnfx', '--no-model', '--json'], { RED_BLUE_HOME: R });
      check('egress: an OSV redirect is an error and is not followed', r.code === 2 && lines(reqLog).includes('POST /osvredir/v1/querybatch') && !lines(reqLog).some((l) => / \/v1\/querybatch$/.test(l)), `${r.code} ${read(reqLog)}`);
      const P = freshHome('osvplain', ['vulnfx'], { intel: { osv: 'http://example.invalid', kev: `${base}/kev.json`, epss: `${base}/epss`, hn: `${base}/hn`, timeoutMs: 5000 } });
      r = run(['red', 'vulnfx', '--no-model', '--json'], { RED_BLUE_HOME: P });
      check('egress: an OSV URL that is plain http to a public host is refused', r.code === 2 && (json(r.out).notes || []).some((n) => /https/.test(n)), `${r.code} ${r.out.slice(0, 300)}`);
    }
    fs.writeFileSync(path.join(vulnfx, 'package-lock.json'), JSON.stringify({ ...LOCK, packages: { '': {}, 'node_modules/oldlib': { version: '2.0.1' } } }));
    reset();
    r = run(['blue', idOf(kevHit), '--json']);
    const bk = json(r.out);
    check('blue rejects an intel finding once the package is upgraded, with no model call', bk.verdict === 'reject' && /no longer installed/.test((bk.reproduction || {}).detail) && !calls().length, r.out + r.err);
    reset();
    r = run(['intel', '--dry-run']);
    check('intel --dry-run sends no Hacker News query', r.code === 0 && !lines(reqLog).length && /not sent/.test(r.out), r.out);
    r = run(['intel', '--json']);
    const il = json(r.out);
    check('intel keeps stories naming a shipped package or the stack and drops the rest', r.code === 0 && il.leads.length === 2 && il.leads[0].match.includes('evilpkg') && il.leads.some((l) => l.match.includes('next.js')), r.out + r.err);
    check('intel records leads privately under the home folder', fs.existsSync(path.join(HOME, 'intel', 'leads.jsonl')));
    r = run(['intel']);
    check('intel prints a table on a repeat run', r.code === 0 && /fresh exploit stories/.test(r.out), r.out + r.err);

    // lockfiles in process
    const { lockPackages, scanOutbound, parseJsonAnswer, probe } = exported;
    const has = (fn) => typeof fn === 'function';
    const v1 = path.join(tmp, 'lock-v1');
    fs.mkdirSync(v1, { recursive: true });
    fs.writeFileSync(path.join(v1, 'package-lock.json'), JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.0.0', dev: true } } } } }));
    const v1p = has(lockPackages) ? lockPackages(v1) : [];
    check('lockPackages reads a v1 lockfile with nested dependencies', v1p.length === 2 && v1p.some((p) => p.name === 'b' && p.version === '2.0.0' && p.dev), JSON.stringify(v1p));
    check('lockPackages reads a folder with no lockfile as empty', has(lockPackages) && lockPackages(path.join(tmp, 'nowhere')).length === 0);
    const hl = path.join(tmp, 'lock-hard');
    fs.mkdirSync(hl, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'outside-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/outside-only-pkg': { version: '1.0.0' } } }));
    let hlMade = false;
    try { fs.linkSync(path.join(tmp, 'outside-lock.json'), path.join(hl, 'package-lock.json')); hlMade = true; } catch { /* reported below */ }
    check('T8: lockPackages reads no lockfile that is a hard link to a file outside the repo', has(lockPackages) && hlMade && lockPackages(hl).length === 0, `hard link made: ${hlMade}`);

    // the outbound scan, in process
    if (has(scanOutbound)) {
      const sc = scanOutbound('mail ops@example.org from 10.2.3.4, call +40 721 000 111, id 3f2a1b4c-1d2e-4f3a-8b9c-0d1e2f3a4b5c');
      check('the outbound scan redacts email, IP, phone and user id', sc.blocked.length === 0 && sc.redacted.length === 4 && !/example\.org|10\.2\.3\.4|721|3f2a1b4c/.test(sc.text), sc.text);
      const jwt = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0', '.', 'Qw8Er7Ty6Ui5Op4As3Df2Gh1'].join('');
      check('the outbound scan blocks a JWT and an assigned secret', scanOutbound(`a ${jwt}`).blocked.length >= 1 && scanOutbound(`apiKey = "${'Zq9'.repeat(8)}"`).blocked.length >= 1);
      check('the outbound scan lets a placeholder through', scanOutbound('apiKey = "your-key-goes-here-please"').blocked.length === 0);
      for (const [name, text] of Object.entries(SHAPES)) check(`D in process: ${name} is blocked`, scanOutbound(text).blocked.length > 0);
      const ord = scanOutbound(ORDINARY.join('\n'));
      check('D4 in process: ordinary imports and names carry no redaction', ord.redacted.length === 0 && ord.blocked.length === 0, JSON.stringify(ord.redacted));
      for (const g of [...GLUED, `database_password=${glueKey('glued-assign')}`]) {
        const sg = scanOutbound(g);
        check(`D4 in process: a glued key is caught (${g.slice(0, 24)}...)`, sg.blocked.length > 0 || /\[REDACTED-HIGH-ENTROPY\]/.test(sg.text), sg.text);
      }
      check('D4 in process: a random key is redacted, not blocked', scanOutbound(`x = ${entropyKey};`).blocked.length === 0 && /\[REDACTED-HIGH-ENTROPY\]/.test(scanOutbound(`x = ${entropyKey};`).text));
      const hex = crypto.createHash('sha256').update('hex-fixture').digest('hex');
      check('D4 in process: a 64-character hex digest is redacted', /\[REDACTED-HIGH-ENTROPY\]/.test(scanOutbound(`const h = "${hex}";`).text));
    } else check('the outbound scan is exported for in-process checks', false);
    check('parseJsonAnswer reads a bare object and refuses prose', has(parseJsonAnswer) && parseJsonAnswer('x {"a":1} y').a === 1 && parseJsonAnswer('no json') === null && parseJsonAnswer('') === null);
    if (has(probe)) {
      const fakeRun = { dryRun: false, config: { probeIntervalMs: 0, probeTimeoutMs: 2000 }, lastProbeAt: 0 };
      const site = { url: base, hosts: [`127.0.0.1:${port}`] };
      const refusedBy = async (req, t = site) => { try { await probe(fakeRun, t, req); return null; } catch (e) { return e.message; } };
      check('a probe to another host is refused', /not one of the target's hosts/.test(await refusedBy({ url: 'https://example.org/' })));
      check('a write method is refused', /not read-only/.test(await refusedBy({ method: 'POST', path: '/api/users' })));
      check('a cron path is refused', /cron/.test(await refusedBy({ path: '/api/cron/daily' })));
      check('a deny-check-only path refuses credentials', /deny check/.test(await refusedBy({ path: '/api/stripe-webhook', headers: { authorization: 'x' } })));
      check('plain http to a public host is refused', /https only/.test(await refusedBy({ path: '/' }, { url: 'http://example.org', hosts: ['example.org'] })));
      check('a malformed probe URL is refused', /not a URL/.test(await refusedBy({ path: '/' }, { url: 'not a url', hosts: ['x'] })));
      reset();
      const encoded = [];
      for (const p of ['/api/%63ron/daily', '/api/cr%6Fn', '/api/c%72on']) encoded.push(await refusedBy({ path: p }));
      check('E: percent-encoded cron paths are refused with 0 requests', encoded.every((m) => m) && lines(reqLog).length === 0, JSON.stringify(encoded));
      check('E: any % in a probe path is refused', /%/.test(await refusedBy({ path: '/api/%75sers' }) || '') && lines(reqLog).length === 0, read(reqLog));
      check('E: a backslash in a probe path is refused', /\\/.test(await refusedBy({ path: '/api\\users' }) || '') && lines(reqLog).length === 0, read(reqLog));
      const dead = await probe(fakeRun, { url: 'http://127.0.0.1:1', hosts: ['127.0.0.1:1'] }, { path: '/' });
      check('a probe to a closed port reports status 0, not a crash', dead.status === 0);
    } else check('probe is exported for in-process checks', false);

    // Condition 4: the key never appears in any output, ledger line or finding
    {
      const homes = [HOME, ...fs.readdirSync(tmp).filter((n) => n.startsWith('home-')).map((n) => path.join(tmp, n))];
      const stored = homes.map((h) => read(path.join(h, 'ledger.jsonl')) + fs.readdirSync(h).filter((n) => n === 'findings').flatMap(() => fs.readdirSync(path.join(h, 'findings')).map((n) => read(path.join(h, 'findings', n))))).join('\n');
      check('egress: the planted key appears in no output, ledger line or finding', outputs.length > 50 && !outputs.some((o) => o.includes(KEY)) && !stored.includes(KEY), `${outputs.length} outputs`);
    }
  } finally {
    server.kill();
  }
  process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => { process.stdout.write(`crashed: ${e.stack}\n`); process.exitCode = 1; });
