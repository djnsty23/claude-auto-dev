#!/usr/bin/env node
// Frozen acceptance set from the fourth adversarial round against the red-blue
// runner's outbound path: findings H1 to H6. The word exemption is gone, so a
// passphrase of dictionary words in any key, host or route position must not
// reach a model, a secret directory must not leave through a file header or an
// import path, a non-SQL dollar body stays a string however its LANGUAGE is
// written, a SET value is a value in CREATE FUNCTION too, a static finding sends
// blue only its rule, path and line, and a .sql file in MySQL syntax is held.
// Expected texts are written by hand. Secrets are assembled from parts at run time.
// Run: node tooling/test-red-blue-round5.js   Exits 1 on any failure.
'use strict';
require('./red-blue-parser').useRepoParser();
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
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

// A diceware-style passphrase of plain lowercase words, the shape H2 kept 74 to 94% of the time.
const PASS3 = ['orbit', 'velvet', 'canyon'].join('-');
const PASS4U = ['maple', 'thunder', 'socket', 'violin'].join('_');
const DIR = ['gravel', 'tundra', 'lagoon'].join('-');
const DIRL = 'qzvbnkrt' + 'wplm';
const JSSECRET = 'vendor' + 'Portal' + 'Login' + '77';
const SQLWORD = ['amber', 'falcon', 'meadow'].join('_');
const MYSQL = 'smtp' + 'Relay' + 'Pass' + '2040';
const red = (file, text) => R.redactSource(file, text);
const leaks = (r, s) => !r.held && r.text.includes(s);

// H2: no position keeps a passphrase of words.
for (const [name, text] of [
  ['a Set.has key', `if (codes.has('${PASS3}')) grant();`],
  ['a headers.get key', `const v = headers.get('${PASS3}');`],
  ['an object key', `const o = { '${PASS3}': 1 };`],
  ['a member index', `const v = row['${PASS4U}'];`],
  ['a route segment', `await fetch('/api/${PASS3}');`],
  ['a host label', `await fetch('https://${PASS3}.vendor.example/x');`],
  ['a select list', `await db.from('t').select('${PASS4U}');`],
  ['an eq column', `await db.from('t').eq('${PASS4U}', 1);`],
  ['a template literal', `const u = ${BT}/hooks/${PASS3}/${'${'}id}${BT};`],
]) check(`H2: a passphrase in ${name} is redacted`, !leaks(red('app/api/e/route.ts', text), PASS3) && !leaks(red('app/api/e/route.ts', text), PASS4U), red('app/api/e/route.ts', text).text);
check('H2: a passphrase after ->> in SQL is redacted', !leaks(red('supabase/migrations/1_a.sql', `select data ->> '${PASS4U}' from t;`), PASS4U));
check('H2: a passphrase in current_setting is redacted', !leaks(red('supabase/migrations/1_a.sql', `select current_setting('${PASS4U}');`), PASS4U));
// What the model still reads in those positions, written out by hand.
check('H2: a key position shows a marker', red('app/api/e/route.ts', "const v = headers.get('x-cron-key');").text === "const v = headers.get('<str>');");
check('H2: a known route stays readable', red('app/api/e/route.ts', "await fetch('/api/users/[id]/posts');").text === "await fetch('/api/users/[id]/posts');");
check('H2: a vendor URL keeps known labels and masks the rest', red('app/api/e/route.ts', "await fetch('https://api.stripe.com/v1/charges');").text === "await fetch('https://api.stripe.com/v1/<seg>');");
check('H2: an unknown host label is masked', red('app/api/e/route.ts', `await fetch('https://${DIRL}.example.com/api');`).text === "await fetch('https://<host>.example.com/api');");

// H1: a secret directory leaves through no header and no specifier.
check('H1: shownPath masks a passphrase directory', R.shownPath(`app/api/${DIR}/route.ts`) === 'app/api/<seg>/route.ts', R.shownPath(`app/api/${DIR}/route.ts`));
check('H1: shownPath masks a random lowercase directory', R.shownPath(`lib/${DIRL}/client.ts`) === 'lib/<seg>/client.ts', R.shownPath(`lib/${DIRL}/client.ts`));
check('H1: shownPath masks an unknown file name and keeps its extension', R.shownPath('src/lib/supabaseAdmin.ts') === 'src/lib/<seg>.ts');
for (const [name, text, want] of [
  ['a relative import', `import { db } from './${DIR}/db';`, "import { db } from './<seg>/db';"],
  ['a parent import', `import { db } from '../../${DIRL}/lib/client';`, "import { db } from '../../<seg>/lib/client';"],
  ['an alias import', `import { db } from '@/${DIR}/server';`, "import { db } from '@/<seg>/server';"],
  ['a require', `const db = require('./${DIRL}/index.js');`, "const db = require('./<seg>/index.js');"],
  ['a dynamic import', `const m = await import('./${DIR}/handler');`, "const m = await import('./<seg>/handler');"],
  ['an export from', `export * from './${DIR}';`, "export * from './<seg>';"],
  ['an unknown package', `import x from '${DIRL}';`, "import x from '<pkg>';"],
  ['an unknown subpath of a known package', `import x from 'next/${DIR}';`, "import x from 'next/<seg>';"],
  ['a known package and builtin', "import { createClient } from '@supabase/supabase-js'; import fs from 'node:fs';", "import { createClient } from '@supabase/supabase-js'; import fs from 'node:fs';"],
]) {
  const r = red('app/api/e/route.ts', text);
  check(`H1: ${name} is shown as written by hand`, !r.held && r.text === want, r.held || r.text);
}

// H3: a dollar body is SQL only when LANGUAGE names bare sql or plpgsql, or a DO names none.
for (const [name, text] of [
  ['a ; inside a comment before LANGUAGE', `do $$ // ${JSSECRET}${NL}plv8.elog(1); $$ /* ; */ language plv8;`],
  ['a quoted language name', `do $$ // vendor portal login ${JSSECRET}${NL}plv8.execute(1); $$ language "plv8";`],
  ['a string language name', `do $$ // ${JSSECRET}${NL}$$ language 'plv8';`],
  ['a function in plv8 named before the body', `create function f() returns int language plv8 as $$ // ${JSSECRET}${NL}return 1; $$;`],
  ['two LANGUAGE clauses, one not sql', `create function f() returns int language sql as $$ select 1 -- ${JSSECRET}${NL}$$ language plv8;`],
  ['a function with no LANGUAGE', `create function f() returns int as $$ ${JSSECRET} $$;`],
]) check(`H3: ${name} keeps the body a string`, !leaks(red('supabase/migrations/1_a.sql', text), JSSECRET), red('supabase/migrations/1_a.sql', text).text);
// Round 6: every dollar body is opaque, whatever its language. The statement around it stays readable.
check('H3: a DO body in plpgsql is a string now', (() => { const r = red('supabase/migrations/1_a.sql', 'do $$ begin perform pg_sleep(0); end $$;'); return !r.held && r.text === 'do $<str>$$<str>$;'; })(), red('supabase/migrations/1_a.sql', 'do $$ begin perform pg_sleep(0); end $$;').text);
check('H3: a sql function body is a string and its header stays readable', (() => { const r = red('supabase/migrations/1_a.sql', 'create function f() returns int language sql security definer as $$ select count(*) from profiles $$;'); return !r.held && r.text === 'create function f() returns int language sql security definer as $<str>$$<str>$;'; })());

// H5: the value of SET in CREATE FUNCTION, and every value of a SET list.
for (const [name, text] of [
  ['a bare word in CREATE FUNCTION SET', `create function f() returns int set app.cron_key = ${SQLWORD} language sql as $$ select 1 $$;`],
  ['a quoted identifier in CREATE FUNCTION SET', `create function f() returns int set app.cron_key = "${SQLWORD}" language sql as $$ select 1 $$;`],
  ['SET TO in CREATE PROCEDURE', `create procedure p() set app.k to ${SQLWORD} language sql as $$ select 1 $$;`],
  ['the second value of a SET list', `set search_path = public, ${SQLWORD};`],
  ['SET LOCAL', `set local app.k = ${SQLWORD};`],
  ['a quoted value', `alter role r set app.k = '${SQLWORD}';`],
]) check(`H5: ${name} is redacted`, !leaks(red('supabase/migrations/1_a.sql', text), SQLWORD), red('supabase/migrations/1_a.sql', text).text);
check('H5: control, UPDATE ... SET keeps its column expression', red('supabase/migrations/1_a.sql', 'update profiles set role = role;').text === 'update profiles set role = role;');

// H6: a .sql file in MySQL syntax is held, never read as Postgres.
for (const [name, text] of [
  ['a line-leading # comment', `# smtp relay password ${MYSQL}${NL}select 1;`],
  ['a # comment after code', `select 1; # ${MYSQL}`],
  ['a backtick identifier', `select * from ${BT}${MYSQL}${BT};`],
  ['a /*! version comment', `/*!40101 SET NAMES ${MYSQL} */;`],
  ['a backslash-escaped quote', `insert into notes values ('it${BS}'s fine');${NL}insert into creds values ('ops', '${MYSQL}');${NL}-- don't edit`],
]) {
  const r = red('supabase/migrations/1_a.sql', text);
  check(`H6: ${name} holds the file`, !!r.held && !leaks(r, MYSQL), r.held || r.text);
}
check('H6: round 6, a regex backslash in a standard string holds the file', red('supabase/migrations/1_a.sql', 'alter table t add check (code ~ ' + "'^" + BS + 'd+' + '$' + "');").held === 'lexer');
check('H6: round 6, a # XOR holds the file', !!red('supabase/migrations/1_a.sql', 'select (flags # 3) = 1 from t;').held);
check('H6: control, a plpgsql directive is not a comment', !red('supabase/migrations/1_a.sql', 'create function f() returns int language plpgsql as $$\n#variable_conflict use_column\nbegin return 1; end $$;').held);
check('H6: round 6, a jsonb #> holds the file', !!red('supabase/migrations/1_a.sql', "select data #> '{a,b}' from t;").held);

// End to end: H1 headers and specifiers, and H4 a static finding's claim at blue.
async function e2e() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-round5-'));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
  const ROLE = ['cobalt', 'harbor', 'violet'].join('_');
  put(`app/api/${DIR}/route.ts`, `import { db } from '../../../lib/${DIRL}/client';${NL}export async function GET() { return Response.json(await db()); }${NL}`);
  put(`lib/${DIRL}/client.ts`, `export async function db() { return 1; }${NL}`);
  put('supabase/migrations/20261211000022_pol.sql', [`/* old: create policy tmp on public.t for insert to ${ROLE} with check (true); */`, 'create table public.t (id int);', 'alter table public.t enable row level security;', 'grant select on public.t to authenticated;', ''].join(NL));
  const bodies = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      bodies.push(b);
      const answer = /blue team/i.test(b) ? '{"verdict":"confirm","reason":"x"}' : '[]';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ content: [{ type: 'text', text: answer }], usage: { input_tokens: 10, output_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args, '--json'], { env: { ...process.env, RED_BLUE_HOME: home, FAKE_KEY: 'fake' + 'notreal' }, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => { let j = {}; try { j = JSON.parse(out); } catch { /* not json */ } resolve({ code, j, out, err }); });
  });
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ provider: 'fake', providers: { fake: { kind: 'anthropic', baseUrl: `http://127.0.0.1:${server.address().port}`, model: 'fake-1', keyEnv: 'FAKE_KEY', priceIn: 1, priceOut: 1 } } }));
    fs.writeFileSync(path.join(home, 'targets.json'), JSON.stringify({ owners: [], targets: [{ name: 'r5', kind: 'repo', path: repo, include: ['app', 'lib', 'supabase'], proof: { kind: 'attested', at: new Date().toISOString() }, addedAt: new Date().toISOString() }] }));
    const r = await run(['red', 'r5', '--no-intel', '--no-deps']);
    const wire = bodies.join(NL);
    check('e2e: red ran and called the provider once', r.code === 0 && bodies.length === 1, `exit ${r.code} calls ${bodies.length} ${r.err.slice(0, 200)}`);
    check('e2e H1: both files reached the wire under masked headers', wire.includes('=== app/api/<seg>/route.ts') && wire.includes('=== lib/<seg>/client.ts'));
    check('e2e H1: the specifier reached the wire masked', wire.includes("from '../../../lib/<seg>/client'"));
    // The local report names real paths for the operator; only the wire is checked.
    check('e2e H1: neither directory name is on the wire', ![DIR, DIRL].some((s) => wire.includes(s)));
    const st = (r.j.opened || []).find((f) => f.class === 'sql-policy-true');
    check('e2e H4: the static rule opened a finding to send to blue', !!st, JSON.stringify((r.j.opened || []).map((f) => f.class)));
    const before = bodies.length;
    const b = st ? await run(['blue', st.id]) : { code: null, out: '', err: '' };
    const blueBody = bodies.slice(before).join(NL);
    check('e2e H4: blue was called once for the static finding', !!st && b.code === 0 && bodies.length === before + 1, `exit ${b.code} ${b.err.slice(0, 200)}`);
    check('e2e H4: blue reads the rule and line, never the gate message', blueBody.includes('gate rule sql-policy-true fires at line'), blueBody.slice(0, 400));
    check('e2e H4: the role named only in a comment reaches neither model', !wire.includes(ROLE) && !blueBody.includes(ROLE));
  } finally {
    server.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

e2e().catch((e) => check('e2e ran', false, String(e && e.message))).finally(() => {
  process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
  process.exitCode = fail ? 1 : 0;
});
