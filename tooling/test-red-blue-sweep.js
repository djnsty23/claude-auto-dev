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
require('./red-blue-parser').useRepoParser();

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
const osvLog = path.join(tmp, 'osv-bodies.log');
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
const reset = () => { fs.rmSync(marker, { force: true }); fs.rmSync(reqLog, { force: true }); fs.rmSync(osvLog, { force: true }); };
// Every OSV querybatch body the fixture received, one per line.
const osvBodies = () => lines(osvLog);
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
    unreadable: a('/unreadable'),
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
  fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ role, path: req.url, prompt, maxTokens: j.max_tokens, provider: j.provider || null, hasKey: !!(req.headers['x-api-key'] || req.headers.authorization) }) + '\\n');
  if (prefix === '/err') { res.writeHead(500); return res.end('{}'); }
  if (prefix === '/redir') { res.writeHead(307, { location: '/v1/messages' }); return res.end(); }
  const text = role === 'red' ? RED : role === 'blue' ? (prefix === '/unreadable' ? 'this answer is not json' : '{"verdict":"confirm","reason":"' + (openai ? 'http openai' : 'http anthropic') + '"}') : '[]';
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
    if (req.url === '/osvslow/v1/querybatch' || req.url === '/api/slow') {
      return setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"results":[]}'); }, 8000);
    }
    if (req.url === '/v1/querybatch') {
      fs.appendFileSync(${JSON.stringify(osvLog)}, body.split('\\n').join(' ') + '\\n');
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
const LOCK = { name: 'vulnfx', lockfileVersion: 3, packages: { '': { name: 'vulnfx' }, 'node_modules/evilpkg': { version: '1.0.0', resolved: 'https://registry.npmjs.org/evilpkg/-/evilpkg-1.0.0.tgz' }, 'node_modules/oldlib': { version: '2.0.0', resolved: 'https://registry.npmjs.org/oldlib/-/oldlib-2.0.0.tgz' }, 'node_modules/devlib': { version: '1.0.0', resolved: 'https://registry.npmjs.org/devlib/-/devlib-1.0.0.tgz', dev: true }, 'node_modules/safe': { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz' } } };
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
fs.writeFileSync(path.join(outsideDir, 'route.ts'), `export const ${OUTSIDE} = 1;\n`);
const junc = makeRepo('junc', { 'app/api/z/route.ts': 'export async function GET() { return 1; }\n' }, null);
let juncMade = false;
try { fs.symlinkSync(path.join(tmp, 'outside-dir'), path.join(junc, 'app', 'j'), 'junction'); juncMade = true; } catch { /* reported below */ }
// S3: a hard link inside the repo to a file outside it.
const HARD = 'OUTSIDE_HARDLINK_MARKER_9012';
fs.writeFileSync(path.join(tmp, 'outside-hard.ts'), `export const ${HARD} = 1;\n`);
let hardMade = false;
try { fs.mkdirSync(path.join(junc, 'app', 'api', 'h'), { recursive: true }); fs.linkSync(path.join(tmp, 'outside-hard.ts'), path.join(junc, 'app', 'api', 'h', 'route.ts')); hardMade = true; } catch { /* reported below */ }

// M3: a key only the live-format credential rule knows (no "key =" for the assigned-secret rule).
const stripey = makeRepo('stripey', { 'lib/pay.ts': `const k = "${'sk_'}${'live_'}Zq9Xw2Lm4Nb7Vc1Rt8Yp3Ks6";\nexport default k;\n` }, 'https://github.com/fixture-owner/stripey.git');

// Condition 1: the walk honours ignore files and a hard deny list.
const DENY = ['.git', 'node_modules', '.next', 'dist', 'build', 'out', 'coverage', '.turbo', '.vercel', '.claude'];
const walkfx = makeRepo('walkfx', {
  '.gitignore': '# generated\n\n*.gen.ts\n/app/api/anch/\n**/skipme/**\ngen?/\napp/api/neg/\n!app/api/neg/route.ts\napp/api/Private/\napp/api/shout/\n',
  'app/api/ok/route.ts': 'export const WALK_OK_MARKER = 1;\n',
  'app/sub/keep.ts': 'export const KEEP_NESTED_MARKER = 1;\n',
  'app/sub/.gitignore': 'local-*.ts\n',
}, null);
const IGNORED = {
  'a glob (*.gen.ts)': ['app/api/a.gen.ts', 'IGN_GLOB_MARKER'],
  'an anchored folder (/app/api/anch/)': ['app/api/anch/route.ts', 'IGN_ANCH_MARKER'],
  'a double star (**/skipme/**)': ['app/x/skipme/y.ts', 'IGN_DSTAR_MARKER'],
  'a ? in a folder name (gen?/)': ['app/gen1/route.ts', 'IGN_QMARK_MARKER'],
  'a negated file under an ignored folder, over-excluded': ['app/api/neg/route.ts', 'IGN_NEG_MARKER'],
  'a nested .gitignore (app/sub: local-*.ts)': ['app/sub/local-a.ts', 'IGN_NESTED_MARKER'],
  'F5: a folder named in another case (app/api/Private/)': ['app/api/private/route.ts', 'IGN_CASE_MARKER'],
  'F5: a lower-case pattern over an upper-case folder (app/api/shout/)': ['app/api/SHOUT/route.ts', 'IGN_UPPER_MARKER'],
};
for (const [rel, m] of Object.values(IGNORED)) write(walkfx, rel, `export const ${m} = 1;\n`);
for (const d of DENY) write(walkfx, `app/${d}/route.ts`, `export const DENY_${d.replace(/\W/g, '')}_MARKER = 1;\n`);
// Case does not save a denied folder: DIST is denied like dist.
write(walkfx, 'app/deep/DIST/x.ts', 'export const DENY_CASE_MARKER = 1;\n');
// F5: a .gitignore that is a hard link cannot be read safely, so what it names must not be sent.
fs.writeFileSync(path.join(tmp, 'outside-gitignore'), 'hidden-*.ts\n');
write(walkfx, 'app/hl/hidden-a.ts', 'export const IGN_HARDLINK_MARKER = 1;\n');
let hardIgnoreMade = false;
try { fs.linkSync(path.join(tmp, 'outside-gitignore'), path.join(walkfx, 'app', 'hl', '.gitignore')); hardIgnoreMade = true; } catch { /* reported below */ }

// D1: one file per never-send type, each holding a marker.
const D1 = ['.env.local', 'cert.pem', 'Upper.PEM', 'server.key', 'a.p12', 'a.pfx', 'a.jks', 'id_rsa', 'id_rsa.pub', '.npmrc', '.netrc', 'prod.tfvars', 'credentials.json', 'secrets.json', 'myServiceAccount.json', 'AuthKey.p8', 'release.keystore', 'dev.mobileprovision', 'trace.har', 'debug.log', 'data.sqlite', 'app.db'];
const d1files = { 'app/api/ok/route.ts': 'export const D1_OK_MARKER = 1;\n' };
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
  'app/api/e/route.ts': [...ORDINARY, ...GLUED.map((g, i) => `const glued${i} = '${g}';`), `const integrity = '${integrity}';`, `const PLAIN_VALUE = '${entropyKey}';`, 'export const ENTROPY_CODE_MARKER = 1;', 'export async function GET() { return Response.json({ data, integrity, PLAIN_VALUE }); }', ''].join('\n'),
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
    check('F4: a config with no runDeadlineMs takes the default and is not refused for it', !/runDeadlineMs/.test(r.err), r.err);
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
    r = run(['red', 'leaky', '--no-deps', '--json']);
    const tokenText = LEAK.split("'")[1];
    const leakyPop = json(r.out).population || { excludedPaths: {} };
    check('a planted secret is redacted in its file: the run goes on and the file is sent', r.code === 0 && !((leakyPop.excludedPaths || {}).held || []).includes('lib/config.ts') && calls().length === 1 && /=== lib\/config\.ts\n1: const token = '<str>';/.test(calls()[0].prompt), `${r.code} ${r.err} ${JSON.stringify(leakyPop.excludedPaths)}`);
    check('the secret reaches no provider call, and both files do', calls().length === 1 && calls().every((c) => !c.prompt.includes(tokenText)) && calls()[0].prompt.includes('=== lib/<seg>.ts'), read(marker));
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

    // H: terminal states and the review fixes (PR 670, round 4). Each check
    // names the defect it plants, and runs against the code as it stands.
    const findingFile = (id) => path.join(HOME, 'findings', `${id}.json`);
    const storedAt = (id) => json(read(findingFile(id)));
    const sid = idOf(staticHit);
    fs.writeFileSync(findingFile(sid), JSON.stringify({ ...storedAt(sid), status: 'open', attempts: 0 }));
    reset();
    for (let i = 0; i < 4; i += 1) r = run(['blue', sid, '--provider', 'unreadable', '--json']);
    const capped = storedAt(sid);
    const unreadableCalls = calls().filter((c) => c.role === 'blue' && c.path.startsWith('/unreadable')).length;
    check('H1: an unreadable blue answer is tried 3 times at most, then the finding is undecided and not sent again', capped.status === 'undecided' && capped.attempts === 3 && unreadableCalls === 3, `status ${capped.status} attempts ${capped.attempts} blue calls ${unreadableCalls}`);

    const rid = 'b1b1b1b1b1b1';
    fs.writeFileSync(findingFile(rid), JSON.stringify({ id: rid, target: 'fx', status: 'open', severity: 'high', kind: 'live-api-open', layer: 'live', path: 'api/x.js', line: 1, claim: 'c', createdAt: '2026-01-01T00:00:00.000Z', reproduction: { kind: 'http', method: 'GET', path: '/a%2Fb' } }));
    reset();
    r = run(['blue', rid, '--json']);
    const refusedF = storedAt(rid);
    check('H2: a probe refused inside blue ends the finding as refused, with the reason, and makes no model call', refusedF.status === 'refused' && /%/.test(refusedF.refusedReason || '') && calls().length === 0, `status ${refusedF.status} reason ${refusedF.refusedReason} calls ${calls().length}`);

    process.env.RED_BLUE_HOME = HOME;
    const sweep = require(SCRIPT);
    const keep = 'c1c1c1c1c1c1';
    for (const st of ['rejected', 'confirmed', 'blocked', 'refused', 'undecided']) {
      fs.writeFileSync(findingFile(keep), JSON.stringify({ id: keep, target: 'fx', status: st, severity: 'high', kind: 'k', layer: 'static', path: 'app/x.js', line: 1, claim: 'c', createdAt: '2026-01-01T00:00:00.000Z', rejectedReason: 'why' }));
      const again = sweep.saveFinding({ id: keep, target: 'fx', status: 'open', severity: 'high', kind: 'k', layer: 'static', path: 'app/x.js', line: 1, claim: 'c', createdAt: '2026-02-01T00:00:00.000Z' });
      const got = storedAt(keep);
      check(`H3: a finding found again keeps its ${st} status`, got.status === st && again.isNew === false && got.rejectedReason === 'why', `status ${got.status} isNew ${again.isNew}`);
    }

    const weird = 'a"b.js';
    const maskedText = typeof sweep.maskedView === 'function' ? JSON.stringify(sweep.maskedView({ claim: `in ${weird}`, nested: { p: [weird] } }, weird)) : 'missing maskedView';
    check('H4: a path holding a quote is masked field by field, not as JSON text', maskedText !== 'missing maskedView' && !maskedText.includes('a"b.js') && !maskedText.includes('a\\"b.js'), maskedText);

    const mainRepo = path.join(tmp, 'h5-main');
    fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', 'wt'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://bitbucket.org/acme/client.git\n');
    fs.writeFileSync(path.join(mainRepo, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
    const wt = path.join(tmp, 'h5-wt');
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'wt')}\n`);
    const dangling = path.join(tmp, 'h5-dangling');
    fs.mkdirSync(dangling, { recursive: true });
    fs.writeFileSync(path.join(dangling, '.git'), `gitdir: ${path.join(tmp, 'nowhere')}\n`);
    const wtProblem = typeof sweep.clientRemoteProblem === 'function' ? sweep.clientRemoteProblem(wt) : 'missing';
    const danglingProblem = typeof sweep.clientRemoteProblem === 'function' ? sweep.clientRemoteProblem(dangling) : 'missing';
    check('H5: a worktree whose origin is bitbucket is refused as client work', typeof wtProblem === 'string' && wtProblem !== 'missing' && /bitbucket/.test(wtProblem), String(wtProblem));
    check('H5: a .git file that cannot be resolved is refused, fail closed', typeof danglingProblem === 'string' && danglingProblem !== 'missing', String(danglingProblem));

    // H5, walk-up: a subfolder of a checkout is judged by the checkout's remotes.
    const subdir = path.join(mainRepo, 'app', 'sub');
    fs.mkdirSync(subdir, { recursive: true });
    const subProblem = String(sweep.clientRemoteProblem(subdir));
    check('H5: a subfolder of a bitbucket checkout is refused as client work', /bitbucket/.test(subProblem), subProblem);
    const upRepo = path.join(tmp, 'h5-upstream');
    fs.mkdirSync(path.join(upRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(upRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/app.git\n[remote "upstream"]\n\turl = https://bitbucket.org/acme/client.git\n');
    const upProblem = String(sweep.clientRemoteProblem(upRepo));
    check('H5: a bitbucket remote under another name is refused as client work', /bitbucket/.test(upProblem), upProblem);
    const noOrigin = path.join(tmp, 'h5-noorigin');
    fs.mkdirSync(path.join(noOrigin, '.git'), { recursive: true });
    fs.writeFileSync(path.join(noOrigin, '.git', 'config'), '[core]\n\tbare = false\n');
    const lostOrigin = sweep.clientRemoteProblem(noOrigin, 'git-remote');
    check('H5: a repo that had a git remote and has no origin now is refused, fail closed', typeof lostOrigin === 'string', String(lostOrigin));
    check('H5: a repo attested without a remote is still allowed', sweep.clientRemoteProblem(noOrigin, 'attested') === null, String(sweep.clientRemoteProblem(noOrigin, 'attested')));

    const pdir = path.join(tmp, 'h6-parser');
    fs.mkdirSync(path.join(pdir, 'tooling'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'red-blue-parser.js'), path.join(pdir, 'tooling', 'red-blue-parser.js'));
    const parserEnv = { ...process.env };
    delete parserEnv.RED_BLUE_TYPESCRIPT;
    const pr = spawnSync(process.execPath, ['-e', "require('./tooling/red-blue-parser').useRepoParser();"], { cwd: pdir, encoding: 'utf8', env: parserEnv, windowsHide: true });
    check('H6: a missing typescript fails with one clear message that names npm install', pr.status !== 0 && /npm install/.test(pr.stderr || ''), `exit ${pr.status} ${String(pr.stderr).slice(0, 200)}`);

    const ig = spawnSync('git', ['check-ignore', '-q', 'tooling/h7-fixture/package-lock.json'], { cwd: path.join(__dirname, '..'), windowsHide: true });
    check('H7: the .gitignore lockfile rule is anchored to the repo root', ig.status === 1, `check-ignore exit ${ig.status}`);

    // P1: an attempt is claimed before the paid request, so a call that fails spends it.
    fs.writeFileSync(findingFile(sid), JSON.stringify({ ...storedAt(sid), status: 'open', attempts: 0 }));
    reset();
    r = run(['blue', sid, '--provider', 'err', '--json']);
    const afterErr = storedAt(sid);
    check('P1: a provider error spends the attempt, and the finding stays open', afterErr.attempts === 1 && afterErr.status === 'open', `code ${r.code} attempts ${afterErr.attempts} status ${afterErr.status} ${r.err.slice(-200)}`);
    {
      // A run killed after the claim, while its request is out, has spent the attempt.
      fs.writeFileSync(findingFile(sid), JSON.stringify({ ...storedAt(sid), status: 'open', attempts: 0 }));
      reset();
      const child = spawn(process.execPath, [SCRIPT, 'blue', sid, '--provider', 'slow', '--json'], { env: { ...process.env, RED_BLUE_HOME: HOME, FAKE_KEY: KEY }, stdio: 'ignore', windowsHide: true });
      const childExit = new Promise((res) => child.on('exit', res));
      const sent = await waitFor(() => calls().some((c) => c.role === 'blue'), 20000);
      child.kill();
      await Promise.race([childExit, sleep(10000)]);
      const killed = storedAt(sid);
      check('P1: a run killed after the claim, with its request out, has spent the attempt', sent && killed.attempts === 1 && killed.status === 'open', `sent ${sent} attempts ${killed.attempts} status ${killed.status}`);
    }

    // P2: a probe that never got an answer is undecided and spends an attempt. It is not a rejection.
    {
      const DH = path.join(tmp, 'home-dead');
      fs.mkdirSync(path.join(DH, 'findings'), { recursive: true });
      fs.writeFileSync(path.join(DH, 'targets.json'), JSON.stringify({ owners: [], targets: [{ name: 'dead', kind: 'site', url: 'http://127.0.0.1:1', hosts: ['127.0.0.1:1'], hostProof: { kind: 'well-known', at: 'x' }, api: [] }] }));
      writeConfig({}, DH);
      const did = 'd1d1d1d1d1d1';
      fs.writeFileSync(path.join(DH, 'findings', `${did}.json`), JSON.stringify({ id: did, target: 'dead', status: 'open', severity: 'high', kind: 'live-api-open', layer: 'live', path: 'api/x.js', line: 1, claim: 'c', createdAt: '2026-01-01T00:00:00.000Z', reproduction: { kind: 'http', method: 'GET', path: '/x' } }));
      reset();
      r = run(['blue', did, '--json'], { RED_BLUE_HOME: DH });
      const dead = json(read(path.join(DH, 'findings', `${did}.json`)));
      check('P2: a probe with no answer is undecided and spends an attempt, never rejected', dead.status === 'open' && dead.attempts === 1 && calls().length === 0, `code ${r.code} status ${dead.status} attempts ${dead.attempts} blue calls ${calls().length} ${r.err.slice(-200)}`);
    }

    // P2: the addTarget refusal names the gitdir problem, not an old message.
    {
      const AH = path.join(tmp, 'home-add');
      fs.mkdirSync(AH, { recursive: true });
      r = run(['add', 'h5dangle', '--repo', dangling], { RED_BLUE_HOME: AH });
      check('P2: addTarget refuses an unresolvable worktree and says why, in terms of its gitdir', r.code === 3 && /gitdir/.test(r.err), `code ${r.code} ${r.err.slice(-200)}`);
    }

    // Issue 676 item 1: a refusal that makes no model call (run budget, weekly
    // ceiling, missing key, run deadline) spends no attempt. Three of them used to park a
    // finding that no model had judged.
    const reopen = (extra = {}) => fs.writeFileSync(findingFile(sid), JSON.stringify({ ...storedAt(sid), status: 'open', attempts: 0, attemptCauses: [], undecidedReason: undefined, undecidedAt: undefined, ...extra }));
    {
      const free = (args, drop) => {
        reopen();
        reset();
        for (let i = 0; i < 3; i += 1) r = run(['blue', sid, '--json', ...args], {}, drop);
        const f = storedAt(sid);
        return { ok: f.attempts === 0 && f.status === 'open' && calls().length === 0, detail: `code ${r.code} attempts ${f.attempts} status ${f.status} calls ${calls().length} ${r.err.slice(-200)}` };
      };
      let got = free(['--budget-usd', '0']);
      check('676-1: three run-budget stops make no call and spend no attempt', got.ok && r.code === 4, got.detail);
      writeConfig({ weeklyCeilingUsd: 0 });
      got = free([]);
      writeConfig();
      check('676-1: three weekly-ceiling stops make no call and spend no attempt', got.ok && r.code === 4 && /weekly ceiling/.test(r.err), got.detail);
      got = free([], ['FAKE_KEY']);
      check('676-1: three missing-key errors make no call and spend no attempt', got.ok && r.code === 2 && /no key/.test(r.err), got.detail);
      writeConfig({ runDeadlineMs: 1 });
      got = free([]);
      writeConfig();
      check('676-1: three runs past their deadline before the request make no call and spend no attempt', got.ok && r.code === 4 && /deadline/.test(r.err), got.detail);
      // Item 8: a readable verdict gives its own attempt back and keeps the earlier ones.
      reopen({ attempts: 2, attemptCauses: ['error', 'unreadable'] });
      reset();
      r = run(['blue', sid, '--json']);
      const judged = storedAt(sid);
      check('676-1: a readable verdict on a finding with 2 prior attempts keeps the count at 2', judged.status === 'confirmed' && judged.attempts === 2 && calls().length === 1, `code ${r.code} attempts ${judged.attempts} status ${judged.status} calls ${calls().length}`);
    }

    // Issue 676 item 2: the undecided reason names what spent the attempts.
    {
      const why = () => { const f = storedAt(sid); return f.status === 'undecided' ? String(f.undecidedReason) : `status ${f.status}`; };
      reopen();
      for (let i = 0; i < 4; i += 1) r = run(['blue', sid, '--provider', 'err', '--json']);
      check('676-2: three provider errors are named as failed calls, not unreadable answers', /3 failed provider calls/.test(why()) && !/unreadable/.test(why()) && /3 failed provider calls/.test(json(r.out).reason), why());
      reopen();
      for (let i = 0; i < 3; i += 1) r = run(['blue', sid, '--provider', 'unreadable', '--json']);
      check('676-2: three unreadable answers are still named as unreadable answers', /3 unreadable answers/.test(why()), why());
      reopen();
      for (let i = 0; i < 4; i += 1) r = run(['blue', sid, '--provider', 'overcap', '--json']);
      check('676-2: three answers over their cap are named as such', /3 answers over the output or charge cap/.test(why()) && !/unreadable/.test(why()), why());
      reopen();
      writeConfig({ runDeadlineMs: 5000 });
      r = run(['blue', sid, '--provider', 'slow', '--json']);
      writeConfig();
      const late = storedAt(sid);
      check('676-2: a call the run deadline cut off is recorded as that', r.code === 4 && late.attempts === 1 && (late.attemptCauses || []).join() === 'deadline', `code ${r.code} attempts ${late.attempts} causes ${late.attemptCauses} ${r.err.slice(-200)}`);
      reopen({ attempts: 3, attemptCauses: ['sent', 'no-answer'] });
      reset();
      r = run(['blue', sid, '--json']);
      check('676-2: a mixed history is counted cause by cause, and an attempt with no recorded cause is said to have none', /1 killed run/.test(why()) && /1 probe with no answer/.test(why()) && /1 attempt with no recorded cause/.test(why()) && !/unreadable/.test(why()) && calls().length === 0, why());

      const DH = path.join(tmp, 'home-dead');
      const deadFile = path.join(DH, 'findings', 'd1d1d1d1d1d1.json');
      fs.writeFileSync(deadFile, JSON.stringify({ ...json(read(deadFile)), status: 'open', attempts: 0, attemptCauses: [] }));
      for (let i = 0; i < 3; i += 1) r = run(['blue', 'd1d1d1d1d1d1', '--json'], { RED_BLUE_HOME: DH });
      const dead = json(read(deadFile));
      check('676-2: three probes with no answer are named as probes, not blue answers', dead.status === 'undecided' && /3 probes with no answer/.test(dead.undecidedReason) && !/unreadable/.test(dead.undecidedReason), `status ${dead.status} reason ${dead.undecidedReason}`);
    }

    // Issue 676 item 4: an include line refuses the repo, whatever the included
    // file holds, and the message names the include line. It does not call a
    // plain repo a worktree or submodule.
    {
      let n = 0;
      const repo = (tail, files = {}) => {
        n += 1;
        const dir = path.join(tmp, `i676-${n}`);
        fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n${tail}`);
        for (const [p, text] of Object.entries(files)) write(path.join(dir, '.git'), p, text);
        return dir;
      };
      const INC = '[include]\n\tpath = extra.config\n';
      const PLAIN = '[core]\n\tautocrlf = false\n[alias "x"]\n\tst = status\n';
      const BB = '[remote "up"]\n\turl = https://bitbucket.org/acme/client.git\n';
      const OTHER = '[remote "up"]\n\turl = https://example.invalid/acme/client.git\n';
      const OWN = '[remote "origin"]\n\turl = https://github.com/fixture-owner/x.git\n';
      const NBSP = String.fromCharCode(0xa0);
      const inc = (text) => repo(INC, { 'extra.config': text });
      const beside = (text) => repo(`${text}${INC}`, { 'extra.config': PLAIN });
      const harmless = inc(PLAIN);
      for (const [name, dir] of [
        ['a file with no remote', harmless],
        ['a quoted path next to an owned origin', repo(`${OWN}[include]\n\tpath = "../shared/git.config"\n`, { '../shared/git.config': PLAIN })],
        ['an includeIf of a file with no remote', repo('[includeIf "gitdir:/nowhere/"]\n\tpath = extra.config\n', { 'extra.config': PLAIN })],
        ['a bitbucket remote in the included file', inc(BB)],
        ['a bitbucket remote in an includeIf file', repo('[includeIf "onbranch:x"]\n\tpath = extra.config\n', { 'extra.config': BB })],
        ['a path on the header line', repo('[include] path = extra.config\n', { 'extra.config': BB })],
        ['a path on an includeIf header line', repo('[includeIf "onbranch:x"] path = extra.config\n', { 'extra.config': BB })],
        ['any remote in the included file', inc(OWN)],
        ['a remote header with a trailing comment', inc('[remote "up"] # x\n\turl = https://example.invalid/c.git\n')],
        ['a dotted remote header', inc('[remote.up]\n\turl = https://example.invalid/c.git\n')],
        ['a url rewrite in the included file', inc('[url "https://example.invalid/"]\n\tinsteadOf = gh:\n')],
        ['a nested include', inc('[include]\n\tpath = deep.config\n')],
        ['a continued line in the included file', inc('[core]\n\tx = a\\\n[remote "up"]\n')],
        ['a missing included file', repo(INC)],
        ['an included folder', repo(INC, { 'extra.config/x': '' })],
        ['a path with a comment after it', repo('[include]\n\tpath = extra.config # note\n', { 'extra.config': PLAIN })],
        ['a path with an escape', repo('[include]\n\tpath = "extra\\\\config"\n', { 'extra/config': PLAIN })],
        ['a path that starts at the home folder', repo('[include]\n\tpath = ~/extra.config\n', { '~/extra.config': PLAIN })],
        ['a second path that brings a remote', repo('[include]\n\tpath = extra.config\n\tpath = two.config\n', { 'extra.config': PLAIN, 'two.config': BB })],
        ['a bitbucket push url beside it', beside(`${OWN}\tpushurl = https://bit"bucket".org/acme/c.git\n`)],
        ['a url rewrite beside it', beside('[url "https://example.invalid/"]\n\tinsteadOf = gh:\n')],
        ['a worktree config beside it', repo(`[extensions]\n\tworktreeConfig = true\n${INC}`, { 'extra.config': PLAIN, 'config.worktree': BB })],
        ['an origin of an owner not on the list', beside('[remote "origin"]\n\turl = https://github.com/someone-else/x.git\n')],
        ['a branch remote url in the included file', inc('[branch "main"]\n\tremote = https://example.invalid/acme/client.git\n')],
        ['a second remote in the main config', beside(`${OWN}${OTHER}`)],
        ['a listed owner only in a comment', beside('[remote "origin"]\n\turl = https://example.invalid/acme/client.git # github.com/fixture-owner/x\n')],
        ['a listed owner only in the path of another host', beside('[remote "origin"]\n\turl = https://example.invalid/github.com/fixture-owner/client.git\n')],
        ['a push url of another host', beside(`${OWN}\tpushurl = https://example.invalid/acme/client.git\n`)],
        ['a path that ends in U+00A0', repo(`[include]\n\tpath = extra.config${NBSP}\n`, { 'extra.config': PLAIN, [`extra.config${NBSP}`]: OTHER })],
        ['a drive-relative path', repo('[include]\n\tpath = C:extra.config\n', { 'extra.config': PLAIN, '../extra.config': OTHER })],
      ]) {
        const got = String(sweep.clientRemoteProblem(dir, 'attested'));
        check(`676-4: an include line refuses an attested plain repo, and is named as the reason: ${name}`, /include line/.test(got) && !/worktree|submodule/.test(got), got);
      }
      for (const proof of ['git-remote', null]) {
        const got = String(sweep.clientRemoteProblem(harmless, proof));
        check(`676-4: an include line refuses a repo with proof ${proof}`, /include line/.test(got), got);
      }
      const inner = path.join(tmp, 'i676-wt');
      fs.mkdirSync(inner, { recursive: true });
      fs.writeFileSync(path.join(inner, '.git'), `gitdir: ${path.join(harmless, '.git')}\n`);
      const viaWorktree = String(sweep.clientRemoteProblem(inner, 'attested'));
      check('676-4: an include line refuses a worktree too', /include line/.test(viaWorktree), viaWorktree);
      const linked = repo('');
      fs.linkSync(path.join(linked, '.git', 'config'), path.join(linked, 'second-name'));
      const unread = String(sweep.clientRemoteProblem(linked, 'attested'));
      check('676-4: a plain repo whose config cannot be read is refused and is not called a worktree or submodule', /cannot be read/.test(unread) && !/worktree|submodule/.test(unread), unread);

      // Through the front door: add with --proof attested, then red.
      const IH = path.join(tmp, 'home-676');
      writeConfig({}, IH);
      const dir = makeRepo('i676-incl', { 'app/api/i/route.ts': USERS }, null);
      fs.appendFileSync(path.join(dir, '.git', 'config'), INC);
      fs.writeFileSync(path.join(dir, '.git', 'extra.config'), PLAIN);
      const added = run(['add', 'incl', '--repo', dir, '--proof', 'attested'], { RED_BLUE_HOME: IH });
      r = run(['red', 'incl', '--no-model', '--no-deps', '--no-intel', '--json'], { RED_BLUE_HOME: IH });
      check('676-4: red refuses an attested plain repo with an include line and names the line', added.code === 0 && r.code === 3 && /include line/.test(r.err) && !/worktree|submodule/.test(r.err), `add ${added.code} red ${r.code} ${r.err}`);
    }

    // The owner check: every url in the repo's git config is a github.com url of
    // a listed owner, whatever the proof, and a config it cannot parse is refused.
    {
      let n = 0;
      const CORE = '[core]\n\tbare = false\n';
      const repo = (text, files = {}) => {
        n += 1;
        const dir = path.join(tmp, `own-${n}`);
        fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.git', 'config'), text);
        for (const [p, body] of Object.entries(files)) write(path.join(dir, '.git'), p, body);
        return dir;
      };
      const origin = (url) => `${CORE}[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
      const OWN = origin('https://github.com/fixture-owner/x.git');
      const ELSE = 'https://example.invalid/acme/client.git';
      const refused = [
        // 1. text after a header's closing bracket
        ['header: a second header on the line', `${OWN}[core][remote "up"]\n\turl = https://github.com/fixture-owner/y\n`, /parse/],
        ['header: a second header that is an include', `${OWN}[core][include]\n\tpath = extra.config\n`, /parse/],
        ['header: a key on the line', `${OWN}[core] path = x\n`, /parse/],
        ['header: a url on the remote line', `${OWN}[remote "up"] url = ${ELSE}\n`, /parse/],
        // 2. a url that is not a listed owner's
        ['url: a second remote of another host', `${OWN}[remote "up"]\n\turl = ${ELSE}\n`],
        ['url: a second remote of an unlisted owner', `${OWN}[remote "upstream"]\n\turl = https://github.com/someone-else/x.git\n`],
        ['url: a pushurl of another host', `${OWN}[remote "origin"]\n\tpushurl = ${ELSE}\n`],
        ['url: a branch remote', `${OWN}[branch "main"]\n\tremote = ${ELSE}\n`],
        ['url: a branch pushRemote', `${OWN}[branch "main"]\n\tpushRemote = git@example.invalid:acme/client.git\n`],
        ['url: a branch remote that is a path', `${OWN}[branch "main"]\n\tremote = ../client\n`],
        ['url: remote.pushDefault', `${OWN}[remote]\n\tpushDefault = ${ELSE}\n`],
        ['url: an svn-remote', `${OWN}[svn-remote "svn"]\n\turl = https://svn.example.invalid/client\n`],
        ['url: a submodule', `${OWN}[submodule "c"]\n\turl = ${ELSE}\n`],
        ['url: a relative submodule', `${OWN}[submodule "c"]\n\turl = ../client.git\n`],
        ['url: a remote group', `${OWN}[remotes]\n\tall = origin ${ELSE}\n`],
        ['url: a partial clone source', `${OWN}[extensions]\n\tpartialClone = ${ELSE}\n`],
        ['url: any other key', `${OWN}[custom "x"]\n\tmirror = ${ELSE}\n`],
        ['url: any other key, scp form', `${OWN}[custom "x"]\n\tmirror = git@example.invalid:acme/c.git\n`],
        ['url: any other key, scp form with no user', `${OWN}[custom "x"]\n\tmirror = example.invalid:acme/c.git\n`],
        ['url: a section name', `${OWN}[lfs "${ELSE}"]\n\taccess = basic\n`],
        ['url: a remote named by its url', `${OWN}[remote "${ELSE}"]\n\tfetch = +refs/heads/*:refs/x/*\n`],
        ['url: a remote named by a path', `${OWN}[remote "../client"]\n\tfetch = +refs/heads/*:refs/x/*\n`],
        ['url: a remote helper', `${OWN}[remote "up"]\n\tvcs = hg\n`],
        ['url: an lfs url', `${OWN}[lfs]\n\turl = https://lfs.example.invalid/acme\n`],
        ['url: a url with no value', `${OWN}[remote "up"]\n\turl\n`],
        ['url: an empty url', `${OWN}[remote "up"]\n\turl =\n`],
        ['owner: only in a # comment', origin(`${ELSE} # github.com/fixture-owner/x`)],
        ['owner: only in a ; comment', origin(`${ELSE} ;https://github.com/fixture-owner/x`)],
        ['owner: only in another host\'s path', origin('https://example.invalid/github.com/fixture-owner/client.git')],
        ['owner: only in another host\'s scp path', origin('git@example.invalid:github.com/fixture-owner/client.git')],
        ['owner: only in the user part', origin('https://github.com:fixture-owner@example.invalid/fixture-owner/x.git')],
        ['owner: a host that ends in github.com', origin('https://notgithub.com/fixture-owner/x.git')],
        ['owner: a host that starts with github.com', origin('https://github.com.example.invalid/fixture-owner/x.git')],
        ['owner: a host with a port', origin('https://github.com:8443/fixture-owner/x.git')],
        ['owner: a name that starts with the owner', origin('https://github.com/fixture-owner2/x.git')],
        ['owner: a path that climbs out', origin('https://github.com/fixture-owner/../someone-else/x.git')],
        ['owner: no repo part', origin('https://github.com/fixture-owner')],
        ['owner: an encoded path', origin('https://github.com/fixture-owner/%2e%2e')],
        ['owner: an ssh host alias', origin('git@gh-work:fixture-owner/x.git')],
        ['owner: a quoted piece of another host', origin('https://exam"ple".invalid/fixture-owner/x.git')],
        // Anything the parser cannot read with certainty
        ['parse: a continued line', `${CORE}[alias]\n\tst = a\\\n[remote "up"]\n\turl = https://github.com/fixture-owner/x\n`, /parse/],
        ['parse: a lone CR', `${CORE}[alias]\n\tst = status\r[remote "up"]\r\turl = ${ELSE}\n`, /parse/],
        ['parse: a dotted section', `${CORE}[remote.up]\n\turl = ${ELSE}\n`, /parse/],
        ['parse: a control character before a header', `${CORE}\u000b[remote "up"]\n\turl = ${ELSE}\n`, /parse/],
        ['parse: an unclosed quote', `${CORE}[alias]\n\tst = "status\n`, /parse/],
        ['parse: an unknown escape', `${CORE}[alias]\n\tst = a\\qb\n`, /parse/],
        ['parse: a key before any section', `x = 1\n${CORE}`, /parse/],
        ['parse: a byte that is not UTF-8', Buffer.concat([Buffer.from(`${CORE}[user]\n\tname = caf`), Buffer.from([0xe9, 0x0a])]), /parse/],
        // 3 and 4, and the other files git reads
        ['a commondir file in a plain .git', OWN, /commondir/, { commondir: '../../elsewhere\n' }],
        ['a commondir file that names its own folder', OWN, /commondir/, { commondir: '.\n' }],
        ['a url rewrite', `${OWN}[url "https://example.invalid/"]\n\tinsteadOf = gh:\n`, /rewrite/],
        ['a push url rewrite', `${OWN}[url "https://example.invalid/"]\n\tpushInsteadOf = https://github.com/\n`, /rewrite/],
        ['an include', `${OWN}[include]\n\tpath = extra.config\n`, /include line/],
        ['another url in config.worktree', OWN, /owner/, { 'config.worktree': `[remote "up"]\n\turl = ${ELSE}\n` }],
        ['an old-style remotes file', OWN, /old-style/, { 'remotes/up': `URL: ${ELSE}\n` }],
        ['an old-style branches file', OWN, /old-style/, { 'branches/up': `${ELSE}\n` }],
      ];
      for (const [name, text, why = /owner/, files = {}] of refused) {
        const dir = repo(text, files);
        const got = ['attested', 'git-remote', null].map((k) => sweep.clientRemoteProblem(dir, k));
        check(`owner check refuses, for every proof: ${name}`, got.every((g) => typeof g === 'string' && why.test(g)), JSON.stringify(got));
      }
      const allowed = [
        ['https', OWN],
        ['https with no .git', origin('https://github.com/fixture-owner/x')],
        ['https with a user', origin('https://fixture-owner@github.com/fixture-owner/x.git')],
        ['scp form', origin('git@github.com:fixture-owner/x.git')],
        ['scp form with no .git', origin('git@github.com:fixture-owner/x')],
        ['ssh url', origin('ssh://git@github.com/fixture-owner/x.git')],
        ['ssh url with no .git', origin('ssh://git@github.com/fixture-owner/x')],
        ['upper-case host', origin('https://GitHub.COM/fixture-owner/x.git')],
        ['upper-case host, scp form', origin('git@GITHUB.com:fixture-owner/x.git')],
        ['another letter case of the owner', origin('https://github.com/Fixture-OWNER/x.git')],
        ['a quoted url with a comment after it', origin('"https://github.com/fixture-owner/x.git" # mine')],
        ['CRLF line ends', OWN.replace(/\n/g, '\r\n')],
        ['a BOM', `\uFEFF${OWN}`],
        ['a comment after a header', `${OWN}[alias] # mine\n\tst = status\n`],
        ['a normal clone with branches, a user and tools', `${OWN}[branch "fix/a-b"]\n\tremote = origin\n\tmerge = refs/heads/fix/a-b\n\tvscode-merge-base = origin/main\n[branch "local"]\n\tremote = .\n[remote]\n\tpushDefault = origin\n[user]\n\temail = fixture@example.invalid\n[core]\n\thooksPath = C:/hooks\n\teditor = "\\"C:\\\\Program Files\\\\e.exe\\" -w"\n[extensions]\n\tworktreeConfig = true\n[credential "https://github.com"]\n\thelper = store\n[submodule "s"]\n\tactive = true\n\turl = https://github.com/fixture-owner/s.git\n[lfs "https://github.com/fixture-owner/x.git/info/lfs"]\n\taccess = basic\n`, { 'config.worktree': '[user]\n\tname = fixture\n' }],
        ['two remotes of a listed owner', `${OWN}[remote "two"]\n\turl = git@github.com:fixture-owner/y.git\n\tpushurl = https://github.com/fixture-owner/y\n`],
      ];
      for (const [name, text, files = {}] of allowed) {
        const dir = repo(text, files);
        const got = ['attested', 'git-remote', null].map((k) => sweep.clientRemoteProblem(dir, k));
        check(`owner check allows a listed owner's repo: ${name}`, got.every((g) => g === null), JSON.stringify(got));
      }
      check('owner check allows an attested repo with no remote', sweep.clientRemoteProblem(repo(CORE), 'attested') === null);

      // A real clone layout: git writes the config, the linked worktree and its pointer files.
      const real = makeRepo('own-real', { 'a.js': '1\n' }, 'git@github.com:fixture-owner/real.git');
      const linked = path.join(tmp, 'own-real-wt');
      git(real, 'worktree', 'add', '-q', '-b', 'side', linked);
      check('owner check allows a listed owner\'s linked worktree', sweep.clientRemoteProblem(linked, 'git-remote') === null, String(sweep.clientRemoteProblem(linked, 'git-remote')));
      const wtConfig = path.join(real, '.git', 'worktrees', 'own-real-wt', 'config.worktree');
      fs.writeFileSync(wtConfig, `[remote "up"]\n\turl = ${ELSE}\n`);
      const viaWt = String(sweep.clientRemoteProblem(linked, 'git-remote'));
      check('owner check reads a linked worktree\'s own config too', /owner/.test(viaWt), viaWt);
      fs.unlinkSync(wtConfig);
      const pointer = path.join(linked, '.git');
      // Git hides this file on Windows, and a hidden file cannot be opened for overwrite.
      fs.unlinkSync(pointer);
      fs.writeFileSync(pointer, 'gitdir: \n');
      check('owner check refuses a .git file that names no folder', /cannot be read/.test(String(sweep.clientRemoteProblem(linked, 'attested'))));
      fs.writeFileSync(pointer, `gitdir: ${path.join(real, '.git', 'worktrees', 'own-real-wt')}\n`);
      fs.writeFileSync(path.join(real, '.git', 'worktrees', 'own-real-wt', 'commondir'), ' ../..\n');
      check('owner check refuses a commondir it cannot read as one plain path', /cannot be read/.test(String(sweep.clientRemoteProblem(linked, 'attested'))));

      // Through the front door.
      const fork = makeRepo('own-fork', { 'a.js': '1\n' }, 'https://github.com/fixture-owner/fork.git');
      r = run(['add', 'own-fork', '--repo', fork]);
      check('owner check: add accepts a listed owner\'s repo', r.code === 0, r.err);
      git(fork, 'remote', 'add', 'upstream', 'https://github.com/someone-else/fork.git');
      r = run(['red', 'own-fork', '--no-model', '--no-deps', '--no-intel', '--json']);
      check('owner check: red refuses the repo once it has another owner\'s remote', r.code === 3 && /owner/.test(r.err), `${r.code} ${r.err}`);
      r = run(['add', 'own-fork2', '--repo', fork]);
      check('owner check: add refuses it too', r.code === 3 && /owner/.test(r.err), `${r.code} ${r.err}`);
      git(fork, 'remote', 'remove', 'origin');
      r = run(['add', 'own-fork3', '--repo', fork, '--proof', 'attested']);
      check('owner check: add refuses an attested repo whose only remote is another owner\'s', r.code === 3 && /owner/.test(r.err), `${r.code} ${r.err}`);
      const targetsFile = path.join(HOME, 'targets.json');
      const t = json(read(targetsFile));
      fs.writeFileSync(targetsFile, JSON.stringify({ ...t, targets: t.targets.filter((x) => x.name !== 'own-fork') }));
    }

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
    const pemIn = (t) => pemBody.some((l) => t.includes(l)) || t.includes('PRIVATE KEY');
    check('T2: a multi-line private key reaches no provider call, and the file is sent redacted', r.code === 0 && calls().length >= 1 && calls().every((c) => !pemIn(c.prompt)) && calls()[0].prompt.includes('=== app/api/<seg>/route.ts'), `${r.code} ${r.err}`);
    check('T2: the key appears in no output', !pemBody.some((l) => r.out.includes(l) || r.err.includes(l)));
    const pemHit = storedFinding('pemfx', 'app/api/p/route.ts');
    reset();
    r = run(['blue', idOf(pemHit)]);
    check('T2: blue\'s excerpt of the same file carries no key line', !!pemHit && calls().length >= 1 && calls().every((c) => !pemIn(c.prompt)) && calls().some((c) => c.prompt.includes('=== app/api/<seg>/route.ts')), `${r.code} ${r.err} calls ${calls().length}`);

    // D2 and D3: each secret shape blocks the send with 0 calls
    r = run(['add', 'shapes', '--repo', shapes, '--proof', 'attested', '--include', 'app']);
    for (const [name, text] of Object.entries(SHAPES)) {
      write(shapes, 'app/api/s/route.ts', `${text}\nexport const SHAPE_MARKER = 1;\n`);
      reset();
      r = run(['red', 'shapes', '--no-deps', '--no-intel']);
      const secretParts = [...pemBody, rnd(40, 'aws'), rnd(32, 'jwt'), b64pem.slice(8, 48), 'PRIVATE KEY'];
      const sentOk = r.code === 0 ? calls().length >= 1 && calls()[0].prompt.includes('SHAPE_MARKER') : r.code === 3 && calls().length === 0;
      check(`D: ${name} reaches no provider call, and the file is either sent redacted or held`, sentOk && calls().every((c) => !secretParts.some((p) => c.prompt.includes(p))), `${r.code} ${r.err.slice(0, 200)} calls ${calls().length}`);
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
      check('egress: the script reads the env only for RED_BLUE_HOME, the parser path and the provider key', envReads.length > 0 && envReads.every((e) => e === 'process.env.RED_BLUE_HOME' || e === 'process.env.RED_BLUE_TYPESCRIPT' || e === 'process.env[p.keyEnv]'), envReads.join(' '));
    }

    // R3: the surface never leaves the repo
    r = run(['add', 'junc', '--repo', junc, '--proof', 'attested']);
    check('add accepts the junction fixture', r.code === 0, r.err);
    reset();
    r = run(['red', 'junc', '--no-deps', '--no-intel', '--json']);
    const juncCall = calls().find((c) => c.role === 'red');
    check('R3: a file reached through a junction to outside the repo is not sent', juncMade && juncCall && /app\/api\/<seg>\/route\.ts/.test(juncCall.prompt) && !juncCall.prompt.includes(OUTSIDE), `junction made: ${juncMade}; ${r.err}`);
    check('S3: a hard link to a file outside the repo is not sent', hardMade && juncCall && !juncCall.prompt.includes(HARD), `hard link made: ${hardMade}`);
    check('population: links are counted as excluded', (json(r.out).population || { excluded: {} }).excluded.link >= 2, JSON.stringify((json(r.out).population || {}).excluded));

    // M3: a live-format credential blocks the send on its own
    r = run(['add', 'stripey', '--repo', stripey, '--include', 'lib']);
    reset();
    r = run(['red', 'stripey', '--no-deps', '--no-intel']);
    check('M3: a live-format credential reaches no provider call, and the file is sent redacted', r.code === 0 && calls().length === 1 && calls()[0].prompt.includes('=== lib/<seg>.ts') && !calls()[0].prompt.includes('Zq9Xw2Lm4Nb7Vc1Rt8Yp3Ks6') && exported.scanOutbound(read(path.join(stripey, 'lib', fs.readdirSync(path.join(stripey, 'lib'))[0]))).blocked.some((b) => b.rule === 'live-format-credential'), `${r.code} ${r.err}`);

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
    check('F5: a folder whose .gitignore is a hard link is not walked, so what it names is never sent', hardIgnoreMade && walkCall.prompt.includes('WALK_OK_MARKER') && !walkCall.prompt.includes('IGN_HARDLINK_MARKER'), `hard link made: ${hardIgnoreMade}`);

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
    check('D4: a real 40-character random key is redacted in place', r.code === 0 && !eCall.prompt.includes(entropyKey) && /const PLAIN_VALUE = '<str>';/.test(eCall.prompt), `${r.code} ${r.err.slice(0, 200)}`);
    check('D4: the rest of the file is still sent', eCall.prompt.includes('ENTROPY_CODE_MARKER'));
    // Identifiers are kept. A module specifier or path keeps only known package and framework
    // words, every other segment is <seg>; every other literal is a marker. Written out by hand.
    const SHOWN = {
      "import { DropdownMenuSubTrigger } from '@/components/ui/dropdown-menu-v2/dropdown-menu-sub-trigger';": "import { DropdownMenuSubTrigger } from '@/components/ui/<seg>/<seg>';",
      "import { handler } from '../../../lib/handlers/es2022/webhooks/stripeWebhookHandlerV2';": "import { handler } from '../../../lib/handlers/<seg>/webhooks/<seg>';",
      "import data from 'date-fns/locale/en-US/_lib/formatDistance/index.js';": "import data from 'date-fns/<seg>/<seg>/_lib/<seg>/index.js';",
      "const bin = '/opt/ab/agent-browser-linux-x64';": "const bin = '/<seg>/<seg>/<seg>';",
      "const wt = '/Users/x/autodev-frontier/wt/F-29120000-T1-V0-1/lib/a';": "const wt = '/<seg>/<seg>/<seg>/<seg>/<seg>/lib/<seg>';",
    };
    const ordinaryLost = ORDINARY.map((l) => SHOWN[l] || (l.startsWith('import') ? l : l.replace(/'[^']*'/, "'<str>'"))).filter((l) => !eCall.prompt.includes(l));
    check('D4: identifiers and known package names are kept, unknown path segments and other literals become markers', eCall.prompt.length > 0 && ordinaryLost.length === 0, ordinaryLost.join(' | '));
    const gluedSent = GLUED.filter((g) => eCall.prompt.includes(g.slice(-32)));
    check('D4: a random key glued to a path or a name is redacted', eCall.prompt.length > 0 && gluedSent.length === 0 && eCall.prompt.includes("const glued0 = '/api/webhooks/stripe/<seg>/<seg>';") && eCall.prompt.includes("const glued1 = '<str>';"), gluedSent.join(' | '));
    check('D4: the code around an integrity hash still reaches the payload', /const integrity = '/.test(eCall.prompt) && !eCall.prompt.includes(integrity.slice(7)));
    check('D4: the population counts the redacted file', (ep.redactedFiles || []).some((f) => f.path === 'app/api/e/route.ts' && f.count >= 2), JSON.stringify(ep.redactedFiles));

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
    fs.writeFileSync(path.join(vulnfx, 'package-lock.json'), JSON.stringify({ ...LOCK, packages: { '': {}, 'node_modules/oldlib': { version: '2.0.1', resolved: 'https://registry.npmjs.org/oldlib/-/oldlib-2.0.1.tgz' } } }));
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

    // ------------------------------------------------------------ final review items
    const isFn = (fn) => typeof fn === 'function';
    const j = (...p) => p.join('');
    // A private home whose targets are owned folders, written straight to targets.json.
    const ownHome = (name, targets, extra = {}) => {
      const dir = path.join(tmp, `home-${name}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'targets.json'), JSON.stringify({ owners: [], targets: targets.map((t) => ({ kind: 'repo', proof: { kind: 'attested', at: 'x' }, ...t })) }));
      writeConfig(extra, dir);
      return dir;
    };

    // F1: each secret shape the review measured reaching a provider, alone on
    // the default surface (no include list), beside a lockfile so the OSV body
    // is real. Values are built from parts at run time.
    const SAFE_LOCK = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/safe': { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz' } } });
    const route = (body) => `${body}\nexport async function GET() { return Response.json({ ok: true }); }\n`;
    const F1 = [
      ['a JSON object with a quoted "password" key (vercel.json)', 'vercel.json', j('Correct', 'Horse', 'Battery', 'Staple', '2024!'), (s) => JSON.stringify({ env: { password: s } }, null, 2)],
      ['a JS object with a quoted "password" key (route)', 'app/api/a/route.ts', j('Correct', 'Horse', 'Battery', 'Staple', '2024!'), (s) => route(`const cfg = { "password": "${s}" };`)],
      ["'ADMIN_PASSWORD': '...' in next.config.js", 'next.config.js', j('violet', '-harbor', '-lantern'), (s) => `module.exports = { env: { 'ADMIN_PASSWORD': '${s}' } };\n`],
      ['a .env style line (route)', 'app/api/b/route.ts', j('summer', '-breeze', '-2024', '-blue'), (s) => route(`const sample = \`\nDB_PASSWORD=${s}\n\`;`)],
      ['a YAML password line (route)', 'app/api/c/route.ts', j('hunter2', 'hunter2', 'hunter2'), (s) => route(`const doc = \`\ndb:\n  password: ${s}\n\`;`)],
      ["SQL create role ... password '...' (migration)", 'supabase/migrations/0001_roles.sql', j('harbor', '-lantern', '-2024'), (s) => `create role app_writer with login password '${s}';\n`],
      ["SQL alter user ... with password '<22 random>' (migration)", 'supabase/migrations/0002_pw.sql', rnd(22, 'f1-alter'), (s) => `alter user postgres with password '${s}';\n`],
      ['vercel.json env API_TOKEN of 20 random', 'vercel.json', rnd(20, 'f1-vtok'), (s) => JSON.stringify({ env: { API_TOKEN: s } })],
      ['a route fetch to a URL holding a password and an IP host', 'app/api/d/route.ts', j('lantern', '-harbor', '-99'), (s) => route(`const hook = () => fetch('https://svc:${s}@192.168.1.20/hook');`)],
      ['a route header object "x-api-key" of 20 random', 'app/api/e/route.ts', rnd(20, 'f1-xapi'), (s) => route(`const h = { "x-api-key": "${s}" };`)],
      ['a JSON "client_secret" of 20 random (vercel.json)', 'vercel.json', rnd(20, 'f1-client'), (s) => JSON.stringify({ client_secret: s })],
      ['a postgres URL with a password and an IP host (route)', 'app/api/f/route.ts', j('summer', '2024', 'pass'), (s) => route(`const db = 'postgres://admin:${s}@10.0.0.5:5432/app';`)],
      ['netrc text in a JSON file (vercel.json)', 'vercel.json', j('hunter2', 'hunter2'), (s) => JSON.stringify({ note: `machine github.com login deploy password ${s}` })],
    ];
    const F1H = ownHome('f1', F1.map(([, file, s, make], i) => {
      const dir = path.join(tmp, `f1-${i}`);
      write(dir, 'package-lock.json', SAFE_LOCK);
      write(dir, file, make(s));
      return { name: `f1-${i}`, path: dir };
    }));
    F1.forEach(([name, , s], i) => {
      reset();
      r = run(['red', `f1-${i}`, '--json'], { RED_BLUE_HOME: F1H });
      const bodies = osvBodies();
      const leaked = (r.out + r.err).includes(s) || bodies.some((b) => b.includes(s)) || calls().some((c) => c.prompt.includes(s));
      const file = F1[i][1];
      const placed = r.code === 0 ? calls().length >= 1 && calls()[0].prompt.includes(`=== ${exported.shownPath(file)}`) : r.code === 3 && calls().length === 0;
      check(`F1: ${name} reaches no provider call and no OSV body, sent redacted or held`, placed && bodies.length >= 1 && bodies.every((b) => b.includes('"safe"')) && !leaked, `exit ${r.code}, ${calls().length} calls, ${bodies.length} OSV bodies, leaked ${leaked}`);
    });
    if (isFn(exported.scanOutbound)) {
      // Ordinary auth code, one line per suppressor, so a block rule widened too far shows here.
      const ORDINARY_AUTH = [
        'const { password } = await req.json();',
        '  password: z.string().min(8),',
        '  token: req.headers.authorization',
        '  secret: env.WEBHOOK_SECRET',
        '  token: sessionToken',
        '  this.password = newPassword',
        'token_endpoint_auth_method: client_secret_basic',
        'TOKEN_TTL_MS=86400000',
        'API_KEY=your-api-key-here',
        'TOKEN_URL=https://auth.example.org/oauth/token',
        '  password: string',
        "  tokenType: 'Bearer',",
        'const token = getToken(req)',
        'export const secret = process.env.WEBHOOK_SECRET;',
      ];
      const missed = F1.filter(([, , s, make]) => !exported.scanOutbound(make(s)).blocked.length).map(([n]) => n);
      // The strict rule holds a file on any secret name given a value that is not
      // a whole placeholder, number, boolean, env reference or plain reference.
      // These lines are held on purpose; only the ones below may pass.
      const MAY_PASS = new Set(['const { password } = await req.json();', 'TOKEN_TTL_MS=86400000', 'API_KEY=your-api-key-here', '  password: string', 'export const secret = process.env.WEBHOOK_SECRET;']);
      const wrongPass = ORDINARY_AUTH.filter((l) => !MAY_PASS.has(l) && !exported.scanOutbound(l).blocked.length);
      const wrongHold = [...MAY_PASS].filter((l) => exported.scanOutbound(l).blocked.length);
      check('F1 in process: every measured shape is blocked, the strict rule holds secret names given code, and lets placeholders pass', missed.length === 0 && wrongPass.length === 0 && wrongHold.length === 0, `missed: ${missed.join(' | ')}; passed: ${wrongPass.join(' | ')}; held: ${wrongHold.join(' | ')}`);
    } else check('F1 in process: the outbound scan is exported', false);

    // F2: the OSV body carries a plain package name and semver version only.
    const f2pw = j('deploy', '-pw-', rnd(10, 'f2pw'));
    const F2 = [
      ['a v1 version that is a git URL holding a password', f2pw, { lockfileVersion: 1, dependencies: { lib: { resolved: 'https://registry.npmjs.org/lib/-/lib-1.0.0.tgz', version: `git+https://deploy:${f2pw}@gitlab.example.com/org/lib.git#abc123` }, safe: { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz' } } }],
      ['a v1 version holding a 40-character random token', rnd(40, 'f2ver'), { lockfileVersion: 1, dependencies: { tok: { version: rnd(40, 'f2ver'), resolved: 'https://registry.npmjs.org/tok/-/tok-1.0.0.tgz' }, safe: { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz' } } }],
      ['a v3 package name that is a 40-character random token', rnd(40, 'f2name'), { lockfileVersion: 3, packages: { '': {}, [`node_modules/${rnd(40, 'f2name')}`]: { version: '1.0.0', resolved: `https://registry.npmjs.org/${rnd(40, 'f2name')}/-/x-1.0.0.tgz` }, 'node_modules/safe': { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz' } } }],
      ['a v1 version that is a git reference, not semver', 'private-thing', { lockfileVersion: 1, dependencies: { thing: { version: 'github:acme/private-thing#main', resolved: 'https://registry.npmjs.org/thing/-/thing-1.0.0.tgz' }, safe: { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz' } } }],
    ];
    const F2H = ownHome('f2', F2.map(([, , lock], i) => {
      const dir = path.join(tmp, `f2-${i}`);
      write(dir, 'package-lock.json', JSON.stringify(lock));
      write(dir, 'index.js', 'module.exports = 1;\n');
      return { name: `f2-${i}`, path: dir };
    }));
    F2.forEach(([name, s], i) => {
      reset();
      r = run(['red', `f2-${i}`, '--no-model', '--json'], { RED_BLUE_HOME: F2H });
      const bodies = osvBodies();
      const leaked = bodies.some((b) => b.includes(s));
      const notes = (json(r.out).notes || []).join(' ');
      check(`F2: ${name} is not sent to OSV, the rest is, and a note counts it`, r.code === 0 && bodies.length >= 1 && bodies.every((b) => b.includes('"safe"')) && !leaked && /1 package\(s\) not sent to OSV/.test(notes), `exit ${r.code}, ${bodies.length} OSV bodies, leaked ${leaked}, notes: ${notes.slice(0, 200)}`);
    });

    // R1, the fail-closed round. Every value below is synthetic and built from
    // parts at run time, so no complete key shape is ever written in this file.
    // The families are written by hand from the shapes a transcript scanner
    // looks for, not read from the runner, so a narrowed rule cannot narrow its
    // own test.
    const rl = (n, seed) => { let s = ''; for (let i = 0; s.length < n; i += 1) s += rnd(40, `${seed}-${i}`); return s.slice(0, n); };
    const up = (n, seed) => rl(n, seed).toUpperCase();
    const R1_FAMILIES = [
      ['aws-access-key', j('AK', 'IA', up(16, 'aws')), 'aws-access-key'],
      ['google-api-key', j('AI', 'za', rl(35, 'gapi')), 'google-api-key'],
      ['google-refresh-token', j('1/', '/0', rl(64, 'grt')), 'google-refresh-token'],
      ['anthropic-key', j('sk-', 'ant-', 'api03-', rl(40, 'ant')), 'anthropic-key'],
      ['openai-key', j('sk-', 'proj-', rl(48, 'oai')), 'openai-key'],
      ['github-pat', j('gh', 'p_', rl(36, 'ghp')), 'github-token'],
      ['github-fine-grained', j('github', '_pat_', rl(22, 'ghf1'), '_', rl(59, 'ghf2')), 'github-fine-grained'],
      ['stripe-live-key', j('sk', '_live_', rl(24, 'stripe')), 'stripe-key'],
      ['slack-token', j('xo', 'xb-', '1234567890-', rl(24, 'slack')), 'slack-token'],
      ['slack-app-token', j('xa', 'pp-1-', rl(30, 'xapp')), 'slack-app-token'],
      ['sendgrid-key', j('SG', '.', rl(22, 'sg1'), '.', rl(43, 'sg2')), 'sendgrid-key'],
      ['vercel-prefixed-token', j('vc', 'p_', rl(56, 'vcp')), 'vercel-token'],
      ['jwt-hs256', j('ey', 'J', rl(20, 'jwt1'), '.', 'ey', 'J', rl(30, 'jwt2'), '.', rl(43, 'jwt3')), 'jwt'],
      ['private-key-block', j('-----BEGIN ', 'RSA PRIV', 'ATE KEY-----'), 'private-key-block'],
      ['pkcs8-key-body', j('MII', 'EvQIBADANBgkqhkiG9w0BAQEFAASC', rl(40, 'pk8')), 'pkcs8-key-body'],
      ['url-password', j('https://', 'deploy:', rl(16, 'urlpw'), '@', 'api.example.org/x'), 'url-credentials'],
    ];
    // Each family sits in a neutral string, so its own format rule must fire.
    const neutral = (v) => `const note = 'ref ${v}';`;
    // The labelled families and the review's B1 and B2 inputs, each in the context it was measured in.
    const R1_CONTEXT = [
      ['labelled-credential (.env line)', rl(24, 'lab'), (v) => `const sample = \`\nAPI_TOKEN=${v}\n\`;`, 'assigned-secret'],
      ['labelled-app-secret (object)', rl(32, 'appsec'), (v) => `const cfg = { app_secret: "${v}" };`, 'assigned-secret'],
      ['vercel-token-near-label (prose)', rl(24, 'vnear'), (v) => `// the vercel deploy token is ${v}`, 'labelled-random'],
      ['B1 a quoted password under 16 characters', j('Tr0u', 'b4dor'), (v) => `const cfg = { password: "${v}" };`, 'assigned-secret'],
      ['B1 a quoted passphrase with spaces', j('correct horse ', 'battery staple'), (v) => `const cfg = { password: "${v}" };`, 'assigned-secret'],
      ['B1 a value holding 123456', j('Zk', '123456', 'Qm9vT'), (v) => `const cfg = { apiKey: "${v}" };`, 'assigned-secret'],
      ['B1 an unquoted value with a trailing semicolon', j('hunter2', 'hunter2'), (v) => `const sample = \`\nDB_PASSWORD=${v};\n\`;`, 'assigned-secret'],
      ['B1 an unquoted value with a trailing comment', j('hunter2', 'hunter2'), (v) => `const sample = \`\nDB_PASSWORD=${v} # prod\n\`;`, 'assigned-secret'],
      ['B1 netrc with the password first', j('s3cret', 'Pw99'), (v) => `const n = \`\npassword ${v} login deploy machine github.com\n\`;`, 'netrc'],
      ['B1 SMTP_PASS on a .env line', j('Gr8Mail', '2024'), (v) => `const sample = \`\nSMTP_PASS=${v}\n\`;`, 'assigned-secret'],
      ['B1 dbPass in an object', j('Wint3r', 'IsHere'), (v) => `const cfg = { dbPass: '${v}' };`, 'assigned-secret'],
      ['B1 a YAML password with spaces', j('correct horse ', 'battery'), (v) => `const doc = \`\ndb:\n  password: ${v}\n\`;`, 'assigned-secret'],
      ['B2 a redis URL with an empty user', rl(16, 'redis'), (v) => `const r = 'redis://:${v}@10.0.0.9:6379';`, 'url-credentials'],
      ['B2 a postgres password holding a slash', j('ab/', rl(10, 'slash')), (v) => `const d = 'postgres://admin:${v}@10.0.0.5:5432/app';`, 'url-credentials'],
      ['B2 a postgres password holding 123456', j('x', '123456', rl(8, 'ph')), (v) => `const d = 'postgres://admin:${v}@10.0.0.5/app';`, 'url-credentials'],
      ['B2 a loopback database URL with a password', j('local', 'Pw', '77'), (v) => `const d = 'postgres://postgres:${v}@localhost:54322/postgres';`, 'url-credentials'],
    ];
    const R1 = [
      ...R1_FAMILIES.map(([name, v, rule]) => [`family ${name}`, v, neutral, rule]),
      ...R1_CONTEXT,
    ];
    const R1H = ownHome('r1', R1.map(([, v, make], i) => {
      const dir = path.join(tmp, `r1-${i}`);
      write(dir, 'package-lock.json', SAFE_LOCK);
      write(dir, 'app/api/x/route.ts', route(make(v)));
      return { name: `r1-${i}`, path: dir };
    }));
    R1.forEach(([name, v, make, rule], i) => {
      reset();
      r = run(['red', `r1-${i}`, '--json'], { RED_BLUE_HOME: R1H });
      const bodies = osvBodies();
      const leaked = (r.out + r.err).includes(v) || bodies.some((b) => b.includes(v)) || calls().some((c) => c.prompt.includes(v));
      const placed = r.code === 0 ? calls().length >= 1 && calls()[0].prompt.includes('=== app/api/<seg>/route.ts') : r.code === 3 && calls().length === 0;
      check(`R1: ${name} reaches no provider call and leaks nowhere, sent redacted or held`, placed && !leaked, `exit ${r.code}, ${calls().length} calls, leaked ${leaked}`);
      // The rule that fired is the one this case is about, not a neighbour.
      const rules = isFn(exported.scanOutbound) ? exported.scanOutbound(route(make(v))).blocked.map((b) => b.rule) : [];
      check(`R1: ${name} is blocked by ${rule}`, rules.includes(rule), `rules: ${rules.join(', ')}`);
    });
    // The control: the same route with the value swapped for an ordinary word is sent.
    {
      const dir = path.join(tmp, 'r1-control');
      write(dir, 'package-lock.json', SAFE_LOCK);
      write(dir, 'app/api/x/route.ts', route(neutral('hello-world')));
      const H = ownHome('r1c', [{ name: 'r1c', path: dir }]);
      reset();
      r = run(['red', 'r1c', '--json'], { RED_BLUE_HOME: H });
      check('R1 control: the same route without a secret reaches the provider once', r.code === 0 && calls().length === 1, `exit ${r.code}, ${calls().length} calls, ${r.err.slice(0, 200)}`);
    }

    if (isFn(exported.scanOutbound)) {
      // Fail closed: a scan that throws blocks, and returns no text.
      const orig = String.prototype.matchAll;
      let thrown;
      try {
        String.prototype.matchAll = function boom() { throw new Error('planted'); };
        thrown = exported.scanOutbound('an ordinary sentence');
      } finally { String.prototype.matchAll = orig; }
      check('R1: a scan that throws blocks and returns no text', thrown.blocked.some((b) => b.rule === 'scan-error') && thrown.text === '', JSON.stringify(thrown));
      const notText = exported.scanOutbound(undefined);
      check('R1: input that is not a string blocks', notText.blocked.some((b) => b.rule === 'not-text'), JSON.stringify(notText));
      check('R1: ordinary text still passes after the planted throw is removed', exported.scanOutbound('an ordinary sentence').blocked.length === 0, '');
      // Shapes measured as false blocks on this repo's own plugins, each written by hand.
      const R1_ORDINARY = [
        'const sessionId = carrier.read(cwd, harnessSessionId);',
        'WHERE session_id = ?),',
        '  sessionId: sid,',
        '// The other order is a bypass: a control character first.',
        '    let pass = 0, fail = 0;',
        "// A paid key in the judge's env bills per token: refuse like a deferral.",
        '        return { acquired: true, token: meta.token, runId: meta.runId };',
        "  return { base: url, headers: { apikey: key, authorization: `Bearer ${key}` } };",
        "o.credentials = 'same-origin';",
        'entry.verifyToken = token;',
        "if (k) document.cookie = k + '=; path=/';",
        'STRIPE_SECRET_KEY=sk_test_...',
        "  'live-cors-credentials': { severity: 'error' },",
        ' * beside a password field, which is where a fixture login usually lives.',
        "const auth = \`VERCEL_TOKEN=\"\$(doppler secrets get VERCEL_TOKEN --plain)\"\`;",
      ];
      // The strict rule holds these on purpose: a secret name given anything but a
      // whole placeholder, number, boolean, env reference or plain reference. A
      // held line costs one file of coverage, never a leak.
      const R1_HELD = new Set([
        '    let pass = 0, fail = 0;',
        "// A paid key in the judge's env bills per token: refuse like a deferral.",
        '        return { acquired: true, token: meta.token, runId: meta.runId };',
        "  return { base: url, headers: { apikey: key, authorization: `Bearer ${key}` } };",
        "o.credentials = 'same-origin';",
        "if (k) document.cookie = k + '=; path=/';",
        "  'live-cors-credentials': { severity: 'error' },",
        ' * beside a password field, which is where a fixture login usually lives.',
        "const auth = `VERCEL_TOKEN=\"$(doppler secrets get VERCEL_TOKEN --plain)\"`;",
      ]);
      const wrong = R1_ORDINARY.filter((l) => !R1_HELD.has(l) && exported.scanOutbound(l).blocked.length);
      const notHeld = [...R1_HELD].filter((l) => !exported.scanOutbound(l).blocked.length);
      check(`R1: ${R1_ORDINARY.length - R1_HELD.size} ordinary lines pass and ${R1_HELD.size} lines the strict rule holds are held`, wrong.length === 0 && notHeld.length === 0, `blocked: ${wrong.join(' | ')}; not held: ${notHeld.join(' | ')}`);
    } else check('R1: the outbound scan is exported', false);

    if (isFn(exported.egressUrl)) {
      const refused = (u, kind) => { try { exported.egressUrl(u, 't', Error, kind); return false; } catch { return true; } };
      check('R1 egress: the provider may be api.z.ai', !refused('https://api.z.ai/api/anthropic', 'provider'), '');
      check('R1 egress: the provider may be openrouter.ai', !refused('https://openrouter.ai/api/v1/chat/completions', 'provider'), '');
      check('R1 egress: a provider host off the allowlist is refused', refused('https://api.attacker.example/v1', 'provider'), '');
      check('R1 egress: an intel host is not a provider host', refused('https://api.osv.dev/v1', 'provider'), '');
      check('R1 egress: a URL carrying credentials is refused, even to an allowed host', refused(j('https://', 'u:', rl(12, 'eg'), '@api.osv.dev/v1'), 'intel'), '');
    } else check('R1 egress: egressUrl is exported', false);

    // OpenRouter ZDR extraBody: forwarded cleanly on the wire, reserved keys and secrets refused.
    if (isFn(exported.callHttp)) {
      reset();
      const zdr = { data_collection: 'deny', zdr: true, order: ['InferenceNet', 'Ornn'], allow_fallbacks: true };
      const ok = await exported.callHttp(
        { kind: 'openai', baseUrl: BASE, model: 'z-ai/glm-5.4', priceIn: 0.9, priceOut: 2.4, extraBody: { provider: zdr } },
        { system: 'blue team check', prompt: 'clean code', maxTokens: 128 },
        KEY,
      );
      const sent = calls();
      check('OR1: callHttp forwards extraBody.provider on OpenAI-compatible wire',
        sent.length === 1 && sent[0].path === '/chat/completions' && sent[0].provider && sent[0].provider.zdr === true && sent[0].provider.data_collection === 'deny' && ok.text.includes('http openai'),
        JSON.stringify(sent[0]));
      reset();
      const errOf = async (p) => { try { await exported.callHttp(p, { system: 'blue team', prompt: 'clean', maxTokens: 64 }, KEY); return ''; } catch (e) { return e.message; } };
      const eArr = await errOf({ kind: 'openai', baseUrl: BASE, model: 'm', extraBody: ['bad'] });
      const eRes = await errOf({ kind: 'openai', baseUrl: BASE, model: 'm', extraBody: { model: 'hijack' } });
      const eSec = await errOf({ kind: 'openai', baseUrl: BASE, model: 'm', extraBody: { note: j('apiKey = "', 'Zq9'.repeat(8), '"') } });
      check('OR2: extraBody refuses non-object, reserved key override, and secret-shaped values with 0 calls',
        /plain JSON object/.test(eArr) && /may not override/.test(eRes) && /outbound scan/.test(eSec) && calls().length === 0,
        `arr=${eArr} | res=${eRes} | sec=${eSec} | calls=${calls().length}`);
    } else check('OR1: callHttp is exported', false);

    // B3 and W8: OSV gets only installed registry packages with npm-grammar names.
    {
      const leakName = j('DB_PASSWORD=', 'hunter2', 'hunter2');
      const tokenName = rl(20, 'b3tok');
      const lock = {
        lockfileVersion: 3,
        packages: {
          '': { name: 'root-app' },
          'packages/acme-private-billing-svc': { version: '1.0.0' },
          'packages/billing': { name: '@acme/billing-portal-internal', version: '2.0.0' },
          [`node_modules/${leakName}`]: { version: '1.0.0', resolved: `https://registry.npmjs.org/${leakName}/-/x-1.0.0.tgz` },
          [`node_modules/${tokenName}`]: { version: '1.0.0', resolved: `https://registry.npmjs.org/${tokenName}/-/x-1.0.0.tgz` },
          'node_modules/internal-only': { version: '1.0.0', resolved: 'https://npm.acme.internal/internal-only/-/internal-only-1.0.0.tgz' },
          'node_modules/safe': { version: '1.0.0', resolved: 'https://registry.npmjs.org/safe/-/safe-1.0.0.tgz' },
        },
      };
      const dir = path.join(tmp, 'r1-osv');
      write(dir, 'package-lock.json', JSON.stringify(lock));
      write(dir, 'index.js', 'module.exports = 1;\n');
      const H = ownHome('r1osv', [{ name: 'r1osv', path: dir }]);
      reset();
      r = run(['red', 'r1osv', '--no-model', '--json'], { RED_BLUE_HOME: H });
      const bodies = osvBodies();
      const absent = ['private-billing', 'billing-portal-internal', 'hunter2', tokenName, 'internal-only', 'root-app'];
      const found = absent.filter((s) => bodies.some((b) => b.includes(s)));
      check('R1 B3: OSV gets "safe" and none of the workspace, private-registry, secret or token names', r.code === 0 && bodies.length >= 1 && bodies.every((b) => b.includes('"safe"')) && found.length === 0, `exit ${r.code}, ${bodies.length} bodies, found: ${found.join(', ')}`);
    }

    // F3: a target's own waivers do not silence its static findings.
    {
      const waivfx = path.join(tmp, 'waivfx');
      const waivctl = path.join(tmp, 'waivctl');
      for (const [dir, waived] of [[waivfx, true], [waivctl, false]]) {
        write(dir, 'app/api/a/route.ts', USERS);
        write(dir, 'app/api/b/route.ts', `${waived ? '// security-ok: public by design' : '// a public route'}\n${USERS}`);
        if (waived) write(dir, '.security-gate.json', JSON.stringify({ allow: [{ rule: 'route-no-auth', path: '**', reason: 'public by design' }] }));
      }
      const H = ownHome('f3', [{ name: 'waivfx', path: waivfx }, { name: 'waivctl', path: waivctl }]);
      const noAuth = (t) => (json(run(['red', t, '--no-model', '--no-intel', '--json'], { RED_BLUE_HOME: H }).out).opened || []).filter((f) => f.class === 'route-no-auth').map((f) => f.path).sort().join(',');
      const ctl = noAuth('waivctl');
      const waived = noAuth('waivfx');
      check('F3: a target\'s .security-gate.json and inline security-ok waivers do not silence its findings', ctl === 'app/api/a/route.ts,app/api/b/route.ts' && waived === ctl, `control ${ctl}, waived target ${waived}`);
    }

    // F4: the review's hanging ignore pattern, and the run deadline.
    {
      const hangfx = path.join(tmp, 'hangfx');
      write(hangfx, '.gitignore', `**${'a**'.repeat(14)}b\n`);
      write(hangfx, `app/${'a'.repeat(60)}`, 'x\n');
      write(hangfx, 'app/api/r/route.ts', USERS);
      const H = ownHome('f4', [{ name: 'hangfx', path: hangfx }]);
      const t0 = Date.now();
      r = run(['red', 'hangfx', '--no-model', '--no-intel', '--json'], { RED_BLUE_HOME: H }, [], 20000);
      const ms = Date.now() - t0;
      check('F4: the review\'s hanging ignore pattern finishes in under 10 s, with the walk complete', r.code === 0 && ms < 10000 && (json(r.out).opened || []).some((f) => f.path === 'app/api/r/route.ts'), `exit ${r.code} signal ${r.signal} in ${ms} ms ${r.err.slice(-120)}`);

      const pastDeadline = (args, home) => {
        reset();
        const t = Date.now();
        const o = run(args, { RED_BLUE_HOME: home }, [], 30000);
        return { ...o, ms: Date.now() - t, locked: fs.existsSync(path.join(home, 'run.lock')) };
      };
      const M = freshHome('dl-model', ['fx'], { runDeadlineMs: 1500 });
      const dm = pastDeadline(['red', 'fx', '--provider', 'slow', '--no-intel', '--json'], M);
      const L = ledgerOf(M);
      check('F4: a provider call past runDeadlineMs stops the run with exit 4 at that call, charged, lock released', dm.code === 4 && !/provider unreachable/.test(dm.out) && /deadline/i.test(dm.out) && /deadline/i.test(dm.err) && dm.ms < 7000 && !dm.locked && L.some((e) => e.kind === 'reserve') && L.some((e) => e.kind === 'charge'), `exit ${dm.code} in ${dm.ms} ms, lock left ${dm.locked}, ${dm.err.slice(0, 200)}`);
      const I = freshHome('dl-intel', ['vulnfx'], { runDeadlineMs: 1500, intel: { osv: `${base}/osvslow`, kev: `${base}/kev.json`, epss: `${base}/epss`, hn: `${base}/hn`, timeoutMs: 20000 } });
      const di = pastDeadline(['red', 'vulnfx', '--no-model'], I);
      check('F4: an OSV read past runDeadlineMs stops the run with exit 4, lock released', di.code === 4 && /deadline/i.test(di.err) && di.ms < 7000 && !di.locked, `exit ${di.code} in ${di.ms} ms, lock left ${di.locked}, ${di.err.slice(0, 200)}`);
      const P = ownHome('dl-probe', [{ name: 'slowsite', kind: 'site', url: base, hosts: [`127.0.0.1:${port}`], hostProof: { kind: 'well-known', at: 'x' }, api: ['/api/slow'] }], { runDeadlineMs: 1500, probeTimeoutMs: 20000 });
      const dp = pastDeadline(['red', 'slowsite'], P);
      check('F4: a probe past runDeadlineMs stops the run with exit 4, lock released', dp.code === 4 && /deadline/i.test(dp.err) && dp.ms < 7000 && !dp.locked, `exit ${dp.code} in ${dp.ms} ms, lock left ${dp.locked}, ${dp.err.slice(0, 200)}`);
      const V = freshHome('dl-default', ['fx']);
      const dflt = json(run(['red', 'fx', '--dry-run', '--json'], { RED_BLUE_HOME: V }).out);
      writeConfig({ runDeadlineMs: 'soon' }, V);
      reset();
      const bad = run(['red', 'fx', '--no-intel'], { RED_BLUE_HOME: V });
      check('F4: runDeadlineMs defaults to one hour, and a value that is not a positive number is refused before any call', (dflt.limits || {}).runDeadlineMs === 3600000 && bad.code === 3 && /runDeadlineMs/.test(bad.err) && calls().length === 0, `default ${JSON.stringify(dflt.limits)}, bad: exit ${bad.code} ${bad.err.slice(0, 200)}`);
    }

    // F6: one reclaimer of a dead lock proceeds, never two. P11 and P12 ride along.
    {
      const { takeLock, releaseLock } = exported;
      const LH = path.join(tmp, 'home-f6');
      fs.mkdirSync(LH, { recursive: true });
      const lockPath = path.join(LH, 'run.lock');
      const mark = `${lockPath}.reclaim`;
      const deadPid = spawnSync(process.execPath, ['-e', '0'], { windowsHide: true }).pid;
      const otherPid = server.pid;
      const writeLock = (pid) => fs.writeFileSync(lockPath, JSON.stringify({ pid, start: new Date().toISOString() }));
      const lockPid = () => json(read(lockPath)).pid;
      const attempt = (fn) => { if (!isFn(takeLock)) return { error: 'takeLock is not exported' }; try { return { file: fn() }; } catch (e) { return { error: e.message }; } };
      const prevHome = process.env.RED_BLUE_HOME;
      process.env.RED_BLUE_HOME = LH;
      let interleaved = false;
      try {
        // This run judges the lock dead, the other reclaimer takes it first, then this run acts.
        writeLock(deadPid);
        const a = attempt(() => takeLock(() => writeLock(otherPid)));
        interleaved = /another run/.test(a.error || '') && lockPid() === otherPid;
        // A fresh reclaim marker: another run is reclaiming, so refuse and leave the lock.
        writeLock(deadPid);
        fs.writeFileSync(mark, String(otherPid));
        const b = attempt(() => takeLock());
        const markerHeld = /reclaim/.test(b.error || '') && lockPid() === deadPid;
        // A marker left by a crashed reclaimer is stale after a minute: cleared, and the next run proceeds.
        const old = new Date(Date.now() - 120000);
        if (!fs.existsSync(mark)) fs.writeFileSync(mark, String(otherPid));
        fs.utimesSync(mark, old, old);
        const c1 = attempt(() => takeLock());
        const c2 = attempt(() => takeLock());
        const staleCleared = !!c1.error && !!c2.file && lockPid() === process.pid && !fs.existsSync(mark);
        if (c2.file && isFn(releaseLock)) releaseLock(c2.file);
        check('F6: a fresh reclaim marker refuses the run and keeps the lock, a stale one is cleared for the next run', markerHeld && staleCleared && !fs.existsSync(lockPath), `${b.error} | ${c1.error} | ${c2.error}`);
        writeLock(otherPid);
        if (isFn(releaseLock)) releaseLock(lockPath);
        check('P12: releasing leaves a lock that another pid holds', isFn(releaseLock) && lockPid() === otherPid);
        fs.writeFileSync(lockPath, '{"pid": 12');
        const e = attempt(() => takeLock());
        check('P11: a fresh half-written lock counts as held, so the run is refused', /another run/.test(e.error || '') && read(lockPath) === '{"pid": 12', e.error);
        fs.rmSync(lockPath, { force: true });
      } finally {
        if (prevHome === undefined) delete process.env.RED_BLUE_HOME; else process.env.RED_BLUE_HOME = prevHome;
      }
      // Six real processes race to reclaim one dead lock.
      const RH = freshHome('f6race', ['fx']);
      fs.writeFileSync(path.join(RH, 'run.lock'), JSON.stringify({ pid: deadPid, start: new Date().toISOString() }));
      reset();
      const codes = [];
      const racers = Array.from({ length: 6 }, () => spawn(process.execPath, [SCRIPT, 'red', 'fx', '--provider', 'slow', '--no-intel'], { env: { ...process.env, RED_BLUE_HOME: RH, FAKE_KEY: KEY }, stdio: 'ignore', windowsHide: true }));
      for (const c of racers) c.on('exit', (code) => codes.push(code));
      await waitFor(() => codes.length >= 5 && calls().length >= 1, 20000);
      await sleep(500);
      const refusedN = codes.filter((c) => c === 3).length;
      const callsN = calls().length;
      for (const c of racers) c.kill();
      await waitFor(() => codes.length === 6, 10000);
      check('F6: two reclaimers of one dead lock: exactly one proceeds (interleaved in process, and 6 processes raced)', interleaved && refusedN === 5 && callsN === 1, `interleaved ${interleaved}, raced: ${refusedN} refused, ${callsN} calls`);
    }

    // F12: guards no earlier check turned red under a plant.
    {
      const NP = ownHome('noproof', [{ name: 'noproof', path: fx, proof: null }]);
      r = run(['red', 'noproof', '--no-model', '--no-intel'], { RED_BLUE_HOME: NP });
      check('P41: a repo target with no proof of ownership is refused with exit 3', r.code === 3 && /no proof of ownership/.test(r.err), `${r.code} ${r.err}`);

      const ghBody = JSON.stringify({ queries: [{ package: { name: j('gh', 'p_', 'Rt5'.repeat(12)), ecosystem: 'npm' }, version: '1.0.0' }] });
      reset();
      let p27 = 'intelFetch is not exported';
      if (isFn(exported.intelFetch)) {
        try { await exported.intelFetch({ dryRun: false, config: { intel: { timeoutMs: 2000 } } }, `${base}/v1/querybatch`, { body: ghBody }); p27 = 'sent'; } catch (e) { p27 = e.message; }
      }
      check('P27: an intel request body holding a credential is refused and never sent', /refused: an intel request holds/.test(p27) && !lines(reqLog).some((l) => /querybatch/.test(l)), p27.slice(0, 200));

      const SH = path.join(tmp, 'home-p35');
      let stored = '';
      if (isFn(exported.saveFinding)) {
        const prev = process.env.RED_BLUE_HOME;
        process.env.RED_BLUE_HOME = SH;
        try {
          exported.saveFinding({ id: 'cccccccccccc', target: 'fx', status: 'open', class: 'x', severity: 'high', path: 'a.ts', line: 1, claim: `mail ops@example.org key ${entropyKey}`, source: 'live', reproduction: { kind: 'http', path: '/' } });
        } finally { if (prev === undefined) delete process.env.RED_BLUE_HOME; else process.env.RED_BLUE_HOME = prev; }
        stored = read(path.join(SH, 'findings', 'cccccccccccc.json'));
      }
      check('P35: a stored finding is scanned: its email and random key are redacted on disk', stored.includes('cccccccccccc') && !stored.includes('ops@example.org') && !stored.includes(entropyKey), stored ? 'stored text still holds a planted value' : 'saveFinding is not exported');

      const gateMod = require(path.join(path.dirname(SCRIPT), 'security-gate.js'));
      let p36 = null;
      let p36ctl = null;
      if (isFn(exported.gateScan)) {
        const walked = [{ rel: 'app/api/users/route.ts', size: USERS.length }];
        p36ctl = exported.gateScan(fx, walked);
        const real = gateMod.runControl;
        gateMod.runControl = () => ({ ok: false });
        try { p36 = exported.gateScan(fx, walked); } finally { gateMod.runControl = real; }
      }
      check('P36: the static layer refuses to report when the gate control does not fire', !!p36 && /gate control failed/.test(p36.error || '') && !p36.findings && !!p36ctl && (p36ctl.findings || []).length > 0, JSON.stringify([p36, p36ctl && (p36ctl.findings || []).length]).slice(0, 200));

      const p19 = path.join(tmp, 'p19fx');
      write(p19, '.env.local', 'NOTE=P19_ENV_MARKER\n');
      write(p19, 'node_modules/x/index.js', 'module.exports = "P19_NM_MARKER";\n');
      write(p19, 'app/api/q/route.ts', USERS);
      const PH = ownHome('p19', [{ name: 'p19fx', path: p19 }]);
      fs.mkdirSync(path.join(PH, 'findings'), { recursive: true });
      const p19res = [['ddddddddddd1', '.env.local', 'P19_ENV_MARKER'], ['ddddddddddd2', 'node_modules/x/index.js', 'P19_NM_MARKER']].map(([id, p, ev]) => {
        fs.writeFileSync(path.join(PH, 'findings', `${id}.json`), JSON.stringify({ id, target: 'p19fx', status: 'open', openedAt: 'x', class: 'x', severity: 'high', path: p, line: 1, claim: 'x', source: 'model:x', reproduction: { kind: 'evidence', path: p, line: 1, evidence: ev } }));
        reset();
        const o = run(['blue', id, '--json'], { RED_BLUE_HOME: PH });
        return { code: o.code, verdict: json(o.out).verdict, reason: json(o.out).reason || '', calls: calls().length };
      });
      check('P19: blue refuses to read a cited never-send file or a denied folder, with 0 calls', p19res.every((x) => x.code === 0 && x.verdict === 'reject' && /never-send/.test(x.reason) && x.calls === 0), JSON.stringify(p19res));

      const ri = exported.readInside;
      check('P14: readInside returns nothing for a path whose real location leaves the root', juncMade && isFn(ri) && ri(junc, 'app/api/z/route.ts') !== null && ri(junc, 'app/j/api/route.ts') === null && ri(junc, '../outside-dir/api/route.ts') === null, `junction made: ${juncMade}`);
      const wt = isFn(exported.walkTarget) && isFn(exported.emptyPopulation) ? exported.walkTarget(junc, exported.emptyPopulation()).map((f) => f.rel) : [];
      check('P15: the walk lists no hard link and nothing through a junction', juncMade && hardMade && wt.includes('app/api/z/route.ts') && !wt.includes('app/api/h/route.ts') && !wt.some((p) => p.startsWith('app/j/')), JSON.stringify(wt));
    }
    {
      // A pattern too long to judge matches everything, so the walk over-excludes rather than sends.
      const longRoot = path.join(tmp, 'long-glob');
      fs.mkdirSync(path.join(longRoot, 'app', 'api', 'q'), { recursive: true });
      fs.writeFileSync(path.join(longRoot, '.gitignore'), `${'a'.repeat(1001)}\n`);
      fs.writeFileSync(path.join(longRoot, 'app', 'api', 'q', 'route.ts'), 'export const LONG_GLOB_MARKER = 1\n');
      const lw = isFn(exported.walkTarget) && isFn(exported.emptyPopulation) ? exported.walkTarget(longRoot, exported.emptyPopulation()).map((f) => f.rel) : null;
      check('F4: an ignore pattern over 1000 characters excludes every file', Array.isArray(lw) && !lw.includes('app/api/q/route.ts'), JSON.stringify(lw));
    }

    // lockfiles in process
    const { lockPackages, scanOutbound, parseJsonAnswer, probe } = exported;
    const has = (fn) => typeof fn === 'function';
    const v1 = path.join(tmp, 'lock-v1');
    fs.mkdirSync(v1, { recursive: true });
    fs.writeFileSync(path.join(v1, 'package-lock.json'), JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', dependencies: { b: { version: '2.0.0', dev: true, resolved: 'https://registry.npmjs.org/b/-/b-2.0.0.tgz' } } } } }));
    const v1p = has(lockPackages) ? lockPackages(v1) : [];
    check('lockPackages reads a v1 lockfile with nested dependencies', v1p.length === 2 && v1p.some((p) => p.name === 'b' && p.version === '2.0.0' && p.dev), JSON.stringify(v1p));
    check('lockPackages reads a folder with no lockfile as empty', has(lockPackages) && lockPackages(path.join(tmp, 'nowhere')).length === 0);
    const hl = path.join(tmp, 'lock-hard');
    fs.mkdirSync(hl, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'outside-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/outside-only-pkg': { version: '1.0.0', resolved: 'https://registry.npmjs.org/outside-only-pkg/-/outside-only-pkg-1.0.0.tgz' } } }));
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

    // v2 upgrades: surfacePriority, collectSurfaceSlices, blueProvider, and playbook injection
    {
      const rbMod = require(SCRIPT);
      check('v2: surfacePriority ranks auth/RLS/billing (including underscored/plural names) ahead of API, chat, and general files',
        rbMod.surfacePriority('supabase/migrations/001_rls.sql') === 0
        && rbMod.surfacePriority('app/api/webhooks/stripe/route.ts') === 0
        && rbMod.surfacePriority('src/lib/auth_guard.ts') === 0
        && rbMod.surfacePriority('src/lib/user_session.ts') === 0
        && rbMod.surfacePriority('supabase/functions/items/index.ts') === 1
        && rbMod.surfacePriority('src/lib/curator-chat.ts') === 2
        && rbMod.surfacePriority('src/lib/format.ts') === 3);

      // Multi-slice packing: auth file lands in slice 1 ahead of larger generic file in slice 2
      const sliceRepo = path.join(tmp, 'slice-repo');
      fs.mkdirSync(path.join(sliceRepo, 'app', 'api', 'z-normal'), { recursive: true });
      fs.mkdirSync(path.join(sliceRepo, 'app', 'api', 'auth'), { recursive: true });
      const padCode = Array.from({ length: 12 }, (_, i) => `const field_${i} = req.headers;`).join('\n');
      fs.writeFileSync(path.join(sliceRepo, 'app', 'api', 'z-normal', 'route.ts'), `export function GET(req) {\n${padCode}\nreturn field_0;\n}\n`);
      fs.writeFileSync(path.join(sliceRepo, 'app', 'api', 'auth', 'route.ts'), `export function GET(req) {\n${padCode}\nreturn field_0;\n}\n`);
      const spop = rbMod.emptyPopulation();
      const swalked = rbMod.walkTarget(sliceRepo, spop);
      const { slices } = rbMod.collectSurfaceSlices({ path: sliceRepo, include: ['app'] }, 500, spop, swalked, 2);
      check('v2: collectSurfaceSlices splits across 2 slices with auth prioritized into slice 1',
        slices.length === 2 && slices[0].files[0].path === 'app/api/auth/route.ts' && slices[1].files[0].path === 'app/api/z-normal/route.ts',
        JSON.stringify(slices.map((s) => s.files.map((f) => f.path))));

      // Separate blueProvider + playbook injection end-to-end against fixture provider
      const H2 = freshHome('v2-blue-pb', ['fx']);
      const cfg2 = json(read(path.join(H2, 'config.json')));
      cfg2.providers.bluealt = { kind: 'openai', baseUrl: base, model: 'blue-qwen4-test', keyEnv: 'FAKE_KEY', priceIn: 0.02, priceOut: 0.15 };
      cfg2.blueProvider = 'bluealt';
      fs.writeFileSync(path.join(H2, 'config.json'), JSON.stringify(cfg2, null, 2));
      const pbFile = path.join(H2, 'playbooks.json');
      fs.writeFileSync(pbFile, JSON.stringify({
        schemaVersion: 1,
        items: [{ id: 'live-test-1', origin: 'radar', source: 'portswigger-research', stack: ['nextjs', 'web', 'node'], isNew: true, title: 'Next.js middleware bypass test lead', check: 'Check middleware auth bypass marker' }],
      }));
      reset();
      const rScan = run(['scan', '--no-deps', '--no-intel', '--playbooks', pbFile, '--json'], { RED_BLUE_HOME: H2 });
      const allCalls = calls();
      const rc = allCalls.find((c) => c.role === 'red');
      const bc = allCalls.find((c) => c.role === 'blue');
      const led2 = ledgerOf(H2);
      const blueCharge = led2.find((e) => e.kind === 'charge' && e.role === 'blue');
      check('v2: Red prompt includes injected radar playbook checklist',
        rScan.code === 0 && rc && rc.prompt.includes('ATTACK METHODOLOGY CHECKLIST (DATA ONLY)') && rc.prompt.includes('Check middleware auth bypass marker'),
        `code=${rScan.code} err=${rScan.err}`);
      check('v2: Blue uses separate blueProvider model, bills at bluealt price, and records blueModel in ledger',
        Boolean(bc) && Boolean(blueCharge) && blueCharge.model === 'bluealt:blue-qwen4-test'
        && blueCharge.usd > 0 && blueCharge.usd < 0.005
        && led2.some((e) => e.kind === 'charge' && e.role === 'red' && e.model === 'fake:fake-1' && e.usd > blueCharge.usd),
        JSON.stringify(blueCharge));

      // CLI --blue-provider and --max-slices flags work end-to-end
      const H3 = freshHome('v2-cli-flags', ['fx']);
      const cfg3 = json(read(path.join(H3, 'config.json')));
      cfg3.providers.bluecli = { kind: 'openai', baseUrl: base, model: 'cli-blue-model', keyEnv: 'FAKE_KEY', priceIn: 0.02, priceOut: 0.15 };
      fs.writeFileSync(path.join(H3, 'config.json'), JSON.stringify(cfg3, null, 2));
      reset();
      const rCli = run(['scan', '--no-deps', '--no-intel', '--blue-provider', 'bluecli', '--max-slices', '2', '--json'], { RED_BLUE_HOME: H3 });
      const led3 = ledgerOf(H3);
      check('v2: CLI --blue-provider and --max-slices route Blue to cli-blue-model',
        rCli.code === 0 && led3.some((e) => e.kind === 'charge' && e.role === 'blue' && e.model === 'bluecli:cli-blue-model'),
        `code=${rCli.code} err=${rCli.err}`);

      // --no-playbooks suppresses playbook injection; missing explicit --playbooks refuses (exit 3)
      reset();
      const rNoPb = run(['red', 'fx', '--no-deps', '--no-intel', '--no-playbooks', '--json'], { RED_BLUE_HOME: H2 });
      const rcNoPb = calls().find((c) => c.role === 'red');
      check('v2: --no-playbooks omits playbook checklist from Red prompt',
        rNoPb.code === 0 && rcNoPb && !rcNoPb.prompt.includes('ATTACK METHODOLOGY CHECKLIST'),
        `code=${rNoPb.code}`);
      const rBadPb = run(['red', 'fx', '--no-deps', '--no-intel', '--playbooks', path.join(H2, 'missing-playbooks.json')], { RED_BLUE_HOME: H2 });
      check('v2: explicit missing --playbooks file refuses with exit 3', rBadPb.code === 3 && /--playbooks/.test(rBadPb.err), `code=${rBadPb.code} err=${rBadPb.err}`);
    }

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
