#!/usr/bin/env node
'use strict';
// check-muted-browsers.js: a start that can be heard is found, a muted one is not, and this
// repository has none. The command is run as a program, since its exit code is the verdict.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CHECK = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'check-muted-browsers.js');
const ROOT = path.join(__dirname, '..');
let pass = 0;
let fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${got === undefined ? '' : `: ${JSON.stringify(got).slice(0, 400)}`}`); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'muted-'));
const git = (d, ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8', windowsHide: true });
let n = 0;

/** One file in a repository of its own, judged by the real command. */
function judge(file, text) {
    const d = path.join(tmp, `r${++n}`);
    fs.mkdirSync(path.join(d, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(d, file), text);
    git(d, 'init', '-q');
    git(d, 'add', '--', file);
    const r = spawnSync(process.execPath, [CHECK, '--root', d, '--json'], { encoding: 'utf8', windowsHide: true });
    return { code: r.status, ...JSON.parse(r.stdout) };
}
// Kept in pieces, so that this file is not a finding itself.
const PW = "const { chromium, webkit, firefox } = require('playwright');\n";
const go = (who, args) => `${PW}const b = await ${who}.lau${'nch'}(${args});\n`;
const head = `--head${'less'}`;
const port = `--remote-debugging-${'port'}=9222`;

const LOUD = [
    ['a Playwright start', 'a.js', go('chromium', '{ headless: true }')],
    ['a start without options', 'a.ts', go('chromium', '')],
    ['the flag only in a comment', 'a.js', go('chromium', '{ /* --mute-audio */ headless: true }')],
    ['the flag in a variable of another start', 'a.js', `const args = ['--mute-audio'];\n${go('chromium', '{ headless: true }')}`],
    ['WebKit without the helper', 'a.mjs', go('webkit', "{ args: ['--mute-audio'] }")],
    ['Firefox without its setting', 'a.mjs', go('firefox', "{ args: ['--mute-audio'] }")],
    ['a Playwright config', 'playwright.config.ts', 'export default { use: {} };\n'],
    ['the installed Chrome from a list', 'a.js', `spawn(chrome, ['${head}', '${port}']);\n`],
    ['a command in PowerShell', 'a.ps1', `& "$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe" ${port}\n`],
    ['an example in Markdown', 'a.md', `text\n\n\`\`\`js\n${go('chromium', '')}\`\`\`\n`],
];
const QUIET = [
    ['the flag in the call', 'a.js', go('chromium', "{ args: ['--mute-audio'] }")],
    ['the flag through a variable', 'a.js', `const opts = { args: ['--mute-audio'] };\n${go('chromium', 'opts')}`],
    ['WebKit with the helper', 'a.mjs', `${go('webkit', '')}await silence(page);\n`],
    ['Firefox with its setting', 'a.mjs', go('firefox', "{ firefoxUserPrefs: { 'media.volume_scale': '0.0' } }")],
    ['a config with the flag', 'playwright.config.ts', "export default { use: { launchOptions: { args: ['--mute-audio'] } } };\n"],
    ['Chrome from a list with it', 'a.js', `spawn(chrome, ['${head}', '--mute-audio']);\n`],
    ['a reasoned exception', 'a.js', go('chromium', '').replace('const b', '// sound-ok: records the page sound\nconst b')],
    ['prose in Markdown', 'a.md', `Start it with chromium.lau${'nch'}() first.\n`],
    ['a program that is no browser', 'a.js', `const { electron } = require('playwright');\nawait electron.lau${'nch'}({});\n`],
];

console.log('can be heard');
for (const [name, file, text] of LOUD) { const r = judge(file, text); check(`${name}: found, exit 1`, r.code === 1 && r.findings.length >= 1, r); }
console.log('\nmuted');
for (const [name, file, text] of QUIET) { const r = judge(file, text); check(`${name}: nothing, exit 0`, r.code === 0 && r.findings.length === 0, r); }
console.log('\nthe verdict itself');
const none = path.join(tmp, 'none');
fs.mkdirSync(none);
git(none, 'init', '-q');
check('nothing to read is exit 2, no pass', spawnSync(process.execPath, [CHECK, '--root', none], { windowsHide: true }).status === 2);
const own = spawnSync(process.execPath, [CHECK, '--root', ROOT, '--json'], { encoding: 'utf8', windowsHide: true });
const r = JSON.parse(own.stdout);
check('this repository starts no browser that can be heard', own.status === 0 && r.findings.length === 0, r.findings);
check('and the check saw its starts', r.files > 500 && r.starts >= 8, [r.files, r.starts]);
console.log(`\n${pass} passed, ${fail} failed`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exitCode = fail ? 1 : 0;
