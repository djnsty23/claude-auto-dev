#!/usr/bin/env node
// Hermetic unit and CLI tests for plugins/autodev-core/scripts/vuln-radar.js.
// Run: node tooling/test-vuln-radar.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'vuln-radar.js');
const DEFAULT_SOURCES = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'vuln-radar-sources.json');
const R = require(SCRIPT);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vuln-radar-test-'));
let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; }
  else { fail += 1; process.stdout.write(`  FAIL ${name}${detail ? `\n       ${String(detail).slice(0, 500)}` : ''}\n`); }
}

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
};

const cli = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], {
  encoding: 'utf8',
  env: { ...process.env, ...env },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
  maxBuffer: 16 * 1024 * 1024,
});

try {
  // 1. Default registry breadth and egress checks
  const cfg = R.loadSources(DEFAULT_SOURCES);
  const hosts = R.allowedHostsFor(cfg);
  const cats = new Set(cfg.feeds.map((f) => f.category));
  check('registry loads with >= 10 feeds across exploits, advisories, runtime, web-research, stack, ai-redteam',
    cfg.feeds.length >= 10 && ['exploits', 'advisories', 'runtime', 'web-research', 'stack', 'ai-redteam'].every((c) => cats.has(c)),
    `feeds=${cfg.feeds.length} cats=${[...cats].join(',')}`);
  check('registry declares all 8 API endpoints (osv, osvVuln, kev, epss, nvd, vulncheckKev, ghsa, hn)',
    ['osv', 'osvVuln', 'kev', 'epss', 'nvd', 'vulncheckKev', 'ghsa', 'hn'].every((k) => typeof cfg.apis[k] === 'string' && cfg.apis[k].startsWith('https://')));

  const refusedUrl = (u) => { try { R.assertAllowedUrl(u, hosts); return false; } catch { return true; } };
  check('egress allows configured https hosts and loopback http',
    !refusedUrl('https://api.osv.dev/v1/querybatch') && !refusedUrl('https://api.vulncheck.com/v3/index/vulncheck-kev') && !refusedUrl('http://127.0.0.1:9999/test'));
  const credUrl = ['https://', 'u', ':', 'p', '@api.osv.dev/v1/querybatch'].join('');
  check('egress refuses unlisted https host, plain http public host, and credential URL',
    refusedUrl('https://evil.example/feed') && refusedUrl('http://api.osv.dev/v1/querybatch') && refusedUrl(credUrl));

  // 2. Multi-ecosystem manifest extraction and private-package filtering
  const repo = path.join(tmp, 'sample-repo');
  write(path.join(repo, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { name: 'internal-app' },
      'node_modules/next': { version: '15.1.0', resolved: 'https://registry.npmjs.org/next/-/next-15.1.0.tgz' },
      'node_modules/which': { version: '4.0.0', resolved: 'https://registry.npmjs.org/which/-/which-4.0.0.tgz' },
      'node_modules/@acme/private-billing': { version: '1.0.0', resolved: 'https://registry.npmjs.org/@acme/private-billing/-/x.tgz' },
      'node_modules/internal-mirror': { version: '2.0.0', resolved: 'https://npm.internal.example/internal-mirror.tgz' },
      'node_modules/vitest': { version: '3.0.0', dev: true, resolved: 'https://registry.npmjs.org/vitest/-/vitest-3.0.0.tgz' },
    },
  }));
  write(path.join(repo, 'supabase', 'functions', 'deno.json'), JSON.stringify({
    imports: { zod: 'npm:zod@3.24.1', privateThing: 'npm:@secretorg/foo@1.0.0' },
  }));
  write(path.join(repo, 'requirements.txt'), '# comment\nrequests==2.32.3\n-r other.txt\nfastapi[standard]==0.115.0\n');
  write(path.join(repo, '.github', 'workflows', 'ci.yml'), 'steps:\n  - uses: actions/checkout@v4\n  - uses: actions/setup-node@v4.1.0\n');

  const sbom = R.extractRepoSbom(repo, 'sample-repo');
  const keys = new Set(sbom.packages.map((p) => `${p.ecosystem}:${p.name}@${p.version}`));
  check('SBOM extracts npm, deno npm:, PyPI, and GitHub Actions while excluding private scopes and non-registry packages',
    sbom.manifests.length === 4 &&
    keys.has('npm:next@15.1.0') &&
    keys.has('npm:vitest@3.0.0') &&
    keys.has('npm:zod@3.24.1') &&
    keys.has('PyPI:requests@2.32.3') &&
    keys.has('PyPI:fastapi@0.115.0') &&
    keys.has('GitHub Actions:actions/checkout@4') &&
    !keys.has('npm:@acme/private-billing@1.0.0') &&
    !keys.has('npm:internal-mirror@2.0.0') &&
    !keys.has('npm:@secretorg/foo@1.0.0'),
    `manifests=${sbom.manifests.join(',')} keys=${[...keys].join(',')}`);

  const v1 = R.parsePackageLock(JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      lodash: {
        version: '4.17.21',
        resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz',
        dependencies: {
          minimist: { version: '1.2.8', resolved: 'https://registry.npmjs.org/minimist/-/minimist-1.2.8.tgz' },
        },
      },
    },
  }));
  check('parsePackageLock handles lockfileVersion 1 nested dependencies',
    v1.length === 2 && v1.some((p) => p.name === 'lodash') && v1.some((p) => p.name === 'minimist'),
    JSON.stringify(v1));

  // git-ref SBOM extraction: reads committed ref instead of stale working-tree file
  const gitRepo = path.join(tmp, 'git-ref-repo');
  write(path.join(gitRepo, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: { 'node_modules/next': { version: '16.4.5', resolved: 'https://registry.npmjs.org/next/-/next-16.4.5.tgz' } },
  }));
  write(path.join(gitRepo, '.github', 'workflows', 'ci.yml'), 'steps:\n  - uses: actions/checkout@v4\n');
  const g = (...a) => spawnSync('git', ['-C', gitRepo, ...a], { encoding: 'utf8', windowsHide: true });
  g('init');
  g('config', 'user.email', 'test@example.invalid');
  g('config', 'user.name', 'Test');
  g('add', 'package-lock.json', '.github/workflows/ci.yml');
  g('commit', '-m', 'init');
  // Overwrite working tree with an older version; --git-ref HEAD must still read 16.4.5
  write(path.join(gitRepo, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages: { 'node_modules/next': { version: '16.3.8', resolved: 'https://registry.npmjs.org/next/-/next-16.3.8.tgz' } },
  }));
  const refSbom = R.extractRepoSbom(gitRepo, 'git-ref-repo', 'HEAD');
  check('extractRepoSbom with gitRef reads committed ref and workflows instead of stale working tree',
    refSbom.packages.some((p) => p.name === 'next' && p.version === '16.4.5') &&
    !refSbom.packages.some((p) => p.name === 'next' && p.version === '16.3.8') &&
    refSbom.packages.some((p) => p.ecosystem === 'GitHub Actions' && p.name === 'actions/checkout'),
    JSON.stringify(refSbom.packages));
  const dryRef = cli(['--repos', gitRepo, '--git-ref', 'HEAD', '--dry-run', '--json']);
  check('--git-ref CLI flag parses and exits 0', dryRef.status === 0 && JSON.parse(dryRef.stdout).population.packagesUnique === 2, dryRef.stderr);

  // 3. Severity scoring (MAL, KEV, EPSS lift, devOnly drop)
  const kev = new Set(['CVE-2026-1111']);
  const epss = { 'CVE-2026-2222': 0.25, 'CVE-2026-3333': 0.01 };
  check('severity: MAL- and KEV become critical, EPSS >= 0.1 lifts medium to high, devOnly lowers one tier',
    R.scoreAdvisorySeverity({ id: 'MAL-2026-9' }, kev, epss, false) === 'critical' &&
    R.scoreAdvisorySeverity({ id: 'GHSA-1', aliases: ['CVE-2026-1111'], database_specific: { severity: 'LOW' } }, kev, epss, false) === 'critical' &&
    R.scoreAdvisorySeverity({ id: 'GHSA-2', aliases: ['CVE-2026-2222'], database_specific: { severity: 'MODERATE' } }, kev, epss, false) === 'high' &&
    R.scoreAdvisorySeverity({ id: 'GHSA-3', aliases: ['CVE-2026-3333'], database_specific: { severity: 'HIGH' } }, kev, epss, true) === 'medium');

  // 4. Feed XML parsing and lead filtering
  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 40 * 86400000).toISOString();
  const atom = `<?xml version="1.0"?><feed>
    <entry><id>e1</id><title>CVE-2026-9999 Next.js auth bypass</title><updated>${nowIso}</updated><link href="https://example.test/1"/><summary>Critical Next.js issue</summary></entry>
    <entry><id>e2</id><title>Old release</title><updated>${oldIso}</updated><link href="https://example.test/2"/><summary>Old</summary></entry>
  </feed>`;
  const parsedAtom = R.parseFeedXml(atom, { id: 'nextjs-releases', kind: 'atom', category: 'stack', alwaysSecurity: false, url: 'https://example.test' }, Date.now() - 7 * 86400000);
  check('parseFeedXml keeps recent entry and filters old entry', parsedAtom.length === 1 && parsedAtom[0].title.includes('CVE-2026-9999'));

  const filtered = R.filterLeadItems([
    ...parsedAtom,
    { id: 'n1', source: 'hn', category: 'community', alwaysSecurity: false, title: 'My cat photos', summary: '', url: 'https://example.test/cat' },
    { id: 'ai1', source: 'embrace-the-red', category: 'ai-redteam', alwaysSecurity: true, title: 'Indirect prompt injection in markdown', summary: '', url: 'https://example.test/ai' },
  ], ['next.js', 'supabase'], ['cve-', 'prompt injection']);
  check('filterLeadItems keeps security+stack and ai-redteam and drops non-security noise',
    filtered.length === 2 && filtered.some((x) => x.id === parsedAtom[0].id) && filtered.some((x) => x.id === 'ai1'),
    JSON.stringify(filtered.map((x) => x.id)));

  // 5. Hermetic CLI end-to-end run with fixtures + state dedup + KEV escalation + zero key leakage
  const fx = path.join(tmp, 'fixtures');
  const outDir = path.join(tmp, 'radar-out');
  const fakeNvd = `nvdkey_${crypto.randomBytes(8).toString('hex')}`;
  const fakeVc = `vckey_${crypto.randomBytes(8).toString('hex')}`;
  write(path.join(fx, 'osv-batch.json'), JSON.stringify({
    results: [
      { vulns: [{ id: 'GHSA-next-0001' }] },
      {},
      {},
      {},
      {},
    ],
  }));
  write(path.join(fx, 'osv-GHSA-next-0001.json'), JSON.stringify({
    id: 'GHSA-next-0001',
    aliases: ['CVE-2026-4444'],
    summary: 'Middleware bypass in next',
    database_specific: { severity: 'MODERATE' },
  }));
  write(path.join(fx, 'kev.json'), JSON.stringify({ vulnerabilities: [] }));
  write(path.join(fx, 'vulncheck-kev.json'), JSON.stringify({ data: [] }));
  write(path.join(fx, 'epss.json'), JSON.stringify({ data: [{ cve: 'CVE-2026-4444', epss: '0.45' }] }));
  write(path.join(fx, 'nvd.json'), JSON.stringify({
    vulnerabilities: [
      { cve: { id: 'CVE-2026-5555', published: nowIso, descriptions: [{ lang: 'en', value: 'Supabase Postgres RLS bypass vulnerability' }] } },
      { cve: { id: 'CVE-2026-5556', published: nowIso, descriptions: [{ lang: 'en', value: 'Unrelated WordPress plugin which can send fresh bytes' }] } },
    ],
  }));
  write(path.join(fx, 'ghsa.json'), JSON.stringify([
    { ghsa_id: 'GHSA-deno-1', cve_id: 'CVE-2026-6666', summary: 'Deno permission escape', html_url: 'https://github.com/advisories/GHSA-deno-1', published_at: nowIso, severity: 'high' },
  ]));
  write(path.join(fx, 'hn.json'), JSON.stringify({
    hits: [
      { objectID: '101', title: 'New prompt injection exploit against chatbots', url: 'https://example.test/hn1', points: 90, created_at: nowIso },
      { objectID: '102', title: 'Low-points post', url: 'https://example.test/hn2', points: 5, created_at: nowIso },
    ],
  }));
  write(path.join(fx, 'feed-embrace-the-red.xml'), `<?xml version="1.0"?><rss><channel><item><guid>etr-1</guid><title>Markdown exfiltration in AI agents</title><link>https://example.test/etr1</link><pubDate>${new Date().toUTCString()}</pubDate><description>Prompt injection details</description></item></channel></rss>`);

  const r1 = cli(['--repos', repo, '--out-dir', outDir, '--fixture-dir', fx, '--json'], { NVD_API_KEY: fakeNvd, VULNCHECK_API_KEY: fakeVc });
  const j1 = (() => { try { return JSON.parse(r1.stdout); } catch { return null; } })();
  check('CLI run 1 succeeds with population counts, EPSS-lifted dep finding, and high-precision leads (no stopword WordPress noise)',
    r1.status === 0 && j1 && j1.population.reposScanned === 1 && j1.population.manifestsParsed === 4 &&
    j1.population.depFindingsNew === 1 && j1.depFindings[0].severity === 'high' &&
    j1.population.leadsNew === 4 && !j1.leads.some((l) => l.id === 'nvd:CVE-2026-5556') &&
    fs.existsSync(path.join(outDir, 'latest.md')) && fs.existsSync(path.join(outDir, 'state.json')) &&
    fs.existsSync(path.join(outDir, 'playbooks.json')),
    `exit=${r1.status} err=${r1.stderr} pop=${JSON.stringify(j1 && j1.population)} leads=${JSON.stringify(j1 && j1.leads.map((l) => l.id))}`);

  const pbWritten = JSON.parse(fs.readFileSync(path.join(outDir, 'playbooks.json'), 'utf8'));
  check('CLI run 1 emits playbooks.json with baseline and live radar leads',
    pbWritten && pbWritten.schemaVersion === 1 && pbWritten.baselineCount > 0 && pbWritten.liveCount === 4,
    JSON.stringify({ base: pbWritten && pbWritten.baselineCount, live: pbWritten && pbWritten.liveCount }));

  const allWritten = r1.stdout + r1.stderr + fs.readFileSync(path.join(outDir, 'latest.json'), 'utf8') + fs.readFileSync(path.join(outDir, 'latest.md'), 'utf8') + fs.readFileSync(path.join(outDir, 'state.json'), 'utf8') + fs.readFileSync(path.join(outDir, 'playbooks.json'), 'utf8');
  check('secrets never appear in stdout, stderr, reports, playbooks, or state', !allWritten.includes(fakeNvd) && !allWritten.includes(fakeVc));

  // Run 2 with same fixtures: everything should be marked seen (0 new)
  const r2 = cli(['--repos', repo, '--out-dir', outDir, '--fixture-dir', fx, '--json']);
  const j2 = JSON.parse(r2.stdout);
  check('CLI run 2 deduplicates previously seen findings and leads',
    r2.status === 0 && j2.population.depFindingsNew === 0 && j2.population.leadsNew === 0,
    JSON.stringify(j2.population));

  // Run 3: CVE-2026-4444 enters VulnCheck KEV -> escalates to critical and re-flags as NEW
  write(path.join(fx, 'vulncheck-kev.json'), JSON.stringify({ data: [{ cve: ['CVE-2026-4444'] }] }));
  const r3 = cli(['--repos', repo, '--out-dir', outDir, '--fixture-dir', fx, '--json']);
  const j3 = JSON.parse(r3.stdout);
  check('CLI run 3 re-flags finding as NEW and critical when CVE enters VulnCheck KEV',
    r3.status === 0 && j3.population.depFindingsNew === 1 && j3.depFindings[0].inKev === true && j3.depFindings[0].severity === 'critical',
    JSON.stringify(j3.depFindings[0]));

  // 6. Dry-run and CLI exit codes
  const dryOut = path.join(tmp, 'dry-out');
  const rDry = cli(['--repos', repo, '--out-dir', dryOut, '--dry-run']);
  check('--dry-run exits 0, prints POPULATION, and writes no state files',
    rDry.status === 0 && /POPULATION: 1 repo\(s\), 4 manifest\(s\)/.test(rDry.stdout) && !fs.existsSync(path.join(dryOut, 'state.json')) && !fs.existsSync(path.join(dryOut, 'playbooks.json')),
    rDry.stdout.slice(0, 300));

  const rBad = cli(['--days', '0']);
  check('invalid flag exits 2', rBad.status === 2, `status=${rBad.status}`);

  const badCfg = path.join(tmp, 'bad-sources.json');
  write(badCfg, JSON.stringify({
    apis: { osv: 'http://127.0.0.1:1/x', osvVuln: 'http://127.0.0.1:1/v/', kev: 'http://127.0.0.1:1/k', epss: 'http://127.0.0.1:1/e', nvd: 'http://127.0.0.1:1/n', vulncheckKev: 'http://127.0.0.1:1/vc', ghsa: 'http://127.0.0.1:1/g', hn: 'http://127.0.0.1:1/h' },
    hnQueries: ['CVE'],
    feeds: [],
  }));
  const rAllFail = cli(['--repos', repo, '--out-dir', dryOut, '--config', badCfg]);
  check('total source failure exits 1 instead of silently passing', rAllFail.status === 1, `status=${rAllFail.status}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
process.exitCode = fail ? 1 : 0;
