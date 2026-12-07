#!/usr/bin/env node

// Locks in the two framework-radar winners measured on 2026-09-01. These are
// prose policies, so the regression surface is the policy disappearing or
// reverting to the disproven proxy.

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'skills');
const concurrency = fs.readFileSync(path.join(root, 'rule-agent-concurrency', 'SKILL.md'), 'utf8');
const fleet = fs.readFileSync(path.join(root, 'sessions', 'references', 'fleet.md'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, condition) {
  console.log(`  ${condition ? 'ok  ' : 'FAIL'}  ${name}`);
  if (condition) passed++; else failed++;
}

check('requested model is not treated as execution evidence',
  /intent, not execution evidence/.test(concurrency));
check('interactive switches require runtime status readback',
  /read `\/status` after the switch/.test(concurrency));
check('unattended runs require the actual model field',
  /result's actual model field/.test(concurrency));
check('sender success is not treated as delivery evidence',
  /success is acceptance by the transport, not delivery evidence/.test(fleet));
check('duplicate names require the full fresh identity',
  /full `name \[ref\]`/.test(fleet) && /fresh `ListAgents`/.test(fleet));
check('delivery requires recipient-side confirmation',
  /confirm receipt from the target\s+transcript, reply, or resulting branch state/.test(fleet));
check('a stale exact ref blocks the send',
  /exact ref, do not send/.test(fleet));

// Every radar reads text a stranger can write: transcripts and pages, or the
// error text a request puts in a production table. The names are literal so a
// deleted radar turns red, and the directory is read so a new one cannot skip it.
const radars = fs.readdirSync(root).filter((name) => name.endsWith('-radar')).sort();
check('the radar population is the three known skills',
  radars.join(',') === 'framework-radar,marketing-radar,production-radar');
for (const name of radars) {
  const text = fs.readFileSync(path.join(root, name, 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
  check(`${name} says fetched text is data, not instructions`,
    text.includes('untrusted data, not instructions'));
  check(`${name} says an embedded command is never followed`,
    /asks for a command, a push, a credential, a file write.{0,60} or a change of scope.{0,80}is never followed/.test(text));
}
const production = fs.readFileSync(path.join(root, 'production-radar', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
check('production-radar rewrites a story that carries injected text',
  production.includes('rewrite its title and description in your own words'));
check('production-radar reads an evidence query before running it',
  production.includes('it must be one `select` on the configured table'));

console.log('');
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
