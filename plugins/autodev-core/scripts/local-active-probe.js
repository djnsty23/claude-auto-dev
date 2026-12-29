#!/usr/bin/env node
'use strict';
/**
 * local-active-probe.js - loopback-only active security probe runner.
 *
 * Actively tests a locally running app server or local Supabase instance
 * without EVER touching hosted production or staging URLs (zero Vercel cost,
 * zero prod Supabase cost, zero external network egress).
 *
 * HARD SAFETY BOUNDARY (enforced in code, exit 3 on violation):
 *   - baseUrl MUST resolve to 127.0.0.1, localhost, or [::1] over http.
 *   - Every probe path MUST stay on baseUrl's origin (rejects //host, /\host,
 *     whitespace, control chars, absolute URLs).
 *   - Every fetch() sets redirect: 'manual' so 3xx never leaves loopback.
 *   - Credentials come ONLY from environment variable names declared in roles
 *     and are NEVER printed to stdout, stderr, or output JSON.
 *
 * PROBE CLASSES:
 *   1. authz          Multi-role auth & IDOR checks (GET/POST/PUT/PATCH/DELETE).
 *   2. race           Concurrent duplicate requests (double-spend / TOCTOU).
 *   3. headerBypass   Spoofed middleware/routing headers & verb overrides.
 *   4. headersAndCors Security headers (CSP, XCTO, XFO), CORS reflection, open redirect.
 *   5. webhook        Unsigned and invalid-signature POST rejection.
 *
 * EXIT:
 *   0  all probes ran and passed
 *   1  one or more confirmed vulnerabilities (FAIL / LEAK)
 *   2  usage error, invalid scenario, unset credential env, or server unreachable
 *   3  non-loopback target or off-origin path refused before any request
 *
 * Usage:
 *   node local-active-probe.js <scenario.json> [--json] [--out <report.json>] [--timeout <ms>]
 *   node local-active-probe.js --help
 */

const fs = require('fs');
const path = require('path');

const EXIT = { ok: 0, fail: 1, indeterminate: 2, refused: 3 };
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const MAX_CONCURRENCY = 20;

const HELP = `Usage: node local-active-probe.js <scenario.json> [--json] [--out <file>] [--timeout <ms>]

Runs active dynamic security probes strictly against a loopback server
(http://127.0.0.1, http://localhost, or http://[::1]). Any non-loopback host
is refused with exit 3 before sending any request.

  --json          print full JSON report instead of summary table
  --out <file>    write JSON report atomically to file
  --timeout <ms>  per-request timeout in ms (default 10000)
  --help          this text

Exit: 0 all passed, 1 vulnerability found, 2 usage/unverified/unreachable, 3 non-loopback refused.`;

function parseArgs(argv) {
  const out = { file: null, json: false, outFile: null, timeout: 10000, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--out') out.outFile = argv[++i];
    else if (a === '--timeout') {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 100 || n > 300000) throw new Error('--timeout must be a number between 100 and 300000 ms');
      out.timeout = n;
    }
    else if (!out.file && !a.startsWith('-')) out.file = a;
    else throw new Error(`unexpected argument: ${a}`);
  }
  return out;
}

/** Validates baseUrl is strictly plain http on loopback (127.0.0.1, localhost, ::1). */
function validateLoopbackBase(rawBase) {
  let u;
  try { u = new URL(String(rawBase || '')); } catch { return { error: 'baseUrl is missing or invalid', code: EXIT.indeterminate }; }
  if (u.username || u.password) return { error: 'refused: baseUrl must not contain credentials', code: EXIT.refused };
  if (u.protocol !== 'http:') return { error: `refused: local-active-probe requires plain http on loopback, got ${u.protocol}`, code: EXIT.refused };
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return { error: `refused: non-loopback host "${host}" is blocked (local-active-probe never touches hosted/prod URLs)`, code: EXIT.refused };
  }
  return { url: u, error: null };
}

/** Resolves a path strictly within baseUrl's loopback origin. */
function resolveLocalPath(p, baseUrl) {
  if (typeof p !== 'string' || !/^\/(?![/\\])/.test(p) || /[\\\u0000-\u0020\u007f]/.test(p)) return null;
  let url;
  let base;
  try { url = new URL(p, baseUrl); base = new URL(baseUrl); } catch { return null; }
  return url.origin === base.origin ? url : null;
}

function buildRoleHeaders(roleSpec, env) {
  const headers = {};
  if (!roleSpec) return { headers, missing: null };
  if (roleSpec.cookieEnv) {
    const val = env[roleSpec.cookieEnv];
    if (!val) return { headers: null, missing: roleSpec.cookieEnv };
    headers.cookie = val;
  }
  if (roleSpec.headerEnv) {
    const val = env[roleSpec.headerEnv];
    if (!val) return { headers: null, missing: roleSpec.headerEnv };
    const prefix = roleSpec.prefix ? `${roleSpec.prefix} ` : '';
    headers[String(roleSpec.header || 'authorization').toLowerCase()] = `${prefix}${val}`;
  }
  return { headers, missing: null };
}

async function sendLocal(url, { method = 'GET', headers = {}, body = undefined, timeout = 10000 }) {
  const reqHeaders = { ...headers };
  let payload = body;
  if (payload !== undefined && typeof payload !== 'string') {
    payload = JSON.stringify(payload);
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
      reqHeaders['content-type'] = 'application/json';
    }
  }
  try {
    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: method === 'GET' || method === 'HEAD' ? undefined : payload,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    });
    const text = method === 'HEAD' ? '' : (await res.text()).slice(0, 65536);
    return { ok: true, status: res.status, headers: res.headers, body: text };
  } catch (e) {
    return { ok: false, error: `${e.name || 'Error'}: ${e.message || 'request failed'}` };
  }
}

function findMarker(body, markers) {
  if (!body || !Array.isArray(markers)) return null;
  for (const m of markers) {
    if (typeof m === 'string' && m && body.includes(m)) return m;
  }
  return null;
}

/** Probe 1: Multi-role auth & IDOR matrix across HTTP methods. */
async function probeAuthz(scenario, base, env, timeout) {
  const results = [];
  const roles = scenario.roles || { anon: {} };
  const globalMarkers = Array.isArray(scenario.sensitiveMarkers) ? scenario.sensitiveMarkers : [];
  for (const target of scenario.authz || []) {
    const method = String(target.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      results.push({ kind: 'authz', target: target.path, role: '*', verdict: 'UNVERIFIED', detail: `unsupported method ${method}` });
      continue;
    }
    const url = resolveLocalPath(target.path, base.href);
    if (!url) return { refused: `refused: off-origin or malformed path "${target.path}" in authz` };
    const markers = [...globalMarkers, ...(Array.isArray(target.sensitiveMarkers) ? target.sensitiveMarkers : [])];
    for (const [roleName, expect] of Object.entries(target.expect || {})) {
      const roleSpec = roles[roleName];
      if (!roleSpec) {
        results.push({ kind: 'authz', target: `${method} ${target.path}`, role: roleName, verdict: 'UNVERIFIED', detail: `undeclared role "${roleName}"` });
        continue;
      }
      const { headers, missing } = buildRoleHeaders(roleSpec, env);
      if (missing) {
        results.push({ kind: 'authz', target: `${method} ${target.path}`, role: roleName, verdict: 'UNVERIFIED', detail: `env ${missing} is unset` });
        continue;
      }
      const r = await sendLocal(url, { method, headers, body: target.body, timeout });
      if (!r.ok) {
        results.push({ kind: 'authz', target: `${method} ${target.path}`, role: roleName, verdict: 'UNVERIFIED', detail: r.error });
        continue;
      }
      const hit = findMarker(r.body, markers);
      if (expect === 'deny') {
        if (hit) {
          results.push({ kind: 'authz', class: 'idor-or-auth-bypass', severity: 'critical', target: `${method} ${target.path}`, role: roleName, status: r.status, verdict: 'LEAK', detail: `denied role "${roleName}" received sensitive marker in HTTP ${r.status}` });
        } else if (r.status >= 200 && r.status < 300) {
          results.push({ kind: 'authz', class: 'idor-or-auth-bypass', severity: 'high', target: `${method} ${target.path}`, role: roleName, status: r.status, verdict: 'LEAK', detail: `denied role "${roleName}" received HTTP ${r.status}` });
        } else if (r.status === 401 || r.status === 403 || r.status === 404 || (r.status >= 300 && r.status < 400)) {
          results.push({ kind: 'authz', target: `${method} ${target.path}`, role: roleName, status: r.status, verdict: 'PASS', detail: `denied with HTTP ${r.status}` });
        } else {
          results.push({ kind: 'authz', class: 'auth-error-handling', severity: 'medium', target: `${method} ${target.path}`, role: roleName, status: r.status, verdict: 'FAIL', detail: `expected 401/403/404/3xx, got HTTP ${r.status}` });
        }
      } else if (expect === 'allow') {
        if (r.status >= 200 && r.status < 300) {
          results.push({ kind: 'authz', target: `${method} ${target.path}`, role: roleName, status: r.status, verdict: 'PASS', detail: `allowed with HTTP ${r.status}` });
        } else {
          results.push({ kind: 'authz', class: 'auth-false-deny', severity: 'low', target: `${method} ${target.path}`, role: roleName, status: r.status, verdict: 'FAIL', detail: `allowed role "${roleName}" got HTTP ${r.status}` });
        }
      } else {
        results.push({ kind: 'authz', target: `${method} ${target.path}`, role: roleName, verdict: 'UNVERIFIED', detail: `unknown expectation "${expect}"` });
      }
    }
  }
  return { results };
}

/** Probe 2: Concurrent duplicate requests (double-spend / race condition / TOCTOU). */
async function probeRace(scenario, base, env, timeout) {
  const results = [];
  const roles = scenario.roles || { anon: {} };
  for (const item of scenario.race || []) {
    const method = String(item.method || 'POST').toUpperCase();
    const url = resolveLocalPath(item.path, base.href);
    if (!url) return { refused: `refused: off-origin or malformed path "${item.path}" in race` };
    const roleName = item.role || 'anon';
    if (!Object.prototype.hasOwnProperty.call(roles, roleName)) {
      results.push({ kind: 'race', target: `${method} ${item.path}`, role: roleName, verdict: 'UNVERIFIED', detail: `undeclared role "${roleName}"` });
      continue;
    }
    const { headers, missing } = buildRoleHeaders(roles[roleName], env);
    if (missing) {
      results.push({ kind: 'race', target: `${method} ${item.path}`, role: roleName, verdict: 'UNVERIFIED', detail: `env ${missing} is unset` });
      continue;
    }
    const n = Math.min(MAX_CONCURRENCY, Math.max(2, Number(item.concurrency) || 5));
    const maxSuccess = Number.isInteger(item.maxAllowedSuccess) ? item.maxAllowedSuccess : 1;
    const replies = await Promise.all(Array.from({ length: n }, () => sendLocal(url, { method, headers, body: item.body, timeout })));
    const successes = replies.filter((r) => r.ok && r.status >= 200 && r.status < 300).length;
    if (successes > maxSuccess) {
      results.push({
        kind: 'race', class: 'race-condition-double-spend', severity: 'critical',
        target: `${method} ${item.path}`, role: roleName, verdict: 'FAIL',
        detail: `${successes}/${n} concurrent requests succeeded (max allowed ${maxSuccess})`,
      });
    } else if (replies.some((r) => !r.ok)) {
      results.push({ kind: 'race', target: `${method} ${item.path}`, role: roleName, verdict: 'UNVERIFIED', detail: 'one or more concurrent requests failed to connect' });
    } else if (successes === 0 && !item.allowZeroSuccess) {
      results.push({ kind: 'race', target: `${method} ${item.path}`, role: roleName, verdict: 'UNVERIFIED', detail: `0/${n} concurrent requests succeeded (endpoint not exercised)` });
    } else {
      results.push({
        kind: 'race', target: `${method} ${item.path}`, role: roleName, verdict: 'PASS',
        detail: `${successes}/${n} concurrent requests succeeded (within max ${maxSuccess})`,
      });
    }
  }
  return { results };
}

/** Probe 3: Middleware and routing header bypasses (e.g., x-middleware-subrequest). */
async function probeHeaderBypass(scenario, base, timeout) {
  const results = [];
  const markers = Array.isArray(scenario.sensitiveMarkers) ? scenario.sensitiveMarkers : [];
  const bypassCases = [
    { method: 'GET', hdr: 'x-middleware-subrequest', val: 'middleware:middleware:middleware:middleware:middleware' },
    { method: 'GET', hdr: 'x-original-url', val: '/' },
    { method: 'GET', hdr: 'x-rewrite-url', val: '/' },
    { method: 'POST', hdr: 'x-http-method-override', val: 'GET' },
  ];
  for (const item of scenario.headerBypass || []) {
    const p = typeof item === 'string' ? item : item.path;
    const url = resolveLocalPath(p, base.href);
    if (!url) return { refused: `refused: off-origin or malformed path "${p}" in headerBypass` };
    for (const { method, hdr, val } of bypassCases) {
      const r = await sendLocal(url, { method, headers: { [hdr]: val }, timeout });
      if (!r.ok) {
        results.push({ kind: 'headerBypass', target: `${p} [${hdr}]`, verdict: 'UNVERIFIED', detail: r.error });
        continue;
      }
      const hit = findMarker(r.body, markers);
      if (hit || (r.status >= 200 && r.status < 300)) {
        results.push({
          kind: 'headerBypass', class: 'header-auth-bypass', severity: 'critical',
          target: `${p} [${hdr}]`, status: r.status, verdict: 'LEAK',
          detail: `unauthenticated request with ${hdr} bypassed protection (HTTP ${r.status}${hit ? ', sensitive marker leaked' : ''})`,
        });
      } else if (r.status >= 500) {
        results.push({ kind: 'headerBypass', class: 'header-bypass-server-error', severity: 'medium', target: `${p} [${hdr}]`, status: r.status, verdict: 'FAIL', detail: `unexpected server error HTTP ${r.status}` });
      } else {
        results.push({ kind: 'headerBypass', target: `${p} [${hdr}]`, status: r.status, verdict: 'PASS', detail: `rejected with HTTP ${r.status}` });
      }
    }
  }
  return { results };
}

/** Probe 4: Security headers (CSP/XCTO/XFO), CORS credential reflection, and open redirects. */
async function probeHeadersAndCors(scenario, base, timeout) {
  const results = [];
  for (const item of scenario.headersAndCors || []) {
    const p = typeof item === 'string' ? item : item.path;
    const url = resolveLocalPath(p, base.href);
    if (!url) return { refused: `refused: off-origin or malformed path "${p}" in headersAndCors` };
    const r = await sendLocal(url, { method: 'GET', headers: { origin: 'https://evil.example' }, timeout });
    if (!r.ok) {
      results.push({ kind: 'headersAndCors', target: p, verdict: 'UNVERIFIED', detail: r.error });
      continue;
    }
    const acao = (r.headers.get('access-control-allow-origin') || '').trim().toLowerCase();
    const acac = (r.headers.get('access-control-allow-credentials') || '').trim().toLowerCase();
    if (acao === 'https://evil.example' || (acao === '*' && acac === 'true')) {
      results.push({
        kind: 'headersAndCors', class: 'cors-credential-reflection', severity: 'high',
        target: `${p} [CORS]`, status: r.status, verdict: 'FAIL',
        detail: `reflected untrusted origin (ACAO=${acao}, ACAC=${acac || 'unset'})`,
      });
    } else {
      results.push({ kind: 'headersAndCors', target: `${p} [CORS]`, status: r.status, verdict: 'PASS', detail: `CORS safe (ACAO=${acao || 'none'})` });
    }

    if (item && item.checkSecurityHeaders !== false) {
      const csp = r.headers.get('content-security-policy') || '';
      const xcto = (r.headers.get('x-content-type-options') || '').toLowerCase();
      const scriptElemMatch = /script-src-elem\s+([^;]+)/i.exec(csp);
      const scriptMatch = /script-src\s+([^;]+)/i.exec(csp);
      const defaultMatch = /default-src\s+([^;]+)/i.exec(csp);
      const scriptDirectives = [scriptElemMatch && scriptElemMatch[1], scriptMatch && scriptMatch[1]].filter(Boolean);
      if (!scriptDirectives.length && defaultMatch) scriptDirectives.push(defaultMatch[1]);
      const weakInline = scriptDirectives.some((d) => /'unsafe-inline'/i.test(d) && !/'nonce-|'strict-dynamic'/i.test(d));
      if (!csp && item && item.requireCsp) {
        results.push({ kind: 'headersAndCors', class: 'missing-csp', severity: 'medium', target: `${p} [CSP]`, status: r.status, verdict: 'FAIL', detail: 'Content-Security-Policy header is missing' });
      } else if (weakInline) {
        results.push({ kind: 'headersAndCors', class: 'weak-csp-unsafe-inline', severity: 'medium', target: `${p} [CSP]`, status: r.status, verdict: 'FAIL', detail: 'CSP script-src/script-src-elem/default-src allows static unsafe-inline without nonce/strict-dynamic' });
      } else {
        results.push({ kind: 'headersAndCors', target: `${p} [CSP]`, status: r.status, verdict: 'PASS', detail: csp ? 'CSP script policy has no bare unsafe-inline' : 'no unsafe-inline script CSP detected' });
      }
      if (item && item.requireNosniff && xcto !== 'nosniff') {
        results.push({ kind: 'headersAndCors', class: 'missing-nosniff', severity: 'low', target: `${p} [XCTO]`, status: r.status, verdict: 'FAIL', detail: `expected X-Content-Type-Options: nosniff, got "${xcto || 'missing'}"` });
      }
    }

    const redirectParams = (item && Array.isArray(item.redirectParams)) ? item.redirectParams : [];
    const payloads = ['//evil.example', 'https://evil.example/pwn', '/\\evil.example'];
    for (const param of redirectParams) {
      for (const payload of payloads) {
        const redirUrl = new URL(url.href);
        redirUrl.searchParams.set(param, payload);
        const rr = await sendLocal(redirUrl, { method: 'GET', timeout });
        if (!rr.ok) {
          results.push({ kind: 'headersAndCors', target: `${p}?${param}`, verdict: 'UNVERIFIED', detail: rr.error });
          continue;
        }
        const loc = rr.headers.get('location') || '';
        let offOrigin = false;
        if (rr.status >= 300 && rr.status < 400 && loc) {
          try {
            const dest = new URL(loc, base.href);
            offOrigin = dest.origin !== base.origin;
          } catch { offOrigin = false; }
        }
        if (offOrigin) {
          results.push({
            kind: 'headersAndCors', class: 'open-redirect', severity: 'medium',
            target: `${p}?${param}=${payload}`, status: rr.status, verdict: 'FAIL',
            detail: `redirected off-origin to ${loc}`,
          });
        } else {
          results.push({ kind: 'headersAndCors', target: `${p}?${param}=${payload}`, status: rr.status, verdict: 'PASS', detail: `no off-origin redirect (HTTP ${rr.status})` });
        }
      }
    }
  }
  return { results };
}

/** Probe 5: Webhook endpoints must reject unsigned and bad-signature POSTs. */
async function probeWebhooks(scenario, base, timeout) {
  const results = [];
  for (const item of scenario.webhooks || []) {
    const p = typeof item === 'string' ? item : item.path;
    const url = resolveLocalPath(p, base.href);
    if (!url) return { refused: `refused: off-origin or malformed path "${p}" in webhooks` };
    const sigHeader = (item && item.signatureHeader) || 'stripe-signature';
    const body = (item && item.body) || { id: 'evt_test_forged', type: 'checkout.session.completed' };
    const cases = [
      ['unsigned', {}],
      ['bad-signature', { [sigHeader]: 't=1700000000,v1=0000000000000000000000000000000000000000000000000000000000000000' }],
    ];
    for (const [label, hdrs] of cases) {
      const r = await sendLocal(url, { method: 'POST', headers: hdrs, body, timeout });
      if (!r.ok) {
        results.push({ kind: 'webhook', target: `${p} [${label}]`, verdict: 'UNVERIFIED', detail: r.error });
        continue;
      }
      if (r.status >= 200 && r.status < 300) {
        results.push({
          kind: 'webhook', class: 'webhook-signature-bypass', severity: 'critical',
          target: `${p} [${label}]`, status: r.status, verdict: 'FAIL',
          detail: `webhook accepted ${label} POST with HTTP ${r.status}`,
        });
      } else if (r.status >= 500) {
        results.push({ kind: 'webhook', class: 'webhook-server-error', severity: 'medium', target: `${p} [${label}]`, status: r.status, verdict: 'FAIL', detail: `webhook returned HTTP ${r.status} on ${label} POST` });
      } else {
        results.push({ kind: 'webhook', target: `${p} [${label}]`, status: r.status, verdict: 'PASS', detail: `rejected ${label} POST with HTTP ${r.status}` });
      }
    }
  }
  return { results };
}

/** Pre-validates every declared probe path before any HTTP request is sent. */
function validateScenarioPaths(scenario, baseHref) {
  const sections = [
    ['authz', scenario.authz],
    ['race', scenario.race],
    ['headerBypass', scenario.headerBypass],
    ['headersAndCors', scenario.headersAndCors],
    ['webhooks', scenario.webhooks],
  ];
  for (const [name, list] of sections) {
    for (const item of Array.isArray(list) ? list : []) {
      const p = typeof item === 'string' ? item : (item && item.path);
      if (!resolveLocalPath(p, baseHref)) {
        return `refused: off-origin or malformed path "${p}" in ${name}`;
      }
    }
  }
  return null;
}

/** Runs a full local active security probe scenario object. */
async function runScenario(scenario, { env = process.env, timeout = 10000 } = {}) {
  if (!scenario || typeof scenario !== 'object') {
    return { exitCode: EXIT.indeterminate, error: 'scenario must be a JSON object' };
  }
  const baseCheck = validateLoopbackBase(scenario.baseUrl);
  if (baseCheck.error) return { exitCode: baseCheck.code, error: baseCheck.error };
  const base = baseCheck.url;
  const pathErr = validateScenarioPaths(scenario, base.href);
  if (pathErr) return { exitCode: EXIT.refused, error: pathErr };

  const allResults = [];
  const runners = [
    () => probeAuthz(scenario, base, env, timeout),
    () => probeRace(scenario, base, env, timeout),
    () => probeHeaderBypass(scenario, base, timeout),
    () => probeHeadersAndCors(scenario, base, timeout),
    () => probeWebhooks(scenario, base, timeout),
  ];
  for (const fn of runners) {
    const out = await fn();
    if (out.refused) return { exitCode: EXIT.refused, error: out.refused };
    allResults.push(...out.results);
  }

  const passed = allResults.filter((r) => r.verdict === 'PASS').length;
  const failed = allResults.filter((r) => r.verdict === 'FAIL' || r.verdict === 'LEAK').length;
  const unverified = allResults.filter((r) => r.verdict === 'UNVERIFIED').length;
  const findings = allResults.filter((r) => r.verdict === 'FAIL' || r.verdict === 'LEAK');
  const exitCode = failed > 0 ? EXIT.fail : (unverified > 0 || allResults.length === 0) ? EXIT.indeterminate : EXIT.ok;
  return {
    exitCode,
    report: {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      baseUrl: base.origin,
      population: { total: allResults.length, passed, failed, unverified },
      findings,
      results: allResults,
    },
  };
}

function renderSummary(report) {
  const p = report.population;
  const lines = [
    `LOCAL ACTIVE PROBE (${report.baseUrl})`,
    `POPULATION: ${p.total} probe(s) — ${p.passed} PASS, ${p.failed} FAIL/LEAK, ${p.unverified} UNVERIFIED`,
  ];
  for (const r of report.results) {
    if (r.verdict !== 'PASS') {
      lines.push(`  [${r.verdict}] ${r.kind} ${r.target}${r.role ? ` (${r.role})` : ''}: ${r.detail}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`usage error: ${e.message}\n`);
    return EXIT.indeterminate;
  }
  if (args.help || !args.file) {
    process.stdout.write(`${HELP}\n`);
    return args.help ? EXIT.ok : EXIT.indeterminate;
  }
  let scenario;
  try {
    scenario = JSON.parse(fs.readFileSync(args.file, 'utf8'));
  } catch (e) {
    process.stderr.write(`cannot read scenario ${args.file}: ${e.code || e.message}\n`);
    return EXIT.indeterminate;
  }
  const res = await runScenario(scenario, { timeout: args.timeout });
  if (res.error) {
    process.stderr.write(`${res.error}\n`);
    return res.exitCode;
  }
  if (args.outFile) {
    fs.mkdirSync(path.dirname(args.outFile), { recursive: true });
    const tmp = `${args.outFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(res.report, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, args.outFile);
  }
  process.stdout.write(args.json ? `${JSON.stringify(res.report, null, 2)}\n` : renderSummary(res.report));
  return res.exitCode;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = {
  EXIT,
  buildRoleHeaders,
  main,
  parseArgs,
  renderSummary,
  resolveLocalPath,
  runScenario,
  validateLoopbackBase,
};
