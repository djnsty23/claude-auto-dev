#!/usr/bin/env node
// pre-tool-filter.js refuses a Write or Edit that grows the always-on rules past their budget.
// Every case spawns the real hook against a throwaway profile.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'plugins', 'autodev-core', 'hooks', 'pre-tool-filter.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-budget-'));
const profile = path.join(root, '.claude');
const linked = path.join(root, '.claude-b');
const rule = path.join(profile, 'rules', 'a.md');
let pass = 0;
let skipped = 0;
const failed = [];

// 31,900 of the 32,000 byte budget: 100 bytes of headroom.
function reset(size = 31900) {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(profile, 'rules'), { recursive: true });
    fs.mkdirSync(linked);
    fs.symlinkSync(path.join(profile, 'rules'), path.join(linked, 'rules'), 'junction');
    fs.writeFileSync(path.join(profile, 'CLAUDE.md'), 'MARK'.padEnd(1000, 'c'));
    fs.writeFileSync(path.join(linked, 'CLAUDE.md'), 'MARK'.padEnd(1000, 'c'));
    fs.writeFileSync(rule, 'MARK'.padEnd(size - 1000, 'r'));
}

function check(name, tool, input, want, text, configDir = profile) {
    const r = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({ tool_name: tool, tool_input: input }),
        encoding: 'utf8', windowsHide: true,
        env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: configDir },
    });
    const ok = r.status === want && (text ? r.stderr.includes(text) : r.stderr === '');
    if (ok) pass++; else failed.push(`${name}: exit ${r.status}, stderr ${JSON.stringify(r.stderr)}`);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
}

const edit = (file, text, all) => ({ file_path: file, old_string: 'MARK', new_string: text, ...(all ? { replace_all: true } : {}) });
const OVER = 'over the 32000 budget (now 31900)';

try {
    reset();
    check('an Edit that exactly fits is allowed', 'Edit', edit(rule, 'x'.repeat(104)), 0);
    check('an Edit one byte too long is refused', 'Edit', edit(rule, 'x'.repeat(105)), 2, `would be 32001 bytes, ${OVER}`);
    check('a Write of a new oversize rule is refused', 'Write', { file_path: path.join(profile, 'rules', 'new.md'), content: 'n'.repeat(101) }, 2, OVER);
    check('a paths-scoped rule costs nothing', 'Write', { file_path: path.join(profile, 'rules', 'new.md'), content: `---\npaths: "**/*.ts"\n---\n${'n'.repeat(5000)}` }, 0);
    check('the profile CLAUDE.md counts too', 'Edit', edit(path.join(profile, 'CLAUDE.md'), 'x'.repeat(200)), 2, OVER);
    check('bytes are counted, not characters', 'Edit', edit(rule, 'MARK' + 'ă'.repeat(60)), 2, 'would be 32020 bytes');
    check('a project CLAUDE.md is not the profile', 'Write', { file_path: path.join(root, 'CLAUDE.md'), content: 'p'.repeat(40000) }, 0);
    check('a project rules folder is not the profile', 'Write', { file_path: path.join(root, 'rules', 'a.md'), content: 'p'.repeat(40000) }, 0);
    check('a rules folder reached through a link is refused', 'Edit', edit(path.join(linked, 'rules', 'a.md'), 'x'.repeat(200)), 2, OVER);
    check('a second profile editing shared rules is refused', 'Edit', edit(rule, 'x'.repeat(200)), 2, OVER, linked);
    check('an Edit whose text is absent is left to the tool', 'Edit', { file_path: rule, old_string: 'ABSENT', new_string: 'x'.repeat(200) }, 0);

    // Only a case-insensitive disk opens the same file under another case.
    if (fs.existsSync(path.join(profile, 'claude.md'))) {
        check('claude.md in another case is still the profile CLAUDE.md', 'Edit', edit(path.join(profile, 'claude.md'), 'x'.repeat(200)), 2, OVER);
        check('a rule named in another case is still that rule', 'Edit', edit(path.join(profile, 'rules', 'A.MD'), 'x'.repeat(200)), 2, OVER);
        fs.renameSync(path.join(profile, 'CLAUDE.md'), path.join(profile, 'claude.md'));
        check('a CLAUDE.md stored in another case is still the profile CLAUDE.md', 'Edit', edit(path.join(profile, 'CLAUDE.md'), 'x'.repeat(200)), 2, OVER);
        fs.renameSync(path.join(profile, 'claude.md'), path.join(profile, 'CLAUDE.md'));
    } else skipped = 3;

    fs.renameSync(rule, path.join(profile, 'rules', 'claude.md'));
    check('a trim of a rule named claude.md is allowed', 'Edit', edit(path.join(profile, 'rules', 'claude.md'), ''), 0);
    check('growing a rule named claude.md is refused', 'Edit', edit(path.join(profile, 'rules', 'claude.md'), 'x'.repeat(200)), 2, OVER);
    fs.renameSync(path.join(profile, 'rules', 'claude.md'), rule);

    // A CLAUDE.md that links to a file with another name is still CLAUDE.md. Windows needs a privilege to link a file.
    fs.renameSync(path.join(profile, 'CLAUDE.md'), path.join(root, 'shared.md'));
    let canLink = true;
    try { fs.symlinkSync(path.join(root, 'shared.md'), path.join(profile, 'CLAUDE.md'), 'file'); } catch (e) { if (e.code !== 'EPERM') throw e; canLink = false; }
    if (canLink) {
        check('a linked CLAUDE.md is still the profile CLAUDE.md', 'Edit', edit(path.join(profile, 'CLAUDE.md'), 'x'.repeat(200)), 2, OVER);
        fs.unlinkSync(path.join(profile, 'CLAUDE.md'));
    } else skipped++;
    fs.renameSync(path.join(root, 'shared.md'), path.join(profile, 'CLAUDE.md'));

    // The session's own profile is unreadable, and the default one sharing its rules still counts.
    fs.writeFileSync(path.join(linked, 'instruction-envelope.json'), '{ broken');
    check('an unreadable profile does not excuse a readable one', 'Edit', edit(rule, 'x'.repeat(200)), 2, OVER, linked);
    fs.rmSync(path.join(linked, 'instruction-envelope.json'));

    fs.writeFileSync(rule, 'MARK '.repeat(8).padEnd(30900, 'r'));
    check('replace_all counts every replacement', 'Edit', edit(rule, 'x'.repeat(24), true), 2, OVER);
    check('the same Edit without replace_all fits', 'Edit', edit(rule, 'x'.repeat(24)), 0);

    fs.writeFileSync(rule, 'MARK\r\nNEXT'.padEnd(30900, 'r'));
    check('a CRLF file matches an LF edit', 'Edit', { file_path: rule, old_string: 'MARK\nNEXT', new_string: 'x'.repeat(111) }, 2, 'would be 32001 bytes');

    reset(33000);
    check('a trim of an oversize set is allowed', 'Edit', edit(rule, ''), 0);
    check('growing an oversize set is refused', 'Edit', edit(rule, 'MARK+'), 2, 'now 33000');

    reset();
    fs.writeFileSync(path.join(profile, 'instruction-envelope.json'), '{ broken');
    check('an unreadable profile never blocks', 'Edit', edit(rule, 'x'.repeat(500)), 0);
} finally {
    fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${failed.length} failed`);
for (const f of failed) console.log(`  ${f}`);
process.exitCode = failed.length || pass + skipped !== 24 ? 1 : 0;
