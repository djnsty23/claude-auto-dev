#!/usr/bin/env node
'use strict';
/**
 * test-local-active-probe.js - canary-proven tests for local-active-probe.js.
 *
 * Boots a real loopback HTTP server with toggleable planted defects and proves:
 *   1. Non-loopback URLs and off-origin paths are REFUSED (exit 3, 0 hits).
 *   2. Clean server passes all 5 probe classes (exit 0).
 *   3. Every planted defect (IDOR, race double-spend, x-middleware-subrequest
 *      bypass, CORS reflection, weak CSP, open redirect, unsigned webhook)
 *      flips exit 0 -> exit 1 with its specific finding class.
 *   4. Missing credential env var yields exit 2 (UNVERIFIED) and secret values
 *      never appear in stdout, stderr, or JSON output.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

function spawnAsync(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'local-active-probe.js');
const probe = require(SCRIPT);

let pass = 0;
let fail = 0;
function check(label, ok, detail) {
  if (ok) { pass += 1; console.log(`PASS  ${label}`); }
  else { fail += 1; console.log(`FAIL  ${label}${detail ? ` (${detail})` : ''}`); }
}

const SECRET_A = 'tok-userA-secret-99887766';
const SECRET_B = 'tok-userB-secret-55443322';
const ADMIN_TOK = 'tok-admin-secret-11223344';

function makeServer(defects) {
  let redeemed = 0;
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    const u = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const isAdmin = auth === `Bearer ${ADMIN_TOK}`;
    const isA = auth === `Bearer ${SECRET_A}`;
    const isB = auth === `Bearer ${SECRET_B}`;

    // Security headers on /app
    if (u.pathname === '/app') {
      const origin = req.headers.origin;
      if (defects.cors && origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      if (!defects.noNosniff) res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', defects.weakCsp
        ? "default-src 'self'; script-src 'self' 'unsafe-inline'"
        : defects.weakDefaultCsp
          ? "default-src 'self' 'unsafe-inline'"
          : "default-src 'self'; script-src 'nonce-abc123' 'strict-dynamic'");
      const next = u.searchParams.get('next');
      if (next && defects.openRedirect) {
        res.writeHead(302, { Location: next });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>ok</html>');
      return;
    }

    // Protected admin route (tests headerBypass + authz)
    if (u.pathname === '/api/admin/users') {
      if (defects.headerBypass && req.headers['x-middleware-subrequest']) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ secret: 'ADMIN_ONLY_MARKER' }));
        return;
      }
      if (!isAdmin) { res.writeHead(403); res.end('forbidden'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ secret: 'ADMIN_ONLY_MARKER' }));
      return;
    }

    // Tenant A item (tests IDOR: userB must be denied)
    if (u.pathname === '/api/items/userA') {
      if (isA || isAdmin || (defects.idor && isB)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ owner: 'userA', data: 'USER_A_PRIVATE_MARKER' }));
        return;
      }
      res.writeHead(isB ? 403 : 401);
      res.end('denied');
      return;
    }

    // One-time credit redeem (tests race condition)
    if (u.pathname === '/api/credits/redeem' && req.method === 'POST') {
      if (!isA) { res.writeHead(401); res.end('unauthorized'); return; }
      if (defects.race) {
        // Non-atomic check-then-update simulated across an async tick
        const before = redeemed;
        setTimeout(() => {
          if (before < 1) {
            redeemed += 1;
            res.writeHead(200);
            res.end(JSON.stringify({ ok: true }));
          } else {
            res.writeHead(409);
            res.end('already redeemed');
          }
        }, 15);
        return;
      }
      if (redeemed >= 1) { res.writeHead(409); res.end('already redeemed'); return; }
      redeemed += 1;
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Stripe webhook endpoint
    if (u.pathname === '/api/webhooks/stripe' && req.method === 'POST') {
      if (defects.webhook) {
        res.writeHead(200);
        res.end(JSON.stringify({ received: true }));
        return;
      }
      res.writeHead(400);
      res.end('invalid signature');
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });
  return { server, getHits: () => hits, resetRedeem: () => { redeemed = 0; } };
}

function buildScenario(baseUrl) {
  return {
    baseUrl,
    sensitiveMarkers: ['ADMIN_ONLY_MARKER', 'USER_A_PRIVATE_MARKER'],
    roles: {
      anon: {},
      userA: { headerEnv: 'LAP_USER_A', header: 'Authorization', prefix: 'Bearer' },
      userB: { headerEnv: 'LAP_USER_B', header: 'Authorization', prefix: 'Bearer' },
      admin: { headerEnv: 'LAP_ADMIN', header: 'Authorization', prefix: 'Bearer' },
    },
    authz: [
      { path: '/api/admin/users', method: 'GET', expect: { anon: 'deny', userA: 'deny', admin: 'allow' } },
      { path: '/api/items/userA', method: 'GET', expect: { anon: 'deny', userB: 'deny', userA: 'allow' } },
    ],
    race: [
      { path: '/api/credits/redeem', method: 'POST', role: 'userA', concurrency: 5, maxAllowedSuccess: 1, body: { code: 'ONCE' } },
    ],
    headerBypass: ['/api/admin/users'],
    headersAndCors: [{ path: '/app', requireNosniff: true, redirectParams: ['next'] }],
    webhooks: [{ path: '/api/webhooks/stripe', signatureHeader: 'stripe-signature' }],
  };
}

async function main() {
  // 1. Loopback & origin safety guards (must refuse with exit 3 before any network I/O).
  const credUrl = ['http://', 'u', ':', 'p', '@127.0.0.1:3000'].join('');
  for (const badUrl of ['https://app.example.com', 'http://example.com', 'https://127.0.0.1:3000', credUrl]) {
    const r = await probe.runScenario({ baseUrl: badUrl, authz: [] });
    check(`refuses non-loopback or non-http baseUrl ${badUrl} with exit 3`, r.exitCode === 3, `exit=${r.exitCode}`);
  }
  const offOrigin = await probe.runScenario({ baseUrl: 'http://127.0.0.1:9', authz: [{ path: '//evil.example/x', expect: { anon: 'deny' } }] });
  check('refuses off-origin path //evil.example/x with exit 3', offOrigin.exitCode === 3, `exit=${offOrigin.exitCode}`);
  check('resolveLocalPath blocks backslash and control chars',
    probe.resolveLocalPath('/\\evil.example', 'http://127.0.0.1:3000') === null
    && probe.resolveLocalPath('/ok', 'http://127.0.0.1:3000') !== null);

  // 2. Boot local loopback server and test clean + every planted defect.
  const defects = { idor: false, race: false, headerBypass: false, cors: false, weakCsp: false, weakDefaultCsp: false, noNosniff: false, openRedirect: false, webhook: false };
  const srv = makeServer(defects);
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = { LAP_USER_A: SECRET_A, LAP_USER_B: SECRET_B, LAP_ADMIN: ADMIN_TOK };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-lap-'));

  try {
    // Clean baseline
    srv.resetRedeem();
    const clean = await probe.runScenario(buildScenario(baseUrl), { env });
    check('clean local server passes all 5 probe classes (exit 0)',
      clean.exitCode === 0 && clean.report.population.failed === 0 && clean.report.population.unverified === 0 && clean.report.population.passed >= 15,
      JSON.stringify(clean.report && clean.report.population));

    // Secret values never appear in report JSON or summary
    const cleanText = `${JSON.stringify(clean.report)}\n${probe.renderSummary(clean.report)}`;
    check('secret tokens never appear in report or summary',
      !cleanText.includes(SECRET_A) && !cleanText.includes(SECRET_B) && !cleanText.includes(ADMIN_TOK));

    // Planted defects (each tested individually)
    const cases = [
      ['idor', 'idor-or-auth-bypass'],
      ['race', 'race-condition-double-spend'],
      ['headerBypass', 'header-auth-bypass'],
      ['cors', 'cors-credential-reflection'],
      ['weakCsp', 'weak-csp-unsafe-inline'],
      ['weakDefaultCsp', 'weak-csp-unsafe-inline'],
      ['noNosniff', 'missing-nosniff'],
      ['openRedirect', 'open-redirect'],
      ['webhook', 'webhook-signature-bypass'],
    ];
    for (const [flag, expectedClass] of cases) {
      defects[flag] = true;
      srv.resetRedeem();
      const r = await probe.runScenario(buildScenario(baseUrl), { env });
      defects[flag] = false;
      const found = r.report && r.report.findings.some((f) => f.class === expectedClass);
      check(`planted defect "${flag}" triggers exit 1 and class "${expectedClass}"`, r.exitCode === 1 && found,
        `exit=${r.exitCode} classes=${(r.report && r.report.findings || []).map((f) => f.class).join(',')}`);
    }

    // Upfront off-origin path refusal: later invalid path in webhooks stops BEFORE authz sends any request
    const hitsBefore = srv.getHits();
    const badLater = buildScenario(baseUrl);
    badLater.webhooks.push({ path: '//evil.example/hook' });
    const laterRes = await probe.runScenario(badLater, { env });
    check('upfront path check refuses later off-origin path with exit 3 and 0 HTTP requests sent',
      laterRes.exitCode === 3 && srv.getHits() === hitsBefore,
      `exit=${laterRes.exitCode} deltaHits=${srv.getHits() - hitsBefore}`);

    // Race undeclared role and 0/N successes both return UNVERIFIED (exit 2), never vacuous PASS
    const undeclRace = await probe.runScenario({
      baseUrl,
      roles: { anon: {} },
      race: [{ path: '/api/credits/redeem', method: 'POST', role: 'missingRole', concurrency: 3, maxAllowedSuccess: 1 }],
    }, { env });
    check('race with undeclared role yields exit 2 (UNVERIFIED)', undeclRace.exitCode === 2 && undeclRace.report.population.unverified === 1);
    const zeroRace = await probe.runScenario({
      baseUrl,
      roles: { anon: {} },
      race: [{ path: '/api/credits/redeem', method: 'POST', role: 'anon', concurrency: 3, maxAllowedSuccess: 1 }],
    }, { env });
    check('race where 0/N requests succeed (401) yields exit 2 (UNVERIFIED), not vacuous PASS',
      zeroRace.exitCode === 2 && zeroRace.report.population.unverified === 1);

    // Missing env credential -> exit 2 (UNVERIFIED)
    srv.resetRedeem();
    const unv = await probe.runScenario(buildScenario(baseUrl), { env: { LAP_USER_A: SECRET_A } });
    check('missing credential env yields exit 2 (UNVERIFIED)', unv.exitCode === 2 && unv.report.population.unverified > 0);

    // CLI checks (--help, bad --timeout, --json, --out)
    const helpRes = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8', windowsHide: true });
    check('CLI --help exits 0 with usage', helpRes.status === 0 && helpRes.stdout.includes('local-active-probe.js'));
    const badTimeout = spawnSync(process.execPath, [SCRIPT, 'dummy.json', '--timeout', 'abc'], { encoding: 'utf8', windowsHide: true });
    check('CLI invalid --timeout exits 2', badTimeout.status === 2);

    const scenFile = path.join(tmp, 'scenario.json');
    const outFile = path.join(tmp, 'report.json');
    fs.writeFileSync(scenFile, JSON.stringify(buildScenario(baseUrl)));
    srv.resetRedeem();
    const cliRes = await spawnAsync(process.execPath, [SCRIPT, scenFile, '--json', '--out', outFile], {
      windowsHide: true, env: { ...process.env, ...env },
    });
    check('CLI clean run exits 0, emits JSON, writes --out, leaks no secrets',
      cliRes.status === 0 && fs.existsSync(outFile) && JSON.parse(cliRes.stdout).population.failed === 0
      && !cliRes.stdout.includes(SECRET_A) && !cliRes.stderr.includes(SECRET_A),
      `exit=${cliRes.status} err=${cliRes.stderr}`);
  } finally {
    if (typeof srv.server.closeAllConnections === 'function') srv.server.closeAllConnections();
    srv.server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nlocal-active-probe: ${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
