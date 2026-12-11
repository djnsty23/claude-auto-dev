#!/usr/bin/env node
// Frozen acceptance set from the sixth adversarial round against the red-blue
// runner's outbound path: findings J1 to J6. Round 7 stops counting number runs:
// every numeric literal in JS, TS and SQL goes out as <num>, whatever its size or
// base. Four tokenizer cases hold the whole file instead of being parsed: a $ that
// opens no tag the lexer reads, any non-ASCII character outside strings, comments
// and bodies, a # anywhere in code, and a backslash in a double-quoted run.
// Expected texts are written by hand. Secrets are assembled from parts at run
// time, so this file holds none.
// Run: node tooling/test-red-blue-round7.js   Exits 1 on any failure.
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
const NBSP = String.fromCharCode(160);
const D = '$';
const SQL = 'supabase/migrations/1_a.sql';
const PP = ['copper', 'willow', 'garnet'].join('_');
const red = (file, text) => R.redactSource(file, text);
const why = (r) => (r.held ? `held ${r.reason}` : r.text);
const held = (r, reason) => r.held === 'lexer' && r.reason === reason;
// A digit that is not part of a name: what a key spelled as numbers would need to reach the text.
const bareDigit = (t) => /(?<![A-Za-z0-9_$])[0-9]/.test(t);
const KEY = Array.from({ length: 16 }, (_, k) => 97 + ((k * 11) % 26));

// J2 and J3: every number is <num>, in every shape and base.
for (const [name, file, text] of [
  ['a top-level select list', SQL, `select ${KEY.join(', ')};`],
  ['one value per row', SQL, `insert into k values ${KEY.map((b) => `(${b})`).join(', ')};`],
  ['chr() split across statements', SQL, KEY.map((b) => `select chr(${b});`).join(NL)],
  ['a quoted chr', SQL, `select ${KEY.map((b) => `"chr"(${b})`).join(' || ')};`],
  ['exponent and decimal forms', SQL, `select 1e3, 2.5, .75, 0x1f;`],
  ['fromCharCode per character', 'app/api/a/route.ts', `const k = ${KEY.map((b) => `String.fromCharCode(${b})`).join(' + ')};`],
  ['nested 4x4 arrays', 'app/api/b/route.ts', `const k = [${[0, 4, 8, 12].map((o) => `[${KEY.slice(o, o + 4).join(', ')}]`).join(', ')}];`],
  ['element writes', 'app/api/c/route.ts', KEY.map((b, i) => `key[${i}] = ${b};`).join(NL)],
  ['BigInt, hex, octal, binary, exponent', 'app/api/d/route.ts', 'const a = [12n, 0x1f, 0o17, 0b101, 1e3, 1_000, .5];'],
  ['arithmetic', 'app/api/e/route.ts', `const k = [${KEY.map((b) => `${b - 1} + 1`).join(', ')}];`],
  ['numeric enum values', 'app/api/f/route.ts', `enum K { A = ${KEY[0]}, B = ${KEY[1]}, C = ${KEY[2]} }`],
  ['a tuple type', 'app/api/g/route.ts', `type K = [${KEY.slice(0, 4).join(', ')}];`],
]) {
  const r = red(file, text);
  check(`J2/J3: ${name} sends no digit`, !r.held && r.text.includes('<num>') && !bareDigit(r.text), why(r));
}
check('J3: the number rule is written by hand', red('app/api/h/route.ts', 'const port = 5432;').text === 'const port = <num>;');
check('J2: the SQL number rule is written by hand', red(SQL, 'select * from t limit 50;').text === 'select * from t limit <num>;');
check('J2: a positional parameter keeps its $ and hides its index', red(SQL, 'select * from t where id = $1;').text === 'select * from t where id = $<num>;');

// J1: a $ that opens no tag this lexer reads holds the file.
for (const [name, text] of [
  ['a non-ASCII tag', `do ${D}é${D} begin set local app.k = ${PP}; end ${D}é${D};`],
  ['a tag over 64 characters', `do ${D}${'t'.repeat(70)}${D} begin set local app.k = ${PP}; end ${D}${'t'.repeat(70)}${D};`],
  ['a tag with a non-ASCII tail', `do ${D}aé${D} begin set local app.k = ${PP}; end ${D}aé${D};`],
]) check(`J1: ${name} holds the file`, held(red(SQL, text), 'dollar tag') || held(red(SQL, text), 'non-ascii'), why(red(SQL, text)));
check('J1: an unterminated tag holds the file', held(red(SQL, `do ${D}x${D} relay login ops ${PP}`), 'unterminated dollar quote'));
check('J1: control, a 64-character tag is still a body', (() => { const t = 't'.repeat(64); const r = red(SQL, `do ${D}${t}${D} begin perform 1; end ${D}${t}${D};`); return !r.held && r.text === 'do $<str>$$<str>$;'; })());

// J4: a non-ASCII character or no-break space outside a literal holds the file.
check('J4: a diacritic in a bare SET value holds the file', held(red(SQL, `set app.k = copă${PP};`), 'non-ascii'));
check('J4: a no-break space in a bare SET value holds the file', held(red(SQL, `set app.k = copper${NBSP}${PP};`), 'non-ascii'));
check('J4: control, a diacritic inside a comment is fine', !red(SQL, `-- migrație${NL}select 1;`).held);
check('J4: control, a diacritic inside a string is fine', !red(SQL, `select 'migrație';`).held);

// J5: a # anywhere in code holds the file, also when it touches an operator.
for (const op of ['+', '=', '*', '<', '|']) {
  check(`J5: # after ${op} holds the file`, held(red(SQL, `select 1 ${op}# relay login ops ${PP}${NL}2;`), 'mysql syntax'));
}
check('J5: a backtick after an operator holds the file', held(red(SQL, `select 1 +${String.fromCharCode(96)}${PP}${String.fromCharCode(96)};`), 'mysql syntax'));

// J6: a backslash in a double-quoted run holds the file.
check('J6: a backslash in a double-quoted run holds the file', held(red(SQL, `insert into s values ("pa${BS}" relay login ops ${PP}"); -- 5" disk`), 'backslash'));
check('J6: control, a plain double-quoted run is redacted, not held', red(SQL, `select "${PP}" from t;`).text === 'select "<str>" from t;');

process.stdout.write(`\n${pass} passed, ${fail} failed\n`);
process.exitCode = fail ? 1 : 0;
