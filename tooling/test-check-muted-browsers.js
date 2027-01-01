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
function judge(file, text, loose) {
    const d = path.join(tmp, `r${++n}`);
    fs.mkdirSync(path.join(d, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(d, file), text);
    git(d, 'init', '-q');
    if (!loose) git(d, 'add', '--', file);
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
    ['an argument list that only shares the property name', 'a.js', `const args = ['--mute-audio'];\n${go('chromium', "{ args: ['--no-sandbox'] }")}`],
    ['three browsers through one variable', 'a.js', `${PW}for (const b of [chromium, firefox, webkit]) await b.lau${'nch'}({ args: ['--mute-audio'] });\n`],
    ['a browser picked by name', 'a.js', `const playwright = require('playwright'); // firefox\nconst names = ['firefox'];\nawait playwright[names[0]].lau${'nch'}({ args: ['--mute-audio'] });\n`],
    ['Firefox at full volume through a variable', 'a.js', `const prefs = { 'media.volume_scale': '1.0' };\n${go('firefox', '{ firefoxUserPrefs: prefs }')}`],
    ['the flag taken away', 'a.js', go('chromium', "{ ignoreDefaultArgs: ['--mute-audio'] }")],
    ['a config with a Firefox project', 'playwright.config.ts', "export default { use: { launchOptions: { args: ['--mute-audio'] } }, projects: [{ name: 'firefox' }] };\n"],
    ['a config with an iPhone', 'playwright.config.ts', "export default { use: { launchOptions: { args: ['--mute-audio'] }, ...devices['iPhone 15'] } };\n"],
    ['a loud start below a muted one', 'a.js', `spawn(chrome, ['${head}', '--mute-audio', a]);\n\nspawn(chrome, ['${head}', b]);\n`],
    ['Python with an apostrophe in a comment', 'a.py', `from playwright.sync_api import chromium\nb = chromium.lau${'nch'}(  # don't wait\n)\nc = chromium.lau${'nch'}(args=['--mute-audio'])  # isn't loud\n`],
    ['Python with the flag in a comment', 'a.py', `from playwright.sync_api import chromium\nb = chromium.lau${'nch'}()  # --mute-audio\n`],
    ['a start after a quote in a regular expression', 'a.js', `${PW}const q = /[\`'"]/g;\n/* --mute-audio */\nawait chromium.lau${'nch'}({}); // --mute-audio\n`],
    ['a start in square brackets', 'a.js', `${PW}await chromium['lau${'nch'}']({});\n`],
    ['a start taken out of its browser', 'a.js', `const { lau${'nch'} } = require('puppeteer');\nlau${'nch'}({});\n`],
    ['a helper that is defined and never called', 'a.mjs', `function silence(page) {}\n${go('webkit', '')}`],
    ['a variable that is muted in one place only', 'a.js', `let args = ['--mute-audio'];\nargs = [];\n${go('chromium', '{ args }')}`],
    ['a condition on a muted variable', 'a.js', `const muted = ['--mute-audio'];\n${go('chromium', '{ args: process.env.SOUND ? [] : muted }')}`],
    ['a variable muted only inside a block', 'a.js', `let args;\nif (quiet) {\n  args = ['--mute-audio'];\n}\n${go('chromium', '{ args }')}`],
    ['a variable muted only behind an if', 'a.js', `let args;\nif (quiet) args = ['--mute-audio'];\n${go('chromium', '{ args }')}`],
    ['a muted variable emptied behind an if', 'a.js', `let args = ['--mute-audio'];\nif (loud) args = [];\n${go('chromium', '{ args }')}`],
    ['a variable with a condition after the list', 'a.js', `const args = ['--mute-audio'].filter(ok);\n${go('chromium', '{ args }')}`],
    ['a block in Python', 'a.py', `from playwright.sync_api import chromium\nif quiet:\n    args = ['--mute-audio']\nb = chromium.lau${'nch'}(args=args)\n`],
    ['shared options that only one project uses', 'playwright.config.ts', "const launch" + "Options = { args: ['--mute-audio'] };\nexport default { projects: [{ name: 'a', use: { launchOptions } }, { name: 'b' }] };\n"],
    ['another setting read from muted options', 'a.js', `const cfg = { headless: true, args: ['--mute-audio'] };\n${go('chromium', '{ headless: cfg.headless }')}`],
    ['the flag on one side of a condition', 'a.js', go('chromium', "{ args: process.env.SOUND ? [] : ['--mute-audio'] }")],
    ['the flag on the other side', 'a.js', go('chromium', "{ args: quiet ? ['--mute-audio'] : [] }")],
    ['the flag behind an and', 'a.js', go('chromium', "{ args: [quiet && '--mute-audio'] }")],
    ['a condition in Python', 'a.py', `from playwright.sync_api import chromium\nb = chromium.lau${'nch'}(args=['--mute-audio'] if quiet else [])\n`],
    ['the flag filtered out', 'a.js', go('chromium', "{ args: base.filter((a) => a !== '--mute-audio') }")],
    ['a list filtered after', 'a.js', go('chromium', "{ args: ['--mute-audio'].filter(ok) }")],
    ['a start imported without its browser', 'a.mjs', `import { lau${'nch'} } from 'puppeteer';\nawait lau${'nch'}({});\n`],
    ['a project with its own options', 'playwright.config.ts', "export default { use: { launchOptions: { args: ['--mute-audio'] } }, projects: [{ name: 'a', use: { launch" + "Options: { args: ['--no-sandbox'] } } }] };\n"],
    ['a config where only one project is muted', 'playwright.config.ts', "export default { projects: [{ name: 'a', use: { launchOptions: { args: ['--mute-audio'] } } }, { name: 'b' }] };\n"],
    ['an example in Markdown', 'a.md', `text\n\n\`\`\`js\n${go('chromium', '')}\`\`\`\n`],
];
const QUIET = [
    ['the flag in the call', 'a.js', go('chromium', "{ args: ['--mute-audio'] }")],
    ['the flag through a variable', 'a.js', `const opts = { args: ['--mute-audio'] };\n${go('chromium', 'opts')}`],
    ['WebKit with the helper', 'a.mjs', `${go('webkit', '')}await silence(page);\n`],
    ['Firefox with its setting', 'a.mjs', go('firefox', "{ firefoxUserPrefs: { 'media.volume_scale': '0.0' } }")],
    ['a config with the flag', 'playwright.config.ts', "export default { use: { launchOptions: { args: ['--mute-audio'] } } };\n"],
    ['Chrome from a list with it', 'a.js', `spawn(chrome, ['${head}', '--mute-audio']);\n`],
    ['the flag through a list inside options', 'a.js', `const args = ['--mute-audio'];\nconst opts = { headless: true, args };\n${go('chromium', '{ ...opts, timeout: 5 }')}`],
    ['Python with the flag', 'a.py', `from playwright.sync_api import chromium\nb = chromium.lau${'nch'}(args=['--mute-audio'])  # it's muted\n`],
    ['a command over two lines', 'a.sh', `google-chrome ${head} \\\n  --mute-audio\n`],
    ['a variable set inside a function', 'a.py', `from playwright.sync_api import chromium\ndef main():\n    args = ['--mute-audio']\n    b = chromium.lau${'nch'}(args=args)\n`],
    ['a variable declared first and set after', 'a.js', `let args;\nargs = ['--mute-audio'];\n${go('chromium', '{ args }')}`],
    ['a condition on something else', 'a.js', go('chromium', "{ headless: show ? false : true, args: ['--no-sandbox', '--mute-audio'] }")],
    ['a list that is added to', 'a.js', go('chromium', "{ args: [...base, '--mute-audio'] }")],
    ['a config whose projects are all muted', 'playwright.config.ts', "const args = ['--mute-audio'];\nexport default { use: { launchOptions: { args } }, projects: [{ name: 'a', use: { launch" + "Options: { args: ['--no-sandbox', ...args] } } }] };\n"],
    ['a reasoned exception', 'a.js', go('chromium', '').replace('const b', '// sound-ok: records the page sound\nconst b')],
    ['prose in Markdown', 'a.md', `Start it with chromium.lau${'nch'}() first.\n`],
    ['a program that is no browser', 'a.js', `const { electron } = require('playwright');\nawait electron.lau${'nch'}({});\n`],
];

console.log('can be heard');
for (const [name, file, text] of LOUD) { const r = judge(file, text); check(`${name}: found, exit 1`, r.code === 1 && r.findings.length >= 1, r); }
console.log('\nmuted');
for (const [name, file, text] of QUIET) { const r = judge(file, text); check(`${name}: nothing, exit 0`, r.code === 0 && r.findings.length === 0, r); }
console.log('\nthe verdict itself');
{ const r = judge('a.js', go('chromium', ''), true); check('a script not added to git yet is judged too', r.code === 1, r); }
check('--root without a folder is exit 2', spawnSync(process.execPath, [CHECK, '--root'], { windowsHide: true }).status === 2 && spawnSync(process.execPath, [CHECK, '--root', path.join(tmp, 'nowhere')], { windowsHide: true }).status === 2);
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
