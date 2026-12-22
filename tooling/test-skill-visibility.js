#!/usr/bin/env node
'use strict';
// Suite for tooling/check-skill-visibility.js.
//
// The check fails silently when it grades nothing, or when a setting excuses a skill the
// setting cannot reach. Every case writes a small home and runs the real command on it.
// The passing home is asserted first, so a case that breaks one thing proves that thing.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.join(__dirname, 'check-skill-visibility.js');
let pass = 0, fail = 0;
function check(label, ok, detail) {
    if (ok) { pass++; console.log(`PASS  ${label}`); } else { fail++; console.log(`FAIL  ${label}${detail === undefined ? '' : `  (${detail})`}`); }
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-visibility-'));
let homes = 0;
const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const FULL = ['- autodev-core:ship: puts work live', '- autodev-core:proxy (autodev-core:proxy-long): has an alias', '- beta: a personal skill', '- gamma: another personal skill', '- other:tool'];
const listing = (rows, extra = {}) => JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', isInitial: true, content: rows.join('\n'), ...extra } });

// `records` maps "<project>/<session>" to its lines, oldest first.
function build(records, overrides = {}) {
    const home = path.join(scratch, `home${++homes}`), claude = path.join(home, '.claude');
    Object.entries(records).forEach(([name, lines], i) => {
        const f = path.join(claude, 'projects', `${name}.jsonl`), at = Date.now() / 1000 - 600 + i * 60;
        put(f, lines.join('\n') + '\n');
        fs.utimesSync(f, at, at);
    });
    for (const s of ['beta', 'gamma']) fs.mkdirSync(path.join(claude, 'skills', s), { recursive: true });
    put(path.join(claude, 'settings.json'), JSON.stringify({ skillOverrides: overrides }));
    return home;
}
function run(home, args = ['--latest']) {
    const r = spawnSync(process.execPath, [SUBJECT, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, HOME: home, USERPROFILE: home } });
    return { exit: r.status, out: r.stdout, err: r.stderr };
}
const cut = (...names) => FULL.map((row) => (names.some((n) => row.startsWith(`- ${n}`)) ? row.replace(/^(- \S+(?: \([^)]*\))?): .*/, '$1') : row));

try {
    const good = run(build({ 'p/a': [listing(FULL)] }));
    check('a full list passes and prints listed, own and own described', good.exit === 0 && good.out.includes('listed 5, own 4, own described 4'), good.out + good.err);

    const one = run(build({ 'p/a': [listing(cut('beta'))] }));
    check('one description removed: exit 1 and the skill is named', one.exit === 1 && /without a description: beta\n/.test(one.out), one.out);
    const many = run(build({ 'p/a': [listing(cut('autodev-core:ship', 'autodev-core:proxy', 'gamma'))] }));
    check('a cut list names every own skill that lost its description, and no other', many.exit === 1 && many.out.includes('description: autodev-core:ship, autodev-core:proxy, gamma\n'), many.out);

    const excused = run(build({ 'p/a': [listing(cut('beta'))] }, { beta: 'name-only' }));
    check('a personal skill set to name only is excused', excused.exit === 0 && excused.out.includes('own name only by setting 1'), excused.out);
    const plugin = run(build({ 'p/a': [listing(cut('autodev-core:ship'))] }, { 'autodev-core:ship': 'name-only' }));
    check('a plugin skill is not excused by a setting that cannot reach it', plugin.exit === 1 && plugin.out.includes('no effect on a plugin skill') && plugin.out.includes('description: autodev-core:ship\n'), plugin.out);
    check('another value than name-only excuses nothing', run(build({ 'p/a': [listing(cut('beta'))] }, { beta: 'on' })).exit === 1);

    const empty = run(build({ 'p/a': [''] }));
    check('an empty record is not known, exit 2', empty.exit === 2 && empty.err.includes('NOT KNOWN'), `${empty.exit} ${empty.err}`);
    check('a list with none of our skills is not known, exit 2', run(build({ 'p/a': [listing(['- other:tool: x'])] })).exit === 2);
    check('no session records at all is exit 2', run(path.join(scratch, 'nobody')).exit === 2);
    const broken = build({ 'p/a': [listing(FULL)] });
    put(path.join(broken, '.claude', 'settings.json'), '{');
    check('settings that are not JSON are exit 2, not a pass', run(broken).exit === 2);

    const newest = build({ 'p/old': [listing(cut('beta'))], 'q/new': [listing(FULL)] });
    check('--latest grades the newest session', run(newest).exit === 0);
    check('--project grades the newest session of that project', run(newest, ['--latest', '--project', 'p']).exit === 1);
    check('a project that does not exist is exit 2', run(newest, ['--latest', '--project', 'none']).exit === 2);
    const skipped = run(build({ 'p/old': [listing(cut('beta'))], 'p/new': ['{}'] }));
    check('a newer record without a list is skipped and counted', skipped.exit === 1 && skipped.out.includes('1 newer record(s)'), skipped.out);

    check('the last full list counts, not the first or the longest', run(build({ 'p/a': [listing(FULL), listing(cut('beta'))] })).exit === 1);
    check('a list that only adds skills does not replace the full one', run(build({ 'p/a': [listing(cut('beta')), listing(['- autodev-core:late: added'], { isInitial: false })] })).exit === 1);
    const file = build({ 'p/a': [listing(FULL)] });
    check('--file grades that record', run(file, ['--file', path.join(file, '.claude', 'projects', 'p', 'a.jsonl')]).exit === 0);
    const json = JSON.parse(run(build({ 'p/a': [listing(cut('beta'))] }), ['--latest', '--json']).out);
    check('--json carries the same verdict', json.exit === 1 && json.missing.join() === 'beta' && json.listed === 5, JSON.stringify(json));

    for (const args of [[], ['--latest', '--file', 'x'], ['--file'], ['--latest', '--wat'], ['--file', 'x', '--project', 'p']]) check(`arguments "${args.join(' ')}" are refused with exit 2`, run(file, args).exit === 2);
} finally {
    fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail || pass < 23 ? 1 : 0;
