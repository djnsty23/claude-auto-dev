#!/usr/bin/env node
// Frozen acceptance set from the third adversarial round against the red-blue
// runner's outbound path: findings G1 to G13, with the reviewer's exact inputs.
// Each must be held or sent without its secret. JS and TS are read by the
// TypeScript parser, so this suite also pins that a missing parser holds every
// JS and TS file, that JSX, HTML-style comments and parse errors hold a file,
// and that a JSDoc block is redacted like any comment. An end-to-end run puts
// every case at its native path behind a fake provider and reads the wire.
// Secrets are assembled from parts at run time, so this file holds none.
// Run: node tooling/test-red-blue-round4.js   Exits 1 on any failure.
'use strict';
require('./red-blue-parser').useRepoParser();
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'red-blue-sweep.js');
const R = require(SCRIPT);
let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; process.stdout.write(`  ok   ${name}\n`); } else { fail += 1; process.stdout.write(`  FAIL ${name}\n       ${detail}\n`); }
};

const NL = String.fromCharCode(10);
const BT = String.fromCharCode(96);
const BS = String.fromCharCode(92);
const TAB = String.fromCharCode(9);
// One secret per case, so a wire hit names its case.
const human = (k) => ['Harbor', String(2000 + k), 'Lantern'].join('');
const HEX20 = '9f86d0' + '81884c' + '7d659a' + '2f';
const ALNLO = 'kq7xz2' + 'mv9p4t' + 'w3';
const LETTERS24 = 'KxQwZr' + 'TpLmNv' + 'BcYdHj' + 'FgSaWe';
// Hex that starts with a letter: the shape the third round leaked 200 of 200 as a quoted name.
const HEXA20 = 'af86d0' + '81884c' + '7d659a' + '2f';
const LETTERS12 = 'KxQwZr' + 'TpLmNv';
const PASSPH = 'Purple' + '-Monkey' + '-Dishwasher';
const DIGITS = '4111_1111' + '_1111_1111';
const LOWER2 = 'harbor' + '42';
const HOST10 = 'kq7xz2' + 'mv9p';
const HOST8 = 'qzkx' + 'vbnm';
const PATHSEG = 'summer' + '2024' + 'rocks';

// [id, file, text, secret]. The texts are the third round's inputs.
const CASES = [
  ['G1a', 'app/api/g1a/route.ts', `if (ok) /'/.test(s) && login('ops', '${human(1)}') && /'/.test(t);`, human(1)],
  ['G1b', 'app/api/g1b/route.ts', [`if (md) /${BT}/.test(md) && warn();`, `const help = ${BT}Staging admin password is ${human(2)}, rotate monthly${BT};`, `if (out) /${BT}/.test(out) && warn();`].join(NL), human(2)],
  ['G1c', 'app/api/g1c/route.ts', `while (i < n) /"/.test(a[i++]) ? q.push("${human(3)}") : /"/.test(b);`, human(3)],
  ['G2a', 'pages/api/og.js', [`import { ImageResponse } from '@vercel/og';`, `export default function handler() {`, `  return new ImageResponse(<div><p>Staging PIN ${human(4)}</p></div>);`, `}`].join(NL), human(4)],
  ['G2b', 'app/api/og/route.js', [`export function GET() {`, `  return new ImageResponse(`, `    <div>`, `      Ask ops for the admin password ${human(5)}`, `    </div></div>`, `  );`, `}`].join(NL), human(5)],
  ['G3a', 'supabase/migrations/20261211000001_v.sql', [`create or replace function public.vendor_call() returns text as $$`, `  // vendor portal login ops / ${human(6)}`, `  return plv8.execute('select 1')[0];`, `$$ language plv8;`].join(NL), human(6)],
  ['G3b', 'supabase/migrations/20261211000002_v.sql', [`create or replace function public.vendor_auth() returns text as $$`, `  return ${BT}Basic ops:${human(7)}${BT};`, `$$ language plv8;`].join(NL), human(7)],
  ['G3c', 'supabase/migrations/20261211000003_v.sql', [`create or replace function public.vendor_key() returns text as $$`, `  return "${HEXA20}";`, `$$ language plv8;`].join(NL), HEXA20],
  ['G3d', 'supabase/migrations/20261211000004_v.sql', [`create function f() returns int as $$`, `# vendor password ${human(8)}`, `return 1`, `$$ language plpython3u;`].join(NL), human(8)],
  ['G4a', 'supabase/migrations/20261211000005_c.sql', `select *-- staging admin password ${human(9)}${NL}from public.profiles;`, human(9)],
  ['G4b', 'supabase/migrations/20261211000006_c.sql', `select 1 +/* vault pass ${human(10)} */ 2;`, human(10)],
  ['G4c', 'supabase/migrations/20261211000007_c.sql', `update app_config set note =-- old value was ${human(11)}${NL}  null;`, human(11)],
  ['G5a', 'supabase/migrations/20261211000008_s.sql', `alter database postgres set app.cron_key to "${HEXA20}";`, HEXA20],
  ['G5b', 'supabase/migrations/20261211000009_s.sql', `alter role authenticator set app.hook_secret = "${ALNLO}";`, ALNLO],
  ['G6', 'supabase/migrations/20261211000010_n.sql', `insert into app_config (k, v) values ('pin', ${DIGITS});`, DIGITS.slice(4)],
  ['G7', 'app/api/g7/route.ts', `if (codes.has('${PASSPH}')) grant();`, PASSPH],
  ['G8', 'pages/api/x.cjs', `<!-- staging admin password ${human(12)}${NL}module.exports = (req, res) => res.end();`, human(12)],
  ['G8b', 'pages/api/y.cjs', `a${NL}<!--${human(13)}${NL}module.exports = (req, res) => res.end();`, human(13)],
  ['G9a', 'supabase/migrations/20261211000011_seed.sql', [`copy public.app_config (k, v) from stdin;`, `smtp_password${TAB}${human(14)}`, `${BS}.`, ``].join(NL), human(14)],
  ['G9b', 'supabase/migrations/20261211000012_seed.sql', [`${BS}set admin_pw ${human(15)}`, `select 1;`].join(NL), human(15)],
  // No end-of-data line, so only the COPY rule can hold it, and the value is a plain word.
  ['G9c', 'supabase/migrations/20261211000013_seed.sql', [`copy public.app_config (k, v) from stdin;`, `smtp_password${TAB}${'violet' + 'harbor'}`, ``].join(NL), 'violet' + 'harbor'],
  ['G10a','app/api/g10a/route.ts', `function allowed() { return ['${LOWER2}']; }`, LOWER2],
  ['G10b', 'app/api/g10b/route.ts', `function allowed() { return ['${PASSPH}x']; }`, `${PASSPH}x`],
  ['G11a', 'app/api/g11a/route.ts', `export async function GET() { return fetch('/hooks/:${LETTERS12}'); }`, LETTERS12],
  ['G11b', 'app/api/g11b/route.ts', `export async function GET() { return fetch('/hooks/[${LETTERS12}]'); }`, LETTERS12],
  ['G12a', 'app/api/g12a/route.ts', `export async function GET() { return fetch('https://${HOST10}.vendor.test/x'); }`, HOST10],
  ['G12b', 'app/api/g12b/route.ts', `export async function GET() { return fetch('https://${HOST8}.vendor.test/x'); }`, HOST8],
  ['jsdoc-js', 'app/api/doc/route.js', `/** @param {string} x ${human(16)} */${NL}export function GET(x) { return x; }`, human(16)],
  ['jsdoc-ts', 'app/api/doct/route.ts', `/** @param x ${human(17)} */${NL}export function GET(x: string) { return x; }`, human(17)],
  ['html-close', 'pages/api/z.cjs', `module.exports = 1;${NL}--> ${human(18)}${NL}`, human(18)],
];

// Unit: each case is held, or its secret is absent from the redacted text.
for (const [id, file, text, secret] of CASES) {
  const r = R.redactSource(file, text);
  check(`${id}: the secret is held or redacted (${file})`, !!r.held || (typeof r.text === 'string' && !r.text.includes(secret)), r.held ? '' : String(r.text).split(secret).join('<SECRET>').slice(0, 200));
}

// Which ones must be held, and why: a guess at a slash or a < is never made.
const heldAs = (file, text) => { const r = R.redactSource(file, text); return r.held ? `${r.held}:${r.reason}` : ''; };
check('JSX in a .js route is held', /^lexer:/.test(heldAs('pages/api/og.js', CASES[3][2])), heldAs('pages/api/og.js', CASES[3][2]));
check('<!-- before a name is held, though it parses', heldAs('pages/api/y.cjs', CASES[17][2]) === 'lexer:html comment', heldAs('pages/api/y.cjs', CASES[17][2]));
check('an unterminated string is held', /^lexer:/.test(heldAs('app/api/u/route.ts', `const a = 'abc${NL}export const b = 1;`)));
check('COPY FROM stdin data is held', /^lexer:/.test(heldAs('supabase/migrations/1_seed.sql', CASES[18][2])));
check('a psql meta-command is held', /^lexer:/.test(heldAs('supabase/migrations/2_seed.sql', CASES[19][2])));

// A regex after ) is a regex, and the strings around it are still literals.
const g1 = R.redactSource('app/api/g1a/route.ts', CASES[0][2]);
check('a regex after if() is read as a regex, the literal after it as a string', !g1.held && g1.text.includes("login('<str>', '<str>')") && g1.text.includes('/<re>/.test(s)'), String(g1.text));

// The parser leaves code readable: names, keywords and operators survive.
const code = R.redactSource('app/api/k/route.ts', `import { db } from '@/lib/db';${NL}export async function GET(req: Request) {${NL}  const q = new URL(req.url).searchParams.get('q');${NL}  return Response.json(await db.query("select * from t where a = '" + q + "'"));${NL}}`);
check('code survives the parser: names, keywords, operators and a known module path', !code.held && code.text.includes("searchParams.get('<str>')") && code.text.includes('await db.query("<str>" + q + "<str>")') && code.text.includes("from '@/lib/db'"), String(code.text));
check('line count is kept', !code.held && code.text.split(NL).length === 5);

// Exemptions in their weakest branch still redact: none of these is a plain lowercase word.
for (const [name, text, secret] of [
  ['an UPPER name in a key position', `const v = env['${'ADMIN'}_${'PASS'}_${'KEY'}'];`, `${'ADMIN'}_${'PASS'}_${'KEY'}`],
  ['a TitleCase header-like key', `const v = headers.get('${'Xk'}-${'Purple'}-${'Monkey'}');`, `${'Xk'}-${'Purple'}-${'Monkey'}`],
  ['a host label of random letters', `await fetch('https://${'xqzt'}${'vbnk'}.example.test/');`, `${'xqzt'}${'vbnk'}`],
  ['a route word of random letters', `await fetch('/api/${'qwrt'}${'zxcv'}${'bn'}');`, `${'qwrt'}${'zxcv'}${'bn'}`],
  ['an object key of random letters', `const o = { '${'mnbv'}${'cxzl'}${'kj'}': 1 };`, `${'mnbv'}${'cxzl'}${'kj'}`],
]) {
  const r = R.redactSource('app/api/e/route.ts', text);
  check(`exemption still redacts: ${name}`, !!r.held || !r.text.includes(secret), String(r.text));
}
for (const [name, text, kept] of [
  ['a plain lowercase key becomes a marker', "const v = headers.get('x-cron-key');", "headers.get('<str>')"],
  ['a vendor host and a version, the unknown segment masked', "await fetch('https://api.stripe.com/v1/charges');", "'https://api.stripe.com/v1/<seg>'"],
  ['a module name', "import { createClient } from '@supabase/supabase-js';", "'@supabase/supabase-js'"],
]) {
  const r = R.redactSource('app/api/e/route.ts', text);
  check(`exemption keeps: ${name}`, !r.held && r.text.includes(kept), String(r.text));
}

const shown = (p) => (typeof R.shownPath === 'function' ? R.shownPath(p) : 'no shownPath export');
// Residual of the lowercase-word exemption, on a seeded draw (mulberry32), so a run is repeatable.
// Bounds are the measured round-4 rates plus margin; the third round kept 100% of letters.
function mulberry32(a) { return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = mulberry32(20261211);
const draw = (n, abc) => { let w = ''; while (w.length < n) w += abc[Math.floor(rand() * abc.length)]; return w; };
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const ALNUM = 'abcdefghijkmnopqrstuvwxyz23456789';
const SHAPES = [
  ['host label', (w) => `await fetch('https://${w}.vendor.test/x');`],
  ['route segment', (w) => `await fetch('/api/${w}');`],
  ['key .get', (w) => `const v = headers.get('${w}');`],
  ['object key', (w) => `const o = { '${w}': 1 };`],
  ['member index', (w) => `const v = row['${w}'];`],
];
for (const [abcName, abc, len, bound] of [['letters', LOWER, 8, 0.4], ['letters', LOWER, 12, 0.2], ['letters', LOWER, 20, 0.08], ['alnum', ALNUM, 8, 0.1], ['alnum', ALNUM, 12, 0.05]]) {
  const N = 400;
  let kept = 0;
  for (let i = 0; i < N; i += 1) {
    const w = draw(len, abc);
    const [, make] = SHAPES[i % SHAPES.length];
    const r = R.redactSource('app/api/e/route.ts', make(w));
    if (!r.held && r.text.includes(w)) kept += 1;
  }
  check(`residual: random ${abcName}${len} in a key, host or route position is never kept (kept ${kept} of ${N}, round 4 allowed ${bound * 100}%)`, kept === 0, `${kept} of ${N}`);
}
// G13: the header shows a path segment only in a path-word shape. Expected values are literals.
check('G13: a path segment that is not a path word is shown as <seg>', shown(`app/api/hooks/${PATHSEG}/route.ts`) === 'app/api/hooks/<seg>/route.ts', shown(`app/api/hooks/${PATHSEG}/route.ts`));
check('G13: framework words, known parameters and groups are shown, other names masked', shown('app/(auth)/api/users/[id]/route.ts') === 'app/(auth)/api/users/[id]/route.ts' && shown('src/lib/supabaseAdmin.ts') === 'src/lib/<seg>.ts');

// No parser: every JS and TS file is held, SQL is still read. A fresh process, so nothing is cached.
const probe = `const R = require(${JSON.stringify(SCRIPT)}); process.stdout.write(JSON.stringify([R.redactSource('app/api/a/route.ts', 'export const a = 1;\\n'), R.redactSource('supabase/migrations/1_a.sql', 'select 1;\\n')]));`;
const np = spawnSync(process.execPath, ['-e', probe], { env: { ...process.env, RED_BLUE_TYPESCRIPT: path.join(os.tmpdir(), 'rb-no-such-parser', 'typescript.js') }, encoding: 'utf8', windowsHide: true });
let npOut = [];
try { npOut = JSON.parse(np.stdout); } catch { npOut = []; }
check('no parser: a TS file is held as lexer:no parser', npOut[0] && npOut[0].held === 'lexer' && npOut[0].reason === 'no parser', np.stdout.slice(0, 200) + np.stderr.slice(0, 200));
check('no parser: a SQL file is still read', npOut[1] && npOut[1].held === null, np.stdout.slice(0, 200));
const ts = typeof R.typescript === 'function' ? R.typescript() : null;
check('the parser loaded here is TypeScript 5 or later', !!ts && /^[5-9]\./.test(ts.version), ts ? ts.version : 'none');

// End to end: every case at its native path, a control route, one red run, the wire read.
async function e2e() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-round4-'));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
  for (const [, file, text] of CASES) put(file, `${text}${NL}`);
  put(`app/api/hooks/${PATHSEG}/route.ts`, `export async function GET() { return Response.json({ ok: true }); }${NL}`);
  put('app/api/control/route.ts', `export async function GET(req: Request) {${NL}  const id = new URL(req.url).searchParams.get('id');${NL}  return Response.redirect(id);${NL}}${NL}`);
  const bodies = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      bodies.push(b);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ content: [{ type: 'text', text: '[]' }], usage: { input_tokens: 10, output_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ provider: 'fake', providers: { fake: { kind: 'anthropic', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fake-1', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 } } }));
    fs.writeFileSync(path.join(home, 'targets.json'), JSON.stringify({ owners: [], targets: [{ name: 'r4', kind: 'repo', path: repo, include: ['app', 'pages', 'supabase'], proof: { kind: 'attested', at: new Date().toISOString() }, addedAt: new Date().toISOString() }] }));
    const red = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SCRIPT, 'red', 'r4', '--no-intel', '--no-deps', '--json'], { env: { ...process.env, RED_BLUE_HOME: home, FAKE_KEY: 'fake' + 'notreal' }, windowsHide: true });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('exit', (c) => resolve({ code: c, out, err }));
    });
    const wire = bodies.join(NL);
    check('e2e: red ran and called the provider once', red.code === 0 && bodies.length === 1, `exit ${red.code} calls ${bodies.length} ${red.err.slice(0, 200)}`);
    check('e2e: the control route reached the wire', wire.includes('=== app/api/<seg>/route.ts') && wire.includes('Response.redirect(id)'));
    const sentCases = (wire.match(/=== /g) || []).length - 2;
    check('e2e: at least 15 case files reached the wire, redacted, so 0 secrets is a claim about a payload', sentCases >= 15, `${sentCases} sent`);
    const onWire = CASES.filter(([, , , s]) => wire.includes(s) || (red.out + red.err).includes(s)).map(([id]) => id);
    check(`e2e: 0 of the ${CASES.length} round-3 secrets reached the wire or the output`, onWire.length === 0, onWire.join(', '));
    check('e2e G13: the path segment is not on the wire, its file is, as <seg>', !wire.includes(PATHSEG) && wire.includes('=== app/api/hooks/<seg>/route.ts'), wire.includes(PATHSEG) ? 'segment on the wire' : 'no <seg> header');
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

e2e().catch((e) => check('e2e ran', false, String(e && e.message))).finally(() => {
  process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
  process.exitCode = fail ? 1 : 0;
});
