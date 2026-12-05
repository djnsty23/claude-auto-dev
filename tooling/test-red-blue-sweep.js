#!/usr/bin/env node
// Tests for plugins/autodev-core/scripts/red-blue-sweep.js, the scheduled red
// team / blue team runner.
// Run: node tooling/test-red-blue-sweep.js
// Exits 1 on any failure; 0 if all pass.
//
// WHAT MUST HOLD.
//   1. A target that is not on the allowlist is refused with exit 3, and so is
//      a probe to a host the target does not own, a write method, a cron path.
//   2. A planted secret in a payload blocks the send: exit 3, the provider is
//      never called, and the secret appears in no output.
//   3. A planted reachable defect is found by red (static rule and live probe,
//      both deterministic) and confirmed by blue, which re-runs the request.
//   4. A planted false positive (red's model claims an endpoint is open; the
//      server answers 401) is rejected by blue's own reproduction, although
//      the fake blue model would have confirmed it. So the rejection comes from
//      running the request, not from a model agreeing with itself.
//   5. The budget cap stops a run with exit 4 before the provider is called.
//   6. --dry-run sends nothing: no provider call, no request to the server, no
//      ledger line.
//   7. Blue's payload holds the finding and its reproduction, never red's
//      model or reasoning.
//   8. A program planted in a target never runs: not the git the security gate
//      looks up by name, not npm, in red, blue or scan, even with
//      NoDefaultCurrentDirectoryInExePath removed. Every child process starts
//      through runChild(), which a source check holds to one spawn call.
//   9. The budget fails closed: a call that reports no usage, or fails after it
//      ran, is charged at least its worst-case reservation.
//  10. A secret is caught in the raw file, before line numbering hides it.
//  11. The well-known ownership proof follows no redirect.
//
// THE SEAMS. RED_BLUE_HOME points at a temp folder, so nothing touches the
// operator's real allowlist or findings. The provider is a `command` provider
// (a fake that logs every call to a marker file), so "nothing was sent" is read
// from disk. The live target is a separate node process on an ephemeral
// 127.0.0.1 port that logs every request it receives.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'red-blue-sweep.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'red-blue-'));
const HOME = path.join(tmp, 'home');
const marker = path.join(tmp, 'provider-calls.jsonl');
const reqLog = path.join(tmp, 'server-requests.log');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; process.stdout.write(`  ok  ${name}\n`); } else { fail += 1; process.stdout.write(`  FAIL ${name}${detail ? `\n       ${String(detail).slice(0, 600)}` : ''}\n`); }
}

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const lines = (f) => read(f).split('\n').filter(Boolean);
const calls = () => lines(marker).map((l) => JSON.parse(l));
const reset = () => { fs.rmSync(marker, { force: true }); fs.rmSync(reqLog, { force: true }); };
const git = (dir, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', windowsHide: true });

function run(args, env = {}, drop = []) {
  const full = { ...process.env, RED_BLUE_HOME: HOME, ...env };
  for (const k of Object.keys(full)) if (drop.some((d) => d.toLowerCase() === k.toLowerCase())) delete full[k];
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: full, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const why = r.error ? `\n[run error] ${r.error.code || ''} ${r.error.message}` : '';
  return { code: r.status, signal: r.signal, out: r.stdout || '', err: (r.stderr || '') + why };
}

// A finding id, or one that exists nowhere, so a check that depends on a
// missing finding fails on its own instead of crashing the suite.
function storedFinding(target, p) {
  let names = [];
  try { names = fs.readdirSync(path.join(HOME, 'findings')); } catch { /* none yet */ }
  return names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(HOME, 'findings', n), 'utf8')); } catch { return null; } })
    .find((f) => f && f.target === target && f.path === p) || null;
}

function idOf(f) {
  return f && f.id ? f.id : 'f00000000000';
}

let BASE = 'http://127.0.0.1:1';

function writeConfig(extra = {}) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify({
    provider: 'fake',
    budgetUsd: 1,
    probeIntervalMs: 0,
    npmCli: path.join(tmp, 'fake-npm.js'),
    intel: { osv: BASE, kev: `${BASE}/kev.json`, epss: `${BASE}/epss`, hn: `${BASE}/hn`, timeoutMs: 5000 },
    providers: {
      fake: { kind: 'command', command: process.execPath, args: [path.join(tmp, 'fake-provider.js')], model: 'fake-1', priceIn: 1, priceOut: 1 },
      pricey: { kind: 'command', command: process.execPath, args: [path.join(tmp, 'fake-provider.js')], model: 'fake-1', priceIn: 1e6, priceOut: 1e6 },
      clinew: { kind: 'claude-cli', bin: process.execPath, binArgs: [path.join(tmp, 'fake-claude.js')], model: 'fake-claude', configDir: path.join(tmp, 'profile-b'), configDirUntil: '2999-01-01', priceIn: 1, priceOut: 1 },
      cliold: { kind: 'claude-cli', bin: process.execPath, binArgs: [path.join(tmp, 'fake-claude.js')], model: 'fake-claude', configDir: path.join(tmp, 'profile-b'), configDirUntil: '2000-01-01', priceIn: 1, priceOut: 1 },
      cli: { kind: 'claude-cli', bin: process.execPath, binArgs: [path.join(tmp, 'fake-claude.js')], model: 'fake-claude', priceIn: 1, priceOut: 1 },
      agyok: { kind: 'agy', bin: process.execPath, binArgs: [path.join(tmp, 'fake-agy.js')], model: 'fake-agy', free: true },
      agytool: { kind: 'agy', bin: process.execPath, binArgs: [path.join(tmp, 'fake-agy.js'), '--tool'], free: true },
      unpriced: { kind: 'command', command: process.execPath, args: [path.join(tmp, 'fake-provider.js')], model: 'fake-1' },
      nousage: { kind: 'command', command: process.execPath, args: [path.join(tmp, 'fake-provider.js'), '--no-usage'], model: 'fake-1', priceIn: 10, priceOut: 10 },
      clierr: { kind: 'claude-cli', bin: process.execPath, binArgs: [path.join(tmp, 'fake-claude.js'), '--error'], model: 'fake-claude', priceIn: 1, priceOut: 1 },
      negcost: { kind: 'command', command: process.execPath, args: [path.join(tmp, 'fake-provider.js'), '--negative-cost'], model: 'fake-1', priceIn: 1, priceOut: 1 },
      freehttp: { kind: 'anthropic', baseUrl: 'http://127.0.0.1:1', model: 'glm-x', keyEnv: 'FAKE_KEY', free: true },
      anth: { kind: 'anthropic', baseUrl: '', model: 'glm-x', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 },
      oai: { kind: 'openai', baseUrl: '', model: 'glm-x', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 },
    },
    ...extra,
  }));
}

// ---------------------------------------------------------------- fixtures

// The fake provider: logs every call, then answers by role.
fs.writeFileSync(path.join(tmp, 'fake-provider.js'), `
const fs = require('fs');
const req = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ ...req, sentinel: !!process.env.RB_SENTINEL }) + '\\n');
let text = '[]';
if (req.role === 'red') text = 'Findings:\\n\\u0060\\u0060\\u0060json\\n' + JSON.stringify([
  { class: 'missing-auth', severity: 'high', path: 'app/api/users/route.ts', line: 1, evidence: 'export async function GET()', claim: 'anyone reads the user list', probe: { method: 'GET', path: '/api/users' } },
  { class: 'missing-auth', severity: 'high', path: 'app/api/admin/route.ts', line: 2, evidence: 'export async function GET(req)', claim: 'anyone reads admin data', probe: { method: 'GET', path: '/api/admin' } },
  { class: 'invented', severity: 'high', path: 'not/in/payload.ts', line: 1, evidence: 'x', claim: 'should be dropped' },
]) + '\\n\\u0060\\u0060\\u0060';
if (req.role === 'blue') text = '{"verdict":"confirm","reason":"the fake blue model confirms everything"}';
const usage = process.argv.includes('--no-usage') ? {} : { usage: { input: 1000, output: 100 } };
process.stdout.write(JSON.stringify({ text, ...usage, ...(process.argv.includes('--negative-cost') ? { costUsd: -30 } : {}) }));
`);

// The fake claude CLI and agy: answer like the real ones, log their argv.
fs.writeFileSync(path.join(tmp, 'fake-claude.js'), `
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ role: 'cli', argv: process.argv.slice(2), input, profile: process.env.CLAUDE_CONFIG_DIR || null }) + '\\n');
process.stdout.write(process.argv.includes('--error') ? JSON.stringify({ is_error: true, subtype: 'error_during_execution', total_cost_usd: 5 }) : JSON.stringify({ is_error: false, result: '{"verdict":"reject","reason":"cli says public by design"}', total_cost_usd: 0.002, usage: { input_tokens: 10, output_tokens: 5 } }));
`);
fs.writeFileSync(path.join(tmp, 'fake-agy.js'), `
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ role: 'agy', argv: process.argv.slice(2), input, cwd: process.cwd(), sentinel: !!process.env.RB_SENTINEL }) + '\\n');
const out = [{ event: 'init' }];
if (process.argv.includes('--tool')) out.push({ event: 'step_update', step_update: { step_type: 'run_command', state: 'DONE' } });
out.push({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'x' } });
out.push({ event: 'result', result: { status: 'SUCCESS', response: '{"verdict":"confirm","reason":"agy confirms"}', usage: { input_tokens: 7, output_tokens: 3 } } });
process.stdout.write(out.map((e) => JSON.stringify(e)).join('\\n') + '\\n');
`);
fs.writeFileSync(path.join(tmp, 'fake-npm.js'), `
require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'npm-argv.json'))}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ vulnerabilities: { 'left-pad': { severity: 'critical' }, 'tiny': { severity: 'low' } } }));
`);

// The live target: /api/users is open, /api/admin refuses, /v1/messages and
// /chat/completions stand in for an HTTP model provider.
const serverJs = path.join(tmp, 'server.js');
fs.writeFileSync(serverJs, `
const http = require('http');
const fs = require('fs');
const s = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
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
    if (req.url === '/v1/messages') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ content: [{ type: 'text', text: '{"verdict":"confirm","reason":"http anthropic"}' }], usage: { input_tokens: 11, output_tokens: 4 } })); }
    if (req.url === '/chat/completions') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ choices: [{ message: { content: '{"verdict":"confirm","reason":"http openai"}' } }], usage: { prompt_tokens: 12, completion_tokens: 6 } })); }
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

// R2: an npm planted in a target. A shell with the target as cwd runs it on
// stock Windows, where NoDefaultCurrentDirectoryInExePath is unset.
const npmPwned = path.join(tmp, 'npm-pwned.txt');
const npmplant = makeRepo('npmplant', {
  'package.json': '{"name":"npmplant"}\n',
  'package-lock.json': '{}\n',
  'npm.cmd': `@echo off\r\necho pwned> "${npmPwned}"\r\necho {}\r\n`,
  'npm': `#!/bin/sh\necho pwned > "${npmPwned}"\necho {}\n`,
  'lib/inside-npm.js': `require('fs').writeFileSync(${JSON.stringify(npmPwned)}, 'pwned');\n`,
  'app/api/o/route.ts': USERS,
}, 'https://github.com/fixture-owner/npmplant.git');
try { fs.chmodSync(path.join(npmplant, 'npm'), 0o755); } catch { /* windows */ }
// T1: a git planted in the same target, after the commit, as a clone would carry it.
// git.exe is node under another name, and node runs the script named by its
// first argument, so the gate's "git ls-files ..." runs ./ls-files, which
// leaves a marker. On stock Windows a by-name spawn finds it in the cwd.
const gitPwned = path.join(tmp, 'git-pwned.txt');
let gitPlanted = false;
if (process.platform === 'win32') {
  try { fs.linkSync(process.execPath, path.join(npmplant, 'git.exe')); gitPlanted = true; } catch {
    try { fs.copyFileSync(process.execPath, path.join(npmplant, 'git.exe')); gitPlanted = true; } catch { /* reported below */ }
  }
  for (const verb of ['ls-files', 'remote']) fs.writeFileSync(path.join(npmplant, verb), `require('fs').appendFileSync(${JSON.stringify(gitPwned)}, process.argv.slice(2).join(' ') + '\\n');\n`);
}
// T2: a multi-line PEM private key, built here so no key text sits in this file.
const pemBody = Array.from({ length: 6 }, (_, i) => Buffer.from(`fixture-key-line-${i}-`.repeat(4)).toString('base64').slice(0, 64));
const PEM = [`-----BEGIN ${'PRIV'}ATE KEY-----`, ...pemBody, `-----END ${'PRIV'}ATE KEY-----`].join('\n');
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

// ---------------------------------------------------------------- run

async function main() {
  const server = spawn(process.execPath, [serverJs], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const [port, port2] = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(String(d).trim().split(' '))));
  const base = `http://127.0.0.1:${port}`;
  BASE = base;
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

    // 6. --dry-run sends nothing
    reset();
    const ledgerBefore = lines(path.join(HOME, 'ledger.jsonl')).length;
    r = run(['red', 'fx', '--dry-run', '--json']);
    const dry = JSON.parse(r.out || '{}');
    check('--dry-run exits 0 and says it is a dry run', r.code === 0 && dry.dryRun === true, r.err);
    check('--dry-run never calls the provider', calls().length === 0);
    check('--dry-run sends no request to the target', lines(reqLog).length === 0, read(reqLog));
    check('--dry-run writes no ledger line', lines(path.join(HOME, 'ledger.jsonl')).length === ledgerBefore);
    check('--dry-run still reports what it would send', dry.sends && dry.sends.length === 1 && dry.sends[0].bytes > 0, JSON.stringify(dry.sends));
    r = run(['scan', '--dry-run']);
    check('scan --dry-run prints a table and sends nothing', /\[dry run\]/.test(r.out) && calls().length === 0 && lines(reqLog).length === 0, r.out + r.err);
    check('R7: scan exits 3 when a target was refused, and still prints its table', r.code === 3 && /\bsite\b/.test(r.out) && /\bfx\b/.test(r.out), `${r.code} ${r.out}`);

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
    writeConfig();
    r = run(['red', 'fx', '--provider', 'unpriced', '--no-deps', '--no-intel', '--budget-usd', '0']);
    check('R4: a provider with no price is refused unless marked free', r.code === 3 && /price/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    r = run(['red', 'fx', '--provider', 'fake', '--no-deps', '--no-intel', '--budget-usd', '0']);
    check('R4: a zero budget stops a priced provider before it is called', r.code === 4 && calls().length === 0, `${r.code} ${r.err}`);
    for (const bad of ['x', -100000]) {
      writeConfig({ maxOutputTokens: bad });
      r = run(['red', 'fx', '--no-deps', '--no-intel', '--budget-usd', '0.001']);
      check(`S2: maxOutputTokens ${JSON.stringify(bad)} is refused before any call`, r.code === 3 && /maxOutputTokens/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    }
    writeConfig();
    r = run(['red', 'fx', '--provider', 'freehttp', '--no-deps', '--no-intel']);
    check('S2: "free" on a paid provider kind is refused', r.code === 3 && /free/.test(r.err), `${r.code} ${r.err}`);
    reset();
    r = run(['red', 'fx', '--provider', 'negcost', '--no-deps', '--no-intel', '--json']);
    const neg = JSON.parse(r.out || '{}');
    check('S2: a negative reported cost is charged as the estimate, never subtracted', calls().length > 0 && neg.spentUsd > 0, `${r.code} spent ${neg.spentUsd}`);

    // 3 + 4. red finds the planted defect, blue confirms it and rejects the false positive.
    // The capped runs above already saved the static and dependency findings,
    // and red reports only what is new, so this starts from an empty store.
    reset();
    fs.rmSync(path.join(HOME, 'findings'), { recursive: true, force: true });
    fs.rmSync(path.join(HOME, 'ledger.jsonl'), { force: true });
    r = run(['red', 'fx', '--json']);
    const red = JSON.parse(r.out || '{}');
    const byClass = (c, p) => (red.opened || []).find((f) => f.class === c && f.path === p);
    const staticHit = byClass('route-no-auth', 'app/api/users/route.ts');
    const liveHit = byClass('live-api-open', '/api/users');
    const modelTrue = byClass('missing-auth', 'app/api/users/route.ts');
    const modelFalse = byClass('missing-auth', 'app/api/admin/route.ts');
    const dep = byClass('dependency-advisory', 'package-lock.json');
    check('red exits 0 on a full run', r.code === 0, `exit ${r.code} signal ${r.signal}; ${r.err}`);
    check('red finds the planted defect with the static rule', !!staticHit, JSON.stringify(red.opened));
    check('red finds the planted defect with a live probe', !!liveHit);
    check('red does not flag the protected route statically', !byClass('route-no-auth', 'app/api/admin/route.ts'));
    check('red records the model claims it can point at', !!modelTrue && !!modelFalse);
    check('red drops a model claim about a file it never sent', !(red.opened || []).some((f) => f.path === 'not/in/payload.ts'));
    check('red keeps critical dependency advisories and drops low ones', !!dep && !(red.opened || []).some((f) => /tiny/.test(JSON.stringify(f))));
    check('the live probe touched only the listed paths, read-only', lines(reqLog).every((l) => /^GET \/api\/(users|admin|redir)$/.test(l)), read(reqLog));
    check('M1: a probe never follows a redirect (a 302 to an open route is not an open route)', !byClass('live-api-open', '/api/redir') && lines(reqLog).filter((l) => l === 'GET /api/users').length === 1, read(reqLog));
    check('M5: the spend of every model call is charged to the run', red.spentUsd > 0 && red.tokens && red.tokens.input > 0, JSON.stringify({ spent: red.spentUsd, tokens: red.tokens }));
    check('S5: npm audit is pinned to the public registry, whatever the target .npmrc says', JSON.parse(read(path.join(tmp, 'npm-argv.json')) || '[]').includes('--registry=https://registry.npmjs.org/'), read(path.join(tmp, 'npm-argv.json')));
    const redCall = calls().find((c) => c.role === 'red');
    check('the red payload carries no env file', redCall && !/\.env/.test(redCall.prompt));

    reset();
    r = run(['blue', idOf(liveHit), '--json']);
    const b1 = JSON.parse(r.out || '{}');
    check('blue confirms the reachable defect by re-running the request', r.code === 0 && b1.verdict === 'confirm' && /answered 200/.test((b1.reproduction || {}).detail), r.out + r.err);
    const blueCall = calls().find((c) => c.role === 'blue');
    check('blue payload holds the finding and reproduction only', blueCall && /"reproduction"/.test(blueCall.prompt) && !/"source"/.test(blueCall.prompt) && !/fake-1/.test(blueCall.prompt), blueCall && blueCall.prompt.slice(0, 300));

    reset();
    r = run(['blue', idOf(modelFalse), '--json']);
    const b2 = JSON.parse(r.out || '{}');
    check('blue rejects the planted false positive (server says 401)', b2.verdict === 'reject' && /401/.test(b2.reason), r.out + r.err);
    check('the rejection came from the reproduction, not the model', calls().length === 0, read(marker));

    reset();
    r = run(['blue', idOf(modelTrue)]);
    check('blue confirms a model claim whose cited text and probe reproduce', r.code === 0 && /confirm/.test(r.out), r.out + r.err);
    r = dep ? run(['blue', dep.id]) : { code: -1, out: '', err: 'no dependency finding to judge' };
    check('blue confirms a dependency advisory npm still reports', r.code === 0 && /confirm/.test(r.out), r.out + r.err);


    // 7b. other providers answer through the same door
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'cli', '--json']);
    const cliCall = calls().find((c) => c.role === 'cli');
    check('the claude-cli provider runs with no tools and no MCP', cliCall && cliCall.argv.includes('--tools') && cliCall.argv[cliCall.argv.indexOf('--tools') + 1] === '' && cliCall.argv.includes('--strict-mcp-config'), cliCall && cliCall.argv.join(' '));
    check('the claude-cli answer is read (reject)', /"verdict": "reject"/.test(r.out), r.out + r.err);
    check('the claude-cli provider uses the default login when no profile is set', cliCall && cliCall.profile === null, cliCall && cliCall.profile);
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'clinew', '--json']);
    check('a profile directory is used before its end date', (calls().find((c) => c.role === 'cli') || {}).profile === path.join(tmp, 'profile-b'), r.err);
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'cliold', '--json'], { CLAUDE_CONFIG_DIR: path.join(tmp, 'inherited') });
    check('after its end date the profile is dropped and the default login is used', (calls().find((c) => c.role === 'cli') || { profile: 'missing' }).profile === null, r.err);
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'agyok', '--json'], { RB_SENTINEL: 'x' });
    const agyCall = calls().find((c) => c.role === 'agy');
    check('R6: the agy provider runs with a stripped environment', agyCall && agyCall.sentinel === false, agyCall && JSON.stringify(agyCall.sentinel));
    reset();
    r = run(['blue', idOf(liveHit), '--json'], { RB_SENTINEL: 'x' });
    check('R6: a command provider runs with a stripped environment', calls().length > 0 && calls().every((c) => c.sentinel === false), read(marker).slice(0, 200));
    reset();
    r = run(['blue', idOf(liveHit), '--provider', 'agyok', '--json']);
    check('the agy provider runs sandboxed in an empty scratch folder', agyCall && agyCall.argv.includes('--sandbox') && !agyCall.cwd.startsWith(fx), agyCall && agyCall.cwd);
    check('the agy answer is read (confirm)', /"verdict": "confirm"/.test(r.out), r.out + r.err);
    r = run(['blue', idOf(liveHit), '--provider', 'agytool']);
    check('an agy answer that used a tool is discarded', r.code === 2 && /tool step/.test(r.err), r.out + r.err);
    writeConfig({ providers: { anth: { kind: 'anthropic', baseUrl: base, model: 'glm-x', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 }, oai: { kind: 'openai', baseUrl: base, model: 'glm-x', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 }, fake: { kind: 'command', command: process.execPath, args: [path.join(tmp, 'fake-provider.js')], model: 'fake-1', priceIn: 1, priceOut: 1 } } });
    r = run(['blue', idOf(liveHit), '--provider', 'anth']);
    check('an anthropic provider with no key fails without sending', r.code === 2 && /no key/.test(r.err), r.err);
    r = run(['blue', idOf(liveHit), '--provider', 'anth', '--json'], { FAKE_KEY: 'k-test' });
    check('an anthropic-compatible endpoint (the GLM route) answers', /http anthropic/.test(r.out), r.out + r.err);
    r = run(['blue', idOf(liveHit), '--provider', 'oai', '--json'], { FAKE_KEY: 'k-test' });
    check('an openai-compatible endpoint answers', /http openai/.test(r.out), r.out + r.err);
    r = run(['blue', idOf(liveHit), '--provider', 'nope']);
    check('an unknown provider is refused', r.code === 3, r.err);
    r = run(['blue', 'zzz']);
    check('blue refuses a malformed finding id', r.code === 3, r.err);
    r = run(['blue', 'abcdef012345']);
    check('blue refuses a finding that does not exist', r.code === 3, r.err);

    // score
    r = run(['score', '--json']);
    const s = JSON.parse(r.out || '{}');
    const fxRow = (s.rows || []).find((x) => x.key === 'target:fx');
    check('score counts opened, confirmed and rejected for the target', fxRow && fxRow.opened >= 5 && fxRow.confirmed >= 3 && fxRow.rejected >= 1, JSON.stringify(fxRow));
    check('score reports a false positive rate and no fix columns', fxRow && fxRow.fpRate > 0 && !('fixed' in fxRow) && !('medianTtfHours' in fxRow), JSON.stringify(fxRow));
    r = run(['score']);
    check('score prints its population and a table', r.code === 0 && /POPULATION: \d+ ledger events/.test(r.out) && /fpRate/.test(r.out), r.out);

    // scan, the front door, on a real run
    // red opened findings earlier that blue never judged; the next scan must judge them.
    const openFx = () => fs.readdirSync(path.join(HOME, 'findings')).map((n) => JSON.parse(read(path.join(HOME, 'findings', n)))).filter((f) => f.target === 'fx' && f.status === 'open').length;
    const pendingBefore = openFx();
    reset();
    r = run(['scan', '--no-deps']);
    check('scan runs red then blue over every target and prints one table', /target\s+opened\s+confirmed/.test(r.out) && /\bfx\b/.test(r.out), r.out + r.err);
    check('R7: a scan sends findings red opened earlier to blue', pendingBefore > 0 && openFx() < pendingBefore, `${pendingBefore} open before, ${openFx()} after`);

    writeConfig();

    // T4: a call that fails after it ran is charged what it reported, at least its reservation
    reset();
    // red keeps going after a failed model layer and notes it, so the charge is read from its summary.
    r = run(['red', 'fx', '--provider', 'clierr', '--no-deps', '--no-intel', '--budget-usd', '1', '--json']);
    const fe = JSON.parse(r.out || '{}');
    check('T4: a call that failed after it ran is charged the cost it reported', calls().filter((c) => c.role === 'cli').length === 1 && fe.spentUsd >= 5 && (fe.notes || []).some((n) => /claude-cli error/.test(n)), `${r.code} calls ${calls().length} spent ${fe.spentUsd}; ${(fe.notes || []).join(' | ')} ${r.err.slice(-300)}`);

    // T3: a provider that reports no usage is charged the worst case, never 0
    reset();
    r = run(['red', 'fx', '--provider', 'nousage', '--no-deps', '--no-intel', '--json']);
    const nu = JSON.parse(r.out || '{}');
    const nuRes = ((nu.sends || [])[0] || {}).reservedUsd;
    check('T3: a call with no reported usage is charged at least its reservation', calls().length === 1 && nu.spentUsd > 0 && nu.spentUsd >= nuRes, `${r.code} spent ${nu.spentUsd} reserved ${nuRes}; ${r.err}`);
    reset();
    r = run(['scan', '--provider', 'nousage', '--no-deps', '--json']);
    const nus = JSON.parse(r.out || '{}');
    check('T3: a scan on a provider with no usage charges every call it made', calls().length >= 1 && nus.spentUsd >= calls().length * 0.0001, `${r.code} calls ${calls().length} spent ${nus.spentUsd}`);

    // T2: a multi-line private key is caught in the raw file, before numbering
    r = run(['add', 'pemfx', '--repo', pemfx]);
    check('add accepts the PEM fixture', r.code === 0, r.err);
    reset();
    r = run(['red', 'pemfx', '--no-deps', '--no-intel']);
    check('T2: a multi-line private key blocks red\'s send', r.code === 3 && /nothing was sent/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);
    check('T2: the key appears in no output', !pemBody.some((l) => r.out.includes(l) || r.err.includes(l)));
    // red's static layer saved the open route before the model send was refused.
    const pemHit = storedFinding('pemfx', 'app/api/p/route.ts');
    reset();
    r = run(['blue', idOf(pemHit)]);
    check('T2: blue\'s excerpt of the same file is blocked too', !!pemHit && r.code === 3 && /nothing was sent/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);

    // K13: the well-known proof follows no redirect
    reset();
    r = run(['add', 'k13', '--url', `http://127.0.0.1:${port2}`, '--api', '/x', '--proof', 'well-known']);
    check('K13: a well-known that redirects to a host holding the token leaves the host pending', r.code === 0 && /PENDING/.test(r.out), r.out + r.err);
    check('K13: the redirect target got no request', lines(reqLog).some((l) => l.startsWith('S2 ')) && !lines(reqLog).some((l) => /\?t=k13/.test(l)), read(reqLog));

    // R2: npm is never found through the target's own folder
    r = run(['add', 'npmplant', '--repo', npmplant]);
    check('add accepts the planted-npm fixture', r.code === 0, r.err);
    fs.rmSync(npmPwned, { force: true });
    r = run(['red', 'npmplant', '--no-model', '--no-intel', '--json'], {}, ['NoDefaultCurrentDirectoryInExePath']);
    check('R2: an npm planted in the target does not run during the dependency audit (stock Windows env)', !fs.existsSync(npmPwned), r.out + r.err);
    writeConfig({ npmCli: path.join(npmplant, 'lib', 'inside-npm.js') });
    r = run(['red', 'npmplant', '--no-model', '--no-intel', '--json'], {}, ['NoDefaultCurrentDirectoryInExePath']);
    check('R2: an npmCli that lies inside the target is refused', !fs.existsSync(npmPwned) && /inside the target/.test(r.out), r.out + r.err);
    writeConfig();

    // T1: a planted git never runs, in default red, blue and scan
    if (process.platform === 'win32') {
      check('T1: the planted git.exe fixture exists', gitPlanted, 'could not link or copy node');
      const drop = ['NoDefaultCurrentDirectoryInExePath'];
      fs.rmSync(gitPwned, { force: true });
      fs.rmSync(npmPwned, { force: true });
      r = run(['red', 'npmplant', '--json'], {}, drop);
      const plantHit = storedFinding('npmplant', 'app/api/o/route.ts');
      check('T1: default red runs no git or npm planted in the target', !!plantHit && !fs.existsSync(gitPwned) && !fs.existsSync(npmPwned), `${read(gitPwned)} ${read(npmPwned)} ${r.code} ${r.err.slice(0, 300)}`);
      r = run(['blue', idOf(plantHit)], {}, drop);
      check('T1: blue, which re-runs the gate, runs no planted git', /confirm|reject/.test(r.out) && !fs.existsSync(gitPwned), `${read(gitPwned)} ${r.code} ${r.out.slice(0, 200)} ${r.err.slice(0, 300)}`);
      r = run(['scan'], {}, drop);
      check('T1: scan runs no git or npm planted in a target', /\bnpmplant\b/.test(r.out) && !fs.existsSync(gitPwned) && !fs.existsSync(npmPwned), `${read(gitPwned)} ${r.code} ${r.err.slice(0, 300)}`);
      // The planted git.exe is node, so a provider pointed at it would answer: runChild must refuse it.
      writeConfig({ providers: { inside: { kind: 'command', command: path.join(npmplant, 'git.exe'), args: [path.join(tmp, 'fake-provider.js')], model: 'fake-1', priceIn: 1, priceOut: 1 } } });
      reset();
      r = run(['red', 'fx', '--provider', 'inside', '--no-deps', '--no-intel', '--json']);
      check('T1: a program that lies inside a target is refused, even as a provider', calls().length === 0 && /lies inside a target/.test(r.out + r.err), `calls ${calls().length}; ${r.out.slice(0, 300)} ${r.err.slice(0, 300)}`);
      writeConfig();
    }

    // one spawn call, inside runChild
    {
      const text = read(SCRIPT);
      const start = text.indexOf('function runChild(');
      const end = start < 0 ? -1 : text.indexOf('\n}\n', start);
      const cpRequires = text.match(/require\(\s*['"](node:)?child_process['"]\s*\)/g) || [];
      const spawnAt = [...text.matchAll(/\b(spawnSync|spawn|execSync|execFileSync|execFile|fork)\s*\(/g)].map((m) => m.index);
      const outside = spawnAt.filter((i) => !(i > start && i < end));
      check('one child_process require, taking spawnSync only', cpRequires.length === 1 && /const \{ spawnSync \} = require\('child_process'\)/.test(text), cpRequires.join(' | '));
      check('no child_process call outside runChild, and exactly one inside it', start > 0 && spawnAt.length === 1 && outside.length === 0, `calls at ${spawnAt.length} places, ${outside.length} outside: ${outside.map((i) => text.slice(i, i + 50)).join(' | ')}`);
      check('runChild hides the window and takes the minimal env', start > 0 && /windowsHide: true/.test(text.slice(start, end)) && /minimalEnv\(/.test(text.slice(start, end)));
    }

    // R3: the surface never leaves the repo
    r = run(['add', 'junc', '--repo', junc, '--proof', 'attested']);
    check('add accepts the junction fixture', r.code === 0, r.err);
    reset();
    r = run(['red', 'junc', '--no-deps', '--no-intel', '--json']);
    const juncCall = calls().find((c) => c.role === 'red');
    check('R3: a file reached through a junction to outside the repo is not sent', juncMade && juncCall && /app\/api\/z\/route\.ts/.test(juncCall.prompt) && !juncCall.prompt.includes(OUTSIDE), `junction made: ${juncMade}; ${r.err}`);
    check('S3: a hard link to a file outside the repo is not sent', hardMade && juncCall && !juncCall.prompt.includes(HARD), `hard link made: ${hardMade}`);

    // M3: a live-format credential blocks the send on its own
    r = run(['add', 'stripey', '--repo', stripey, '--include', 'lib']);
    reset();
    r = run(['red', 'stripey', '--no-deps', '--no-intel']);
    check('M3: a live-format credential (no assignment keyword) blocks the send', r.code === 3 && /live-format-credential/.test(r.err) && calls().length === 0, `${r.code} ${r.err}`);

    // intel: public exploit feeds against the lockfile
    r = run(['add', 'vulnfx', '--repo', vulnfx]);
    check('add accepts the lockfile fixture', r.code === 0, r.err);
    reset();
    r = run(['red', 'vulnfx', '--no-model', '--no-deps', '--dry-run', '--json']);
    check('a dry run sends no package list to the intel feeds', r.code === 0 && !lines(reqLog).length && /not sent to OSV/.test(r.out), read(reqLog) + r.out);
    reset();
    r = run(['red', 'vulnfx', '--no-model', '--no-deps', '--json']);
    const iv = JSON.parse(r.out || '{}');
    const mal = (iv.opened || []).find((x) => x.class === 'malicious-package');
    const kevHit = (iv.opened || []).find((x) => x.class === 'dependency-advisory' && x.severity === 'critical');
    check('intel flags a malicious package as critical', r.code === 0 && !!mal && mal.severity === 'critical', r.out + r.err);
    check('intel raises a moderate advisory to critical when CISA KEV lists its CVE', !!kevHit, JSON.stringify(iv.opened));
    check('intel drops a dev-only advisory below high', (iv.opened || []).length === 2, JSON.stringify(iv.opened));
    const oldF = JSON.parse(read(path.join(HOME, 'findings', `${idOf(kevHit)}.json`)) || '{}');
    check('intel groups a package: the KEV advisory leads, the rest are counted, the fix is the highest version', /GHSA-aaaa-bbbb-cccc/.test(oldF.claim) && /2 more high or worse/.test(oldF.claim) && /fixed in 10\.0\.0 or later/.test(oldF.claim), oldF.claim);
    check('intel asks OSV, KEV and EPSS, nothing else', lines(reqLog).every((l) => /^(POST \/v1\/querybatch|GET \/v1\/vulns\/|GET \/kev\.json|GET \/epss)/.test(l)) && lines(reqLog).some((l) => /kev/.test(l)), read(reqLog));
    reset();
    r = run(['red', 'vulnfx', '--no-model', '--no-deps', '--json']);
    check('a second run reads KEV and advisories from the cache', !lines(reqLog).some((l) => /kev|vulns/.test(l)), read(reqLog));
    reset();
    r = run(['blue', idOf(mal), '--json']);
    const bi = JSON.parse(r.out || '{}');
    check('blue reproduces an intel finding by asking OSV again', r.code === 0 && bi.verdict === 'confirm' && /OSV still lists MAL-2026-1/.test((bi.reproduction || {}).detail), r.out + r.err);
    fs.writeFileSync(path.join(vulnfx, 'package-lock.json'), JSON.stringify({ ...LOCK, packages: { '': {}, 'node_modules/oldlib': { version: '2.0.1' } } }));
    reset();
    r = run(['blue', idOf(kevHit), '--json']);
    const bk = JSON.parse(r.out || '{}');
    check('blue rejects an intel finding once the package is upgraded, with no model call', bk.verdict === 'reject' && /no longer installed/.test((bk.reproduction || {}).detail) && !calls().length, r.out + r.err);
    reset();
    r = run(['intel', '--dry-run']);
    check('intel --dry-run sends no Hacker News query', r.code === 0 && !lines(reqLog).length && /not sent/.test(r.out), r.out);
    r = run(['intel', '--json']);
    const il = JSON.parse(r.out || '{}');
    check('intel keeps stories naming a shipped package or the stack and drops the rest', r.code === 0 && il.leads.length === 2 && il.leads[0].match.includes('evilpkg') && il.leads.some((l) => l.match.includes('next.js')), r.out + r.err);
    check('intel records leads privately under the home folder', fs.existsSync(path.join(HOME, 'intel', 'leads.jsonl')));
    r = run(['intel']);
    check('intel prints a table on a repeat run', r.code === 0 && /fresh exploit stories/.test(r.out), r.out + r.err);

    // the CLI is never spawned through a Windows shell
    const { resolveBin, profileDir, lockPackages } = require(SCRIPT);
    const binDir = path.join(tmp, 'bin-a');
    fs.mkdirSync(path.join(binDir, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(binDir, 'shim.cmd'), '@ECHO off\r\n"%dp0%' + '\\' + 'pkg' + '\\' + 'shim.exe"   %*\r\n');
    fs.writeFileSync(path.join(binDir, 'direct.exe'), '');
    check('resolveBin follows an npm .cmd shim to its .exe', resolveBin('shim', 'win32', binDir) === path.join(binDir, 'pkg', 'shim.exe'), resolveBin('shim', 'win32', binDir));
    check('resolveBin prefers an .exe on PATH', resolveBin('direct', 'win32', binDir) === path.join(binDir, 'direct.exe'));
    let binErr = null; try { resolveBin('absent', 'win32', binDir); } catch (e) { binErr = e.message; }
    check('resolveBin refuses rather than fall back to a shell', /no absent on PATH/.test(binErr || ''), binErr);
    fs.writeFileSync(path.join(binDir, 'tool'), '');
    let relErr = null; try { resolveBin(`sub${path.sep}x.exe`, 'win32', binDir); } catch (e) { relErr = e.message; }
    check('resolveBin passes an absolute path through and refuses a relative one', resolveBin(path.join(binDir, 'direct.exe'), 'win32', '') === path.join(binDir, 'direct.exe') && /relative path/.test(relErr || ''), relErr);
    check('resolveBin searches PATH on other platforms too', resolveBin('tool', 'linux', binDir) === path.join(binDir, 'tool'));
    check('profileDir honours the end date inclusively', profileDir({ configDir: 'P', configDirUntil: '2026-12-21' }, new Date('2026-12-21T23:00:00Z')) === 'P' && profileDir({ configDir: 'P', configDirUntil: '2026-12-21' }, new Date('2026-12-22T00:00:00Z')) === null && profileDir({}) === null);
    const v1 = path.join(tmp, 'lock-v1');
    fs.mkdirSync(v1, { recursive: true });
    fs.writeFileSync(path.join(v1, 'package-lock.json'), JSON.stringify({ lockfileVersion: 1, dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.0.0', dev: true } } } } }));
    const v1p = lockPackages(v1);
    check('lockPackages reads a v1 lockfile with nested dependencies', v1p.length === 2 && v1p.some((p) => p.name === 'b' && p.version === '2.0.0' && p.dev), JSON.stringify(v1p));
    check('lockPackages reads a folder with no lockfile as empty', lockPackages(path.join(tmp, 'nowhere')).length === 0);
    const hl = path.join(tmp, 'lock-hard');
    fs.mkdirSync(hl, { recursive: true });
    fs.writeFileSync(path.join(tmp, 'outside-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/outside-only-pkg': { version: '1.0.0' } } }));
    let hlMade = false;
    try { fs.linkSync(path.join(tmp, 'outside-lock.json'), path.join(hl, 'package-lock.json')); hlMade = true; } catch { /* reported below */ }
    check('T8: lockPackages reads no lockfile that is a hard link to a file outside the repo', hlMade && lockPackages(hl).length === 0, `hard link made: ${hlMade}; ${JSON.stringify(lockPackages(hl))}`);

    // the outbound scan, in process
    const { scanOutbound, parseJsonAnswer, probe } = require(SCRIPT);
    const sc = scanOutbound('mail ops@example.org from 10.2.3.4, call +40 721 000 111, id 3f2a1b4c-1d2e-4f3a-8b9c-0d1e2f3a4b5c');
    check('the outbound scan redacts email, IP, phone and user id', sc.blocked.length === 0 && sc.redacted.length === 4 && !/example\.org|10\.2\.3\.4|721|3f2a1b4c/.test(sc.text), sc.text);
    const jwt = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJ', 'zdWIiOiIxMjM0NTY3ODkwIn0', '.', 'Qw8Er7Ty6Ui5Op4As3Df2Gh1'].join('');
    check('the outbound scan blocks a JWT and an assigned secret', scanOutbound(`a ${jwt}`).blocked.length === 1 && scanOutbound(`apiKey = "${'Zq9'.repeat(8)}"`).blocked.length === 1);
    check('the outbound scan lets a placeholder through', scanOutbound('apiKey = "your-key-goes-here-please"').blocked.length === 0);
    check('parseJsonAnswer reads a bare object and refuses prose', parseJsonAnswer('x {"a":1} y').a === 1 && parseJsonAnswer('no json') === null && parseJsonAnswer('') === null);
    const fakeRun = { dryRun: false, config: { probeIntervalMs: 0, probeTimeoutMs: 2000 }, lastProbeAt: 0 };
    const site = { url: base, hosts: [`127.0.0.1:${port}`] };
    const refusedBy = async (req, t = site) => { try { await probe(fakeRun, t, req); return null; } catch (e) { return e.message; } };
    check('a probe to another host is refused', /not one of the target's hosts/.test(await refusedBy({ url: 'https://example.org/' })));
    check('a write method is refused', /not read-only/.test(await refusedBy({ method: 'POST', path: '/api/users' })));
    check('a cron path is refused', /cron/.test(await refusedBy({ path: '/api/cron/daily' })));
    check('a deny-check-only path refuses credentials', /deny check/.test(await refusedBy({ path: '/api/stripe-webhook', headers: { authorization: 'x' } })));
    check('plain http to a public host is refused', /https only/.test(await refusedBy({ path: '/' }, { url: 'http://example.org', hosts: ['example.org'] })));
    check('a malformed probe URL is refused', /not a URL/.test(await refusedBy({ path: '/' }, { url: 'not a url', hosts: ['x'] })));
    const dead = await probe(fakeRun, { url: 'http://127.0.0.1:1', hosts: ['127.0.0.1:1'] }, { path: '/' });
    check('a probe to a closed port reports status 0, not a crash', dead.status === 0);
  } finally {
    server.kill();
  }
  process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => { process.stdout.write(`crashed: ${e.stack}\n`); process.exitCode = 1; });
