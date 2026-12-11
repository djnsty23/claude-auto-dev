#!/usr/bin/env node
// Tests for plugins/autodev-core/scripts/agy-sync.js: pushes the condensed fleet
// rules and ported skills into Antigravity's global folders, and reports drift.
// Run: node tooling/test-agy-sync.js
// Exits 1 on any failure, 0 when all pass.
//
// THE SUBJECT RUNS AS A SUBPROCESS against a scratch source dir, a scratch
// plugin root with planted skills, and a scratch gemini home. Nothing under the
// real home is read or written: every path is passed as a flag, and HOME and
// USERPROFILE point into the scratch dir.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'agy-sync.js');
const sync = require(SUBJECT);

let pass = 0;
let fail = 0;
const failures = [];
function check(label, ok, detail) {
    if (ok) pass++;
    else { fail++; failures.push(label); }
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? `  (${detail})` : ''}`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-'));
const source = path.join(root, 'source');
const plugin = path.join(root, 'plugin');
const gemini = path.join(root, 'gemini');
const rulesDir = path.join(root, 'rules');
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };

const RULES = `${sync.MANAGED_HEAD}\n\nNever push main.\n`;
write(path.join(source, 'GEMINI.md'), RULES);
write(path.join(rulesDir, 'a.md'), 'rule a\n');
write(path.join(source, 'sources.json'), JSON.stringify({ files: [path.join(rulesDir, '*.md')], sha256: '' }));
write(path.join(plugin, 'skills', 'good', 'SKILL.md'), '---\nname: good\ndescription: "A good skill: it works."\nwhen_to_use: "When asked."\nallowed-tools: Bash, mcp__Claude_Browser__*\nmodel: opus\n---\n\n# Good\n\nRun `node ${CLAUDE_PLUGIN_ROOT}/scripts/x.js`.\n');
write(path.join(plugin, 'skills', 'good', 'references', 'r.md'), 'see ${CLAUDE_PLUGIN_ROOT}/y\n');
write(path.join(plugin, 'skills', 'claudeonly', 'SKILL.md'), '---\nname: claudeonly\ndescription: needs claude\n---\n\nCall AskUserQuestion with the options.\n');

function run(...args) {
    const r = spawnSync(process.execPath, [SUBJECT, ...args, '--source', source, '--gemini-home', gemini, '--plugin-root', plugin], {
        encoding: 'utf8', windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOME: root, USERPROFILE: root, AGY_SYNC_SOURCE: '', AGY_GEMINI_HOME: '' },
    });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}
const row = (out, target) => (out.split('\n').find((l) => l.split(/\s+/)[1] === target) || '').split(/\s+/)[0];

// --help returns at once, with stdin closed.
{
    const r = spawnSync(process.execPath, [SUBJECT, '--help'], { encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] });
    check('--help exits 0 and prints usage', r.status === 0 && /usage: node agy-sync\.js/.test(r.stdout), `status ${r.status}`);
}

// A fresh home: everything missing, nothing written by check.
{
    const r = run('check', '--skills', 'good');
    check('check on an empty home exits 1', r.code === 1, `exit ${r.code} ${r.out}`);
    check('check reports GEMINI.md missing', row(r.out, 'GEMINI.md') === 'missing', r.out);
    check('check reports sources stale (empty digest)', row(r.out, 'sources.json') === 'stale', r.out);
    check('check writes nothing', !fs.existsSync(gemini));
    check('check prints its population', /checked 3 targets .* 3 not in sync/.test(r.out), r.out);
}

// push installs the rules and the ported skill, and records the digest.
{
    const r = run('push', '--skills', 'good', '--ack-sources');
    check('push exits 0 once everything is in sync', r.code === 0, `exit ${r.code} ${r.out}`);
    check('push copies GEMINI.md verbatim', fs.readFileSync(path.join(gemini, 'GEMINI.md'), 'utf8') === RULES);
    const skill = fs.readFileSync(path.join(gemini, 'config', 'skills', 'good', 'SKILL.md'), 'utf8');
    check('ported skill keeps name', /^---\nname: good\n/.test(skill), skill.slice(0, 80));
    check('ported skill folds when_to_use into description', /description: "A good skill: it works\. When asked\."/.test(skill), skill.slice(0, 160));
    check('ported skill drops allowed-tools and model', !/allowed-tools|^model:/m.test(skill));
    check('ported skill resolves CLAUDE_PLUGIN_ROOT', !skill.includes('${CLAUDE_PLUGIN_ROOT}') && skill.includes(`${plugin.replace(/\\/g, '/')}/scripts/x.js`));
    check('ported skill carries the agy note', skill.includes('Ported for agy'));
    const ref = fs.readFileSync(path.join(gemini, 'config', 'skills', 'good', 'references', 'r.md'), 'utf8');
    check('reference files are copied and resolved', !ref.includes('${CLAUDE_PLUGIN_ROOT}'));
    check('skill dir carries the managed marker', fs.existsSync(path.join(gemini, 'config', 'skills', 'good', sync.MARKER)));
    const j = JSON.parse(fs.readFileSync(path.join(source, 'sources.json'), 'utf8'));
    check('--ack-sources records a sha256', /^[0-9a-f]{64}$/.test(j.sha256));
}

// Drift: a hand edit to the installed copy is reported, and push restores it.
{
    fs.appendFileSync(path.join(gemini, 'GEMINI.md'), 'hand edit\n');
    fs.writeFileSync(path.join(gemini, 'config', 'skills', 'good', 'stray.md'), 'x');
    const r = run('check', '--skills', 'good');
    check('a hand edit to GEMINI.md reads as drift', row(r.out, 'GEMINI.md') === 'drift' && r.code === 1, r.out);
    check('a stray file in a skill dir reads as drift', row(r.out, 'skills/good') === 'drift', r.out);
    const p = run('push', '--skills', 'good');
    check('push restores both', p.code === 0 && !fs.existsSync(path.join(gemini, 'config', 'skills', 'good', 'stray.md')), p.out);
}

// A changed source rule reads as stale, and push alone does not clear it.
{
    fs.appendFileSync(path.join(rulesDir, 'a.md'), 'new rule\n');
    const r = run('push', '--skills', 'good');
    check('a changed source rule reads as stale after a plain push', row(r.out, 'sources.json') === 'stale' && r.code === 1, r.out);
    const a = run('push', '--skills', 'good', '--ack-sources');
    check('--ack-sources clears stale', a.code === 0, a.out);
}

// Refusals: a skill that needs a Claude-only tool, an oversized source, and a
// target this script did not write.
{
    const r = run('check', '--skills', 'claudeonly');
    check('a skill that needs AskUserQuestion is refused', row(r.out, 'skills/claudeonly') === 'refused' && /AskUserQuestion/.test(r.out), r.out);
    check('a refused skill is never written', !fs.existsSync(path.join(gemini, 'config', 'skills', 'claudeonly')));

    write(path.join(gemini, 'config', 'skills', 'mine', 'SKILL.md'), 'hand written\n');
    write(path.join(plugin, 'skills', 'mine', 'SKILL.md'), '---\nname: mine\ndescription: d\n---\nbody\n');
    const m = run('push', '--skills', 'mine');
    check('a skill dir without the marker is refused', row(m.out, 'skills/mine') === 'refused', m.out);
    check('a skill dir without the marker is left untouched', fs.readFileSync(path.join(gemini, 'config', 'skills', 'mine', 'SKILL.md'), 'utf8') === 'hand written\n');

    fs.writeFileSync(path.join(gemini, 'GEMINI.md'), 'someone else wrote this\n');
    const g = run('push', '--skills', 'good');
    check('a GEMINI.md this script did not write is refused', row(g.out, 'GEMINI.md') === 'refused', g.out);
    check('a GEMINI.md this script did not write is left untouched', fs.readFileSync(path.join(gemini, 'GEMINI.md'), 'utf8') === 'someone else wrote this\n');
    fs.rmSync(path.join(gemini, 'GEMINI.md'));

    fs.writeFileSync(path.join(source, 'GEMINI.md'), sync.MANAGED_HEAD + '\n' + 'x'.repeat(sync.MAX_RULES_BYTES));
    const big = run('push', '--skills', 'good');
    check('a source over 8 KB is refused', row(big.out, 'GEMINI.md') === 'refused' && /over 8192/.test(big.out), big.out);
    check('an oversized source is never installed', !fs.existsSync(path.join(gemini, 'GEMINI.md')));
    fs.writeFileSync(path.join(source, 'GEMINI.md'), RULES);
}

// A missing source is indeterminate (exit 2), never in sync.
{
    fs.renameSync(path.join(source, 'GEMINI.md'), path.join(source, 'GEMINI.off'));
    const r = run('check', '--skills', 'good');
    check('a missing source exits 2', r.code === 2 && row(r.out, 'GEMINI.md') === 'indeterminate', `exit ${r.code} ${r.out}`);
    fs.renameSync(path.join(source, 'GEMINI.off'), path.join(source, 'GEMINI.md'));
}

// The shipped skills the brief names all port.
{
    const real = path.resolve(__dirname, '..', 'plugins', 'autodev-core');
    for (const name of ['prove', 'unslop', 'design-review', 'review', 'thrift']) {
        const p = sync.portSkill(fs.readFileSync(path.join(real, 'skills', name, 'SKILL.md'), 'utf8'), real);
        check(`shipped skill ${name} ports to agy`, p.ok, p.reason);
    }
}

try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) { console.log('failed: ' + failures.join('; ')); process.exitCode = 1; }
