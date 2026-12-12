#!/usr/bin/env node
// Frozen acceptance set from the fifth adversarial round against the red-blue
// runner's outbound path: findings I1 to I5. Round 6 stops reading SQL dialects
// by heuristics: every dollar-quoted body is opaque whatever its language, a
// double-quoted run is never shown, any MySQL marker, E'' string or backslash
// holds the file, and a list of 8 or more numbers (a key spelled as bytes or
// char codes) holds the file in JS, TS and SQL. Expected texts are written by
// hand. Secrets are assembled from parts at run time, so this file holds none.
// Run: node tooling/test-red-blue-round6.js   Exits 1 on any failure.
'use strict';
require('./red-blue-parser').useRepoParser();
const path = require('path');
const SCRIPT = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'red-blue-sweep.js');
const R = require(SCRIPT);
let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; process.stdout.write(`  ok   ${name}\n`); } else { fail += 1; process.stdout.write(`  FAIL ${name}\n       ${detail}\n`); }
};
const NL = String.fromCharCode(10);
const BS = String.fromCharCode(92);
const SQL = 'supabase/migrations/1_a.sql';
const PP = ['copper', 'willow', 'garnet'].join('_');
const PP4 = ['lantern', 'meadow', 'quartz', 'harbor'].join(' ');
const red = (file, text) => R.redactSource(file, text);
const safe = (r, s) => !!r.held || !r.text.includes(s);
const why = (r) => (r.held ? `held ${r.reason}` : r.text);

// I1: a double-quoted run is a string in MySQL and a name in Postgres; it is never shown.
{
  const r = red(SQL, `insert into settings values ("smtp_pass", "${PP}");`);
  check('I1: a double-quoted value is redacted', safe(r, PP), why(r));
  check('I1: the statement around it is shown as written by hand', r.text === 'insert into settings values ("<str>", "<str>");', why(r));
}

// I2 and I3: no dollar body is read as code, whatever follows it or whatever it starts with.
for (const [name, text, secret] of [
  ['an E-string after the body naming sql', ['create function f() returns int as $$', `  // relay login ops ${PP4}`, '  return 1;', `$$ set app.note = E'x${BS}' language sql; ' language plv8;`].join(NL), PP4],
  ['a plv8 body with a double-quoted string', ['create function f() returns text language plv8 as $$', `  var k = "${PP}";`, '  return k;', '$$;'].join(NL), PP],
  ['SET after begin in a DO body', `do $$ begin set local app.relay_key = ${PP}; end $$;`, PP],
  ['SET after then in a plpgsql body', `create function f() returns void language plpgsql as $$ begin if true then set app.k = ${PP}; end if; end $$;`, PP],
  ['SET after declare and begin', `do $$ declare x int; begin set app.k = ${PP}; end $$;`, PP],
  ['ALTER after begin', `do $$ begin alter role r set app.k = ${PP}; end $$;`, PP],
  ['a tagged dollar body', `do $fn$ begin perform '${PP}'; end $fn$;`, PP],
]) {
  const r = red(SQL, text);
  check(`I2/I3: ${name} is not shown`, safe(r, secret), why(r));
}
check('I2: a function header stays readable around its body', red(SQL, 'create function f() returns int language plpgsql security definer set search_path = public as $$ begin return 1; end $$;').text === "create function f() returns int language plpgsql security definer set search_path = public as $<str>$$<str>$;");

// I5 and the dialect holds: any MySQL marker, E'' string or backslash holds the file.
for (const [name, text] of [
  ['# after an operand', `insert into t values (1, 2) # relay login ops ${PP}${NL}select 1;`],
  ['# after ; with no space', `select 1; #relay login ops ${PP}${NL}select 2;`],
  ['# spelled like a plpgsql directive', `#variable_conflict relay login ops ${PP}${NL}select 1;`],
  ['an E-string', `select E'${PP}';`],
  ['a backslash in a standard string', `select 'a${BS}d${PP}';`],
  ['a backtick', `select 1 from ${String.fromCharCode(96)}${PP}${String.fromCharCode(96)};`],
]) {
  const r = red(SQL, text);
  check(`I5: ${name} holds the file`, r.held === 'lexer', why(r));
}

// I4, round 7: every number is <num>, so a key spelled as bytes or char codes never reaches the text.
const codes = (n) => Array.from({ length: n }, (_, k) => 97 + ((k * 7) % 26));
const hex = (n) => codes(n).map((c) => `0x${c.toString(16)}`);
for (const [name, file, text] of [
  ['Buffer.from of hex bytes', 'app/api/a/route.ts', `const key = Buffer.from([${hex(16).join(', ')}]);`],
  ['a Uint8Array of decimal bytes', 'app/api/b/route.ts', `const key = new Uint8Array([${codes(16).join(', ')}]);`],
  ['String.fromCharCode arguments', 'app/api/c/route.js', `const k = String.fromCharCode(${codes(12).join(', ')});`],
  ['an array with names between the numbers', 'app/api/d/route.ts', `const k = [${codes(8).join(', a, ')}];`],
  ['a SQL array of codes', SQL, `select array[${codes(12).join(', ')}];`],
  ['a SQL chr() chain', SQL, `select ${codes(10).map((c) => `chr(${c})`).join(' || ')};`],
]) {
  const r = red(file, text);
  check(`I4: ${name} sends no digit`, !r.held && r.text.includes('<num>') && !/(?<![A-Za-z0-9_$])[0-9]/.test(r.text), why(r));
}
check('I4: seven numbers in a list are <num> too', (() => { const r = red('app/api/e/route.ts', 'const sizes = [1, 2, 4, 8, 16, 32, 64];'); return !r.held && r.text === 'const sizes = [<num>, <num>, <num>, <num>, <num>, <num>, <num>];'; })());
check('I4: control, seven numbers in a SQL list are code', !red(SQL, 'select * from t where n in (1, 2, 3, 4, 5, 6, 7);').held);

process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
process.exitCode = fail ? 1 : 0;
