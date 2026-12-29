#!/usr/bin/env node
/**
 * Daily zero-cost vulnerability and threat-intelligence radar.
 *
 * Collects advisories, exploit feeds, and AI red-team disclosures at $0 LLM
 * cost, matches them against multi-ecosystem manifests (npm, Deno, Python,
 * GitHub Actions), enriches CVEs with CISA KEV, FIRST EPSS, NVD, and VulnCheck,
 * and writes a deduplicated daily digest with explicit population counts.
 *
 * Usage:
 *   node vuln-radar.js [--repos path1,path2] [--targets file] [--out-dir dir]
 *                      [--config file] [--days N] [--dry-run] [--json]
 *                      [--fixture-dir dir] [--help]
 *
 * Keys (optional, read from env only, never printed):
 *   NVD_API_KEY, VULNCHECK_API_KEY, GITHUB_TOKEN
 *
 * Exit codes:
 *   0 = completed with at least one source checked (or dry-run succeeded)
 *   1 = all configured sources failed or invalid runtime failure
 *   2 = usage error
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { buildPlaybooks } = require(path.join(__dirname, 'attack-playbooks.js'));

const DEFAULT_SOURCES_PATH = path.join(__dirname, 'vuln-radar-sources.json');
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])$/i;
const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
const PYPI_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ACTION_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PUBLIC_NPM_SCOPES = new Set([
  'types', 'babel', 'next', 'vercel', 'supabase', 'radix-ui', 'tanstack', 'aws-sdk',
  'google-cloud', 'sentry', 'testing-library', 'eslint', 'typescript-eslint', 'rollup',
  'esbuild', 'tailwindcss', 'stripe', 'upstash', 'anthropic-ai', 'octokit', 'modelcontextprotocol',
  'vitejs', 'playwright', 'vitest', 'firebase', 'cloudflare', 'hono', 'hookform', 'lucide',
  'heroicons', 'floating-ui', 'emotion', 'mui', 'prisma', 'trpc', 'fontsource',
]);
const SEV_RANK = { low: 1, moderate: 2, medium: 2, high: 3, critical: 4 };
const TIMEOUT_MS = 20000;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

function loadSources(configPath) {
  const file = configPath ? path.resolve(configPath) : DEFAULT_SOURCES_PATH;
  const cfg = readJson(file, null);
  if (!cfg || !cfg.apis || !Array.isArray(cfg.feeds)) {
    throw new Error(`invalid vuln-radar sources file: ${file}`);
  }
  return cfg;
}

function allowedHostsFor(cfg) {
  const hosts = new Set();
  for (const raw of Object.values(cfg.apis || {})) {
    try { hosts.add(new URL(raw).hostname.toLowerCase()); } catch { /* validated on use */ }
  }
  for (const f of cfg.feeds || []) {
    try { hosts.add(new URL(f.url).hostname.toLowerCase()); } catch { /* validated on use */ }
  }
  return hosts;
}

function assertAllowedUrl(raw, allowedHosts) {
  let u;
  try { u = new URL(raw); } catch { throw new Error(`invalid URL: ${raw}`); }
  if (u.username || u.password) throw new Error(`refused URL with credentials: ${u.hostname}`);
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'http:' && LOOPBACK.test(host)) return u;
  if (u.protocol !== 'https:') throw new Error(`refused non-https URL: ${u.protocol}//${u.host}`);
  if (!LOOPBACK.test(host) && !allowedHosts.has(host)) {
    throw new Error(`refused host off egress allowlist: ${host}`);
  }
  return u;
}

function isPublicNpmPackage(name, version) {
  if (!NPM_NAME.test(name) || !SEMVER.test(version)) return false;
  if (name.startsWith('@')) {
    const scope = name.slice(1, name.indexOf('/'));
    return PUBLIC_NPM_SCOPES.has(scope);
  }
  return true;
}

function readInside(root, rel) {
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  try {
    const st = fs.lstatSync(full);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 16 * 1024 * 1024) return null;
    return fs.readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

/** Extract public npm packages from package-lock.json (v1/v2/v3). */
function parsePackageLock(text) {
  const lock = (() => { try { return JSON.parse(text); } catch { return null; } })();
  if (!lock) return [];
  const seen = new Map();
  const add = (name, version, dev) => {
    if (!isPublicNpmPackage(name, version)) return;
    seen.set(`npm:${name}@${version}`, { ecosystem: 'npm', name, version, dev: !!dev });
  };
  if (lock.packages && typeof lock.packages === 'object') {
    for (const [k, v] of Object.entries(lock.packages)) {
      if (!k || !v || !v.version || v.link || !k.includes('node_modules/')) continue;
      if (typeof v.resolved !== 'string' || !v.resolved.startsWith('https://registry.npmjs.org/')) continue;
      const name = v.name || k.slice(k.lastIndexOf('node_modules/') + 13);
      add(name, String(v.version), v.dev);
    }
  } else if (lock.dependencies && typeof lock.dependencies === 'object') {
    const walk = (deps) => {
      for (const [name, v] of Object.entries(deps || {})) {
        if (!v || typeof v !== 'object') continue;
        if (v.version && typeof v.resolved === 'string' && v.resolved.startsWith('https://registry.npmjs.org/')) {
          add(name, String(v.version), v.dev);
        }
        walk(v.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return [...seen.values()];
}

/** Extract pinned npm:/jsr: packages from deno.json, deno.jsonc, or deno.lock. */
function parseDenoManifest(text) {
  const seen = new Map();
  const re = /\bnpm:((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)@[\^~]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g;
  for (const m of String(text).matchAll(re)) {
    if (isPublicNpmPackage(m[1], m[2])) {
      seen.set(`npm:${m[1]}@${m[2]}`, { ecosystem: 'npm', name: m[1], version: m[2], dev: false });
    }
  }
  return [...seen.values()];
}

/** Extract pinned PyPI packages (pkg==version) from requirements.txt. */
function parseRequirements(text) {
  const seen = new Map();
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line || line.startsWith('-')) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]+\])?\s*==\s*([0-9][0-9A-Za-z.+_-]*)/.exec(line);
    if (!m || !PYPI_NAME.test(m[1])) continue;
    const name = m[1].toLowerCase();
    seen.set(`PyPI:${name}@${m[2]}`, { ecosystem: 'PyPI', name, version: m[2], dev: false });
  }
  return [...seen.values()];
}

/** Extract third-party GitHub Actions (uses: owner/repo@ref) from workflow YAML. */
function parseWorkflowActions(text) {
  const seen = new Map();
  const re = /^\s*-?\s*uses:\s*['"]?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[^@\s'"]+)?@([^\s'"#]+)['"]?/gm;
  for (const m of String(text).matchAll(re)) {
    const name = m[1];
    const ver = m[2].replace(/^v(?=\d)/, '');
    if (!ACTION_NAME.test(name) || !ver || ver.length > 64) continue;
    seen.set(`GitHub Actions:${name}@${ver}`, { ecosystem: 'GitHub Actions', name, version: ver, dev: true });
  }
  return [...seen.values()];
}

function readFromGitRef(root, gitRef, rel) {
  if (!gitRef) return null;
  try {
    return execFileSync('git', ['-C', root, 'show', `${gitRef}:${rel.replace(/\\/g, '/')}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function listWorkflowFilesFromGitRef(root, gitRef) {
  if (!gitRef) return null;
  try {
    const out = execFileSync('git', ['-C', root, 'ls-tree', '-r', '--name-only', gitRef, '.github/workflows'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return out.split(/\r?\n/).filter((f) => /\.ya?ml$/i.test(f));
  } catch {
    return null;
  }
}

/** Walk a repo's dependency manifests without touching secret files or node_modules. */
function extractRepoSbom(repoPath, repoName, gitRef = null) {
  const root = path.resolve(repoPath);
  const name = repoName || path.basename(root);
  const packages = new Map();
  const manifests = [];
  const readManifest = (rel) => (gitRef ? readFromGitRef(root, gitRef, rel) : readInside(root, rel));
  const addAll = (list, manifestRel) => {
    if (!list.length) return;
    manifests.push(manifestRel);
    for (const p of list) {
      const k = `${p.ecosystem}:${p.name}@${p.version}`;
      if (!packages.has(k)) packages.set(k, { ...p, repos: [name] });
      else if (!packages.get(k).repos.includes(name)) packages.get(k).repos.push(name);
    }
  };

  const pkgLock = readManifest('package-lock.json');
  if (pkgLock) addAll(parsePackageLock(pkgLock), 'package-lock.json');

  for (const rel of ['deno.json', 'deno.jsonc', 'deno.lock', 'supabase/functions/deno.json', 'supabase/functions/import_map.json']) {
    const txt = readManifest(rel);
    if (txt) addAll(parseDenoManifest(txt), rel);
  }

  for (const rel of ['requirements.txt', 'requirements-dev.txt']) {
    const txt = readManifest(rel);
    if (txt) addAll(parseRequirements(txt), rel);
  }

  if (gitRef) {
    for (const rel of listWorkflowFilesFromGitRef(root, gitRef) || []) {
      const txt = readFromGitRef(root, gitRef, rel);
      if (txt) addAll(parseWorkflowActions(txt), rel.replace(/\\/g, '/'));
    }
  } else {
    const wfDir = path.join(root, '.github', 'workflows');
    try {
      if (fs.lstatSync(wfDir).isDirectory()) {
        for (const f of fs.readdirSync(wfDir)) {
          if (!/\.ya?ml$/i.test(f)) continue;
          const rel = path.join('.github', 'workflows', f);
          const txt = readInside(root, rel);
          if (txt) addAll(parseWorkflowActions(txt), rel.replace(/\\/g, '/'));
        }
      }
    } catch { /* no workflows dir */ }
  }

  return { name, path: root, manifests, packages: [...packages.values()] };
}

function decodeEntities(input) {
  return String(input || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function stripHtml(input) {
  return decodeEntities(input).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function tagText(block, name) {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i').exec(block);
  return m ? stripHtml(m[1]) : '';
}

function parseFeedXml(xml, feed, cutoffMs) {
  const isAtom = feed.kind === 'atom';
  const blocks = String(xml).match(isAtom ? /<entry\b[\s\S]*?<\/entry>/gi : /<item\b[\s\S]*?<\/item>/gi) || [];
  const items = [];
  for (const block of blocks) {
    const title = tagText(block, 'title');
    if (!title) continue;
    const rawDate = isAtom
      ? (tagText(block, 'updated') || tagText(block, 'published'))
      : (tagText(block, 'pubDate') || tagText(block, 'dc:date'));
    const ts = Date.parse(rawDate);
    if (Number.isFinite(ts) && ts < cutoffMs) continue;
    const linkMatch = isAtom
      ? /<link\b[^>]*href="([^"]+)"[^>]*>/i.exec(block)
      : /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block);
    const url = linkMatch ? decodeEntities(linkMatch[1]).trim() : feed.url;
    const summary = (isAtom ? (tagText(block, 'summary') || tagText(block, 'content')) : tagText(block, 'description')).slice(0, 600);
    const id = tagText(block, 'id') || tagText(block, 'guid') || url || title;
    items.push({
      id: `feed:${feed.id}:${sha256(id).slice(0, 12)}`,
      source: feed.id,
      category: feed.category,
      alwaysSecurity: !!feed.alwaysSecurity,
      title,
      url,
      publishedAt: Number.isFinite(ts) ? new Date(ts).toISOString() : '',
      summary,
    });
  }
  return items;
}

function scoreAdvisorySeverity(v, kevSet, epssMap, devOnly) {
  if (/^MAL-/.test(String(v.id || ''))) return 'critical';
  const cves = [v.id, ...(v.aliases || [])].filter((a) => /^CVE-/i.test(String(a))).map((c) => c.toUpperCase());
  if (cves.some((c) => kevSet.has(c))) return 'critical';
  let sev = String((v.database_specific && v.database_specific.severity) || v.severity || 'medium').toLowerCase();
  if (sev === 'moderate') sev = 'medium';
  if (!SEV_RANK[sev]) sev = 'medium';
  if (sev === 'medium' && cves.some((c) => (epssMap[c] || 0) >= 0.1)) sev = 'high';
  if (devOnly) sev = ({ critical: 'high', high: 'medium', medium: 'low', low: 'low' })[sev] || 'low';
  return sev;
}

function filterLeadItems(items, stackTerms, securityTerms) {
  const stackRe = stackTerms.map((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'));
  const secRe = securityTerms.map((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  const kept = [];
  for (const item of items) {
    const text = `${item.title} ${item.summary || ''}`;
    const hasSecurity = item.alwaysSecurity || secRe.some((re) => re.test(text));
    if (!hasSecurity) continue;
    const matchedTerms = stackTerms.filter((t, i) => stackRe[i].test(text));
    if (!matchedTerms.length && !(item.category === 'ai-redteam' && item.alwaysSecurity)) continue;
    kept.push({ ...item, matchedTerms });
  }
  return kept;
}

async function httpGet(url, allowedHosts, opts = {}) {
  const u = assertAllowedUrl(url, allowedHosts);
  const res = await fetch(u, {
    method: opts.body ? 'POST' : 'GET',
    headers: { 'user-agent': 'autodev-vuln-radar/1.0', ...(opts.headers || {}) },
    body: opts.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeoutMs || TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`redirect refused (${res.status}) from ${u.host}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${u.host}`);
  return opts.raw ? res.text() : res.json();
}

function loadFixture(fixtureDir, name, raw = false) {
  const file = path.join(fixtureDir, name);
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  return raw ? text : JSON.parse(text);
}

async function queryOsv(packages, cfg, allowedHosts, fixtureDir) {
  const queryable = packages.filter((p) => p.ecosystem === 'npm' || p.ecosystem === 'PyPI' || p.ecosystem === 'GitHub Actions');
  if (!queryable.length) return { checked: 0, findings: [], skipped: true, error: null };
  let completed = 0;
  try {
    const findings = [];
    for (let i = 0; i < queryable.length; i += 100) {
      const batch = queryable.slice(i, i + 100);
      const body = JSON.stringify({
        queries: batch.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })),
      });
      const resp = fixtureDir
        ? loadFixture(fixtureDir, 'osv-batch.json')
        : await httpGet(cfg.apis.osv, allowedHosts, { body, headers: { 'content-type': 'application/json' } });
      completed += batch.length;
      const results = (resp && resp.results) || [];
      for (let j = 0; j < batch.length; j += 1) {
        const vulns = (results[j] && results[j].vulns) || [];
        for (const v of vulns) {
          const detail = fixtureDir
            ? (loadFixture(fixtureDir, `osv-${v.id}.json`) || v)
            : await httpGet(`${cfg.apis.osvVuln}${encodeURIComponent(v.id)}`, allowedHosts).catch(() => v);
          findings.push({
            id: `osv:${batch[j].ecosystem}:${batch[j].name}@${batch[j].version}:${v.id}`,
            vulnId: v.id,
            aliases: detail.aliases || [],
            ecosystem: batch[j].ecosystem,
            pkg: batch[j].name,
            version: batch[j].version,
            dev: batch[j].dev,
            repos: batch[j].repos,
            summary: String(detail.summary || v.summary || '').slice(0, 240),
            database_specific: detail.database_specific || {},
            source: 'osv',
          });
        }
      }
    }
    return { checked: completed, findings, error: null };
  } catch (e) {
    return { checked: completed, findings: [], error: e.message };
  }
}

async function fetchKev(cfg, allowedHosts, fixtureDir) {
  try {
    const data = fixtureDir
      ? loadFixture(fixtureDir, 'kev.json')
      : await httpGet(cfg.apis.kev, allowedHosts);
    const set = new Set(((data && data.vulnerabilities) || []).map((v) => String(v.cveID || '').toUpperCase()).filter(Boolean));
    return { set, error: null };
  } catch (e) {
    return { set: new Set(), error: e.message };
  }
}

async function fetchEpss(cves, cfg, allowedHosts, fixtureDir) {
  const unique = [...new Set(cves.map((c) => c.toUpperCase()))];
  if (!unique.length) return { map: {}, error: null };
  try {
    const map = {};
    if (fixtureDir) {
      const data = loadFixture(fixtureDir, 'epss.json');
      for (const row of (data && data.data) || []) map[String(row.cve).toUpperCase()] = Number(row.epss) || 0;
      return { map, error: null };
    }
    for (let i = 0; i < unique.length; i += 50) {
      const url = `${cfg.apis.epss}?cve=${encodeURIComponent(unique.slice(i, i + 50).join(','))}`;
      const data = await httpGet(url, allowedHosts);
      for (const row of (data && data.data) || []) map[String(row.cve).toUpperCase()] = Number(row.epss) || 0;
    }
    return { map, error: null };
  } catch (e) {
    return { map: {}, error: e.message };
  }
}

async function fetchNvdRecent(days, cfg, allowedHosts, fixtureDir, env) {
  try {
    const start = new Date(Date.now() - days * 86400000).toISOString().replace(/\.\d{3}Z$/, '.000Z');
    const end = new Date().toISOString().replace(/\.\d{3}Z$/, '.000Z');
    const headers = env.NVD_API_KEY ? { apiKey: env.NVD_API_KEY } : {};
    const data = fixtureDir
      ? loadFixture(fixtureDir, 'nvd.json')
      : await httpGet(`${cfg.apis.nvd}?pubStartDate=${encodeURIComponent(start)}&pubEndDate=${encodeURIComponent(end)}&resultsPerPage=100`, allowedHosts, { headers });
    const items = ((data && data.vulnerabilities) || []).map((wrap) => {
      const c = wrap.cve || {};
      const desc = ((c.descriptions || []).find((d) => d.lang === 'en') || (c.descriptions || [])[0] || {}).value || '';
      return {
        id: `nvd:${c.id}`,
        source: 'nvd',
        category: 'cve',
        alwaysSecurity: true,
        title: `${c.id}: ${desc.slice(0, 140)}`,
        url: `https://nvd.nist.gov/vuln/detail/${c.id}`,
        publishedAt: c.published || '',
        summary: desc.slice(0, 600),
      };
    }).filter((x) => x.id !== 'nvd:undefined');
    return { items, error: null, usedKey: !!env.NVD_API_KEY };
  } catch (e) {
    return { items: [], error: e.message, usedKey: !!env.NVD_API_KEY };
  }
}

async function fetchVulnCheckKev(cfg, allowedHosts, fixtureDir, env) {
  if (!fixtureDir && !env.VULNCHECK_API_KEY) {
    return { set: new Set(), skipped: true, error: null };
  }
  try {
    const headers = env.VULNCHECK_API_KEY ? { authorization: `Bearer ${env.VULNCHECK_API_KEY}` } : {};
    const data = fixtureDir
      ? loadFixture(fixtureDir, 'vulncheck-kev.json')
      : await httpGet(`${cfg.apis.vulncheckKev}?limit=100`, allowedHosts, { headers });
    const set = new Set();
    for (const row of (data && data.data) || []) {
      for (const cve of row.cve || []) set.add(String(cve).toUpperCase());
    }
    return { set, skipped: false, error: null };
  } catch (e) {
    return { set: new Set(), skipped: false, error: e.message };
  }
}

async function fetchGhsaRecent(days, cfg, allowedHosts, fixtureDir, env) {
  try {
    const cutoff = Date.now() - days * 86400000;
    const headers = { accept: 'application/vnd.github+json', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) };
    const data = fixtureDir
      ? loadFixture(fixtureDir, 'ghsa.json')
      : await httpGet(`${cfg.apis.ghsa}?per_page=50&type=reviewed`, allowedHosts, { headers });
    const items = (Array.isArray(data) ? data : []).filter((a) => {
      const ts = Date.parse(a.published_at || a.updated_at || '');
      return !Number.isFinite(ts) || ts >= cutoff;
    }).map((a) => ({
      id: `ghsa:${a.ghsa_id}`,
      source: 'ghsa',
      category: 'advisories',
      alwaysSecurity: true,
      title: `${a.ghsa_id}${a.cve_id ? ` (${a.cve_id})` : ''}: ${a.summary || ''}`,
      url: a.html_url || '',
      publishedAt: a.published_at || '',
      summary: String(a.description || a.summary || '').slice(0, 600),
      severity: String(a.severity || 'medium').toLowerCase(),
    }));
    return { items, error: null };
  } catch (e) {
    return { items: [], error: e.message };
  }
}

async function fetchHnLeads(days, cfg, allowedHosts, fixtureDir) {
  try {
    const sinceSec = Math.floor((Date.now() - days * 86400000) / 1000);
    const seen = new Map();
    if (fixtureDir) {
      const data = loadFixture(fixtureDir, 'hn.json');
      for (const h of (data && data.hits) || []) {
        if ((h.points || 0) < (cfg.hnMinPoints || 20)) continue;
        seen.set(String(h.objectID), {
          id: `hn:${h.objectID}`,
          source: 'hacker-news',
          category: 'community',
          alwaysSecurity: false,
          title: h.title || '',
          url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
          publishedAt: h.created_at || '',
          summary: '',
        });
      }
      return { items: [...seen.values()], error: null };
    }
    for (const q of cfg.hnQueries || []) {
      const url = `${cfg.apis.hn}?query=${encodeURIComponent(q)}&tags=story&numericFilters=${encodeURIComponent(`created_at_i>${sinceSec},points>=${cfg.hnMinPoints || 20}`)}&hitsPerPage=30`;
      const data = await httpGet(url, allowedHosts);
      for (const h of (data && data.hits) || []) {
        seen.set(String(h.objectID), {
          id: `hn:${h.objectID}`,
          source: 'hacker-news',
          category: 'community',
          alwaysSecurity: false,
          title: h.title || '',
          url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
          publishedAt: h.created_at || '',
          summary: '',
        });
      }
    }
    return { items: [...seen.values()], error: null };
  } catch (e) {
    return { items: [], error: e.message };
  }
}

function renderMarkdown(report) {
  const p = report.population;
  const lines = [
    `# Vulnerability Radar (${report.generatedAt.slice(0, 10)})`,
    '',
    `POPULATION: ${p.reposScanned} repo(s), ${p.manifestsParsed} manifest(s), ${p.packagesUnique} unique package(s), ${p.sourcesOk}/${p.sourcesTotal} source(s) ok (${p.sourcesFailed} failed, ${p.sourcesSkipped} skipped), ${p.depFindingsNew} new dep finding(s) (${p.depFindingsTotal} total), ${p.leadsNew} new intel lead(s) (${p.leadsTotal} total).`,
    '',
  ];
  if (report.depFindings.length) {
    lines.push('## Dependency findings', '', '| Severity | Package | Vuln | KEV | EPSS | Repos | New |', '|---|---|---|---|---|---|---|');
    for (const f of report.depFindings) {
      lines.push(`| ${f.severity} | ${f.ecosystem}:${f.pkg}@${f.version} | ${f.vulnId} | ${f.inKev ? 'YES' : 'no'} | ${f.epss != null ? f.epss.toFixed(3) : '-'} | ${f.repos.join(', ')} | ${f.isNew ? 'NEW' : 'seen'} |`);
    }
    lines.push('');
  }
  if (report.leads.length) {
    lines.push('## Threat & AI-security leads', '', '| New | Category | Source | Title | Matched |', '|---|---|---|---|---|');
    for (const l of report.leads.slice(0, 50)) {
      lines.push(`| ${l.isNew ? 'NEW' : 'seen'} | ${l.category} | ${l.source} | [${l.title.replace(/\|/g, '/')}](${l.url}) | ${(l.matchedTerms || []).join(', ')} |`);
    }
    lines.push('');
  }
  if (report.sourceErrors.length) {
    lines.push('## Source errors', '');
    for (const err of report.sourceErrors) lines.push(`- ${err.source}: ${err.error}`);
    lines.push('');
  }
  return lines.join('\n');
}

function resolveRepos(opts) {
  const repos = [];
  if (opts.repos && opts.repos.length) {
    for (const r of opts.repos) repos.push({ name: path.basename(path.resolve(r)), path: path.resolve(r) });
  }
  if (opts.targetsFile) {
    const t = readJson(path.resolve(opts.targetsFile), null);
    for (const entry of (t && t.targets) || []) {
      if (entry.kind === 'repo' && entry.path) repos.push({ name: entry.name || path.basename(entry.path), path: path.resolve(entry.path) });
    }
  }
  const seen = new Set();
  return repos.filter((r) => {
    const key = r.path.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function runRadar(opts = {}, env = process.env) {
  const cfg = loadSources(opts.configPath);
  const allowedHosts = allowedHostsFor(cfg);
  const days = opts.days || 7;
  const cutoffMs = Date.now() - days * 86400000;
  const outDir = path.resolve(opts.outDir || env.VULN_RADAR_HOME || path.join(os.homedir(), '.claude', 'autodev', 'reports', 'vuln-radar'));
  const stateFile = path.join(outDir, 'state.json');
  const prevState = readJson(stateFile, { schemaVersion: 1, seen: {} });

  const repos = resolveRepos(opts);
  const sboms = repos.map((r) => extractRepoSbom(r.path, r.name, opts.gitRef || null));
  const mergedPkgs = new Map();
  let manifestsParsed = 0;
  for (const s of sboms) {
    manifestsParsed += s.manifests.length;
    for (const p of s.packages) {
      const k = `${p.ecosystem}:${p.name}@${p.version}`;
      if (!mergedPkgs.has(k)) mergedPkgs.set(k, { ...p, repos: [...p.repos] });
      else {
        const cur = mergedPkgs.get(k);
        cur.dev = cur.dev && p.dev;
        for (const rn of p.repos) if (!cur.repos.includes(rn)) cur.repos.push(rn);
      }
    }
  }
  const packages = [...mergedPkgs.values()];
  // Free-text leads match curated stack terms only (exact OSV queries already cover all 1,000+ transitive packages;
  // adding transitive npm names like "which", "send", "fresh" into prose matching causes English-word false positives).
  const stackTerms = [...new Set([...(cfg.defaultStack || []), ...(opts.extraStack || [])])];
  const securityTerms = cfg.securityTerms || [];

  const sourceErrors = [];
  let sourcesOk = 0;
  let sourcesFailed = 0;
  let sourcesSkipped = 0;

  let depFindings = [];
  let rawLeads = [];
  let packagesQueried = 0;

  if (!opts.dryRun) {
    const fx = opts.fixtureDir ? path.resolve(opts.fixtureDir) : null;
    const [osvRes, kevRes, vcRes, nvdRes, ghsaRes, hnRes] = await Promise.all([
      queryOsv(packages, cfg, allowedHosts, fx),
      fetchKev(cfg, allowedHosts, fx),
      fetchVulnCheckKev(cfg, allowedHosts, fx, env),
      fetchNvdRecent(days, cfg, allowedHosts, fx, env),
      fetchGhsaRecent(days, cfg, allowedHosts, fx, env),
      fetchHnLeads(days, cfg, allowedHosts, fx),
    ]);
    packagesQueried = osvRes.checked || 0;

    const tally = (name, res) => {
      if (res.skipped) { sourcesSkipped += 1; return; }
      if (res.error) { sourcesFailed += 1; sourceErrors.push({ source: name, error: res.error }); return; }
      sourcesOk += 1;
    };
    tally('osv', osvRes);
    tally('cisa-kev', kevRes);
    tally('vulncheck-kev', vcRes);
    tally('nvd', nvdRes);
    tally('ghsa', ghsaRes);
    tally('hacker-news', hnRes);

    const combinedKev = new Set([...kevRes.set, ...vcRes.set]);
    const allCves = [];
    for (const f of osvRes.findings) {
      for (const a of [f.vulnId, ...(f.aliases || [])]) {
        if (/^CVE-/i.test(String(a))) allCves.push(String(a).toUpperCase());
      }
    }
    const epssRes = allCves.length ? await fetchEpss(allCves, cfg, allowedHosts, fx) : { map: {}, skipped: true, error: null };
    tally('epss', epssRes);

    const kevHealthy = !kevRes.error;
    depFindings = osvRes.findings.map((f) => {
      const cves = [f.vulnId, ...(f.aliases || [])].filter((a) => /^CVE-/i.test(String(a))).map((c) => c.toUpperCase());
      const prevSeen = prevState.seen[f.id];
      const inKev = kevHealthy ? cves.some((c) => combinedKev.has(c)) : Boolean(prevSeen && prevSeen.inKev);
      const effectiveKev = inKev ? new Set([...combinedKev, ...cves]) : combinedKev;
      const measuredEpss = cves.filter((c) => Object.prototype.hasOwnProperty.call(epssRes.map, c)).map((c) => epssRes.map[c]);
      const epss = measuredEpss.length ? Math.max(...measuredEpss) : null;
      const severity = scoreAdvisorySeverity({ id: f.vulnId, aliases: f.aliases, database_specific: f.database_specific }, effectiveKev, epssRes.map, f.dev);
      const isNew = !prevSeen || (inKev && !prevSeen.inKev);
      return {
        id: f.id,
        vulnId: f.vulnId,
        cves,
        ecosystem: f.ecosystem,
        pkg: f.pkg,
        version: f.version,
        dev: f.dev,
        repos: f.repos,
        severity,
        inKev,
        epss,
        summary: f.summary,
        isNew,
      };
    }).sort((a, b) => (SEV_RANK[b.severity] || 0) - (SEV_RANK[a.severity] || 0) || (b.epss || 0) - (a.epss || 0));

    rawLeads.push(...nvdRes.items, ...ghsaRes.items, ...hnRes.items);

    for (const feed of cfg.feeds || []) {
      try {
        const xml = fx
          ? loadFixture(fx, `feed-${feed.id}.xml`, true)
          : await httpGet(feed.url, allowedHosts, { raw: true });
        if (xml === null) { sourcesSkipped += 1; continue; }
        rawLeads.push(...parseFeedXml(xml, feed, cutoffMs));
        sourcesOk += 1;
      } catch (e) {
        sourcesFailed += 1;
        sourceErrors.push({ source: feed.id, error: e.message });
      }
    }
  }

  const leads = filterLeadItems(rawLeads, stackTerms, securityTerms).map((l) => ({
    ...l,
    isNew: !prevState.seen[l.id],
  }));

  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    dryRun: !!opts.dryRun,
    days,
    population: {
      reposScanned: repos.length,
      manifestsParsed,
      packagesUnique: packages.length,
      packagesQueried,
      sourcesTotal: sourcesOk + sourcesFailed + sourcesSkipped,
      sourcesOk,
      sourcesFailed,
      sourcesSkipped,
      depFindingsTotal: depFindings.length,
      depFindingsNew: depFindings.filter((f) => f.isNew).length,
      leadsTotal: leads.length,
      leadsNew: leads.filter((l) => l.isNew).length,
    },
    repos: sboms.map((s) => ({ name: s.name, manifests: s.manifests, packageCount: s.packages.length })),
    depFindings,
    leads,
    sourceErrors,
  };

  if (!opts.dryRun && sourcesOk > 0) {
    const nextSeen = { ...(prevState.seen || {}) };
    const nowIso = report.generatedAt;
    for (const f of depFindings) nextSeen[f.id] = { at: nowIso, severity: f.severity, inKev: f.inKev };
    for (const l of leads) nextSeen[l.id] = { at: nowIso, source: l.source };
    writeAtomic(stateFile, JSON.stringify({ schemaVersion: 1, updatedAt: nowIso, seen: nextSeen }, null, 2) + '\n');
    writeAtomic(path.join(outDir, 'latest.json'), JSON.stringify(report, null, 2) + '\n');
    writeAtomic(path.join(outDir, 'latest.md'), renderMarkdown(report));
    const pb = buildPlaybooks(report);
    writeAtomic(path.join(outDir, 'playbooks.json'), JSON.stringify(pb, null, 2) + '\n');
  }

  return report;
}

function parseArgs(argv) {
  const opts = { repos: [], days: 7, dryRun: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--repos') opts.repos.push(...String(argv[++i] || '').split(',').filter(Boolean));
    else if (a === '--targets') opts.targetsFile = argv[++i];
    else if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--config') opts.configPath = argv[++i];
    else if (a === '--fixture-dir') opts.fixtureDir = argv[++i];
    else if (a === '--git-ref') opts.gitRef = argv[++i];
    else if (a === '--days') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 90) throw new Error('--days must be an integer from 1 to 90');
      opts.days = n;
    } else {
      throw new Error(`unknown flag: ${a}`);
    }
  }
  return opts;
}

const HELP = `vuln-radar.js - daily zero-cost vulnerability and threat-intelligence radar

Usage:
  node vuln-radar.js [--repos path1,path2] [--targets targets.json] [--out-dir dir]
                     [--config sources.json] [--days N] [--git-ref ref]
                     [--dry-run] [--json] [--fixture-dir dir] [--help]

Optional env keys (read from env only, never logged):
  NVD_API_KEY, VULNCHECK_API_KEY, GITHUB_TOKEN`;

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`usage error: ${e.message}\n`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  try {
    const report = await runRadar(opts);
    const out = opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report);
    process.stdout.write(out);
    if (!opts.dryRun && report.population.sourcesOk === 0) process.exitCode = 1;
  } catch (e) {
    process.stderr.write(`vuln-radar failed: ${e.message}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  allowedHostsFor,
  assertAllowedUrl,
  extractRepoSbom,
  filterLeadItems,
  isPublicNpmPackage,
  loadSources,
  main,
  parseArgs,
  parseDenoManifest,
  parseFeedXml,
  parsePackageLock,
  parseRequirements,
  parseWorkflowActions,
  renderMarkdown,
  runRadar,
  scoreAdvisorySeverity,
};
