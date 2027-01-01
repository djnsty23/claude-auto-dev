#!/usr/bin/env node
'use strict';
/**
 * test-agents-linux.js - the rule that lets jobs run, and the watcher that applies it, without WSL.
 * The Linux side itself (freeze, continue, remove) was proved live: docs/agents-linux.md.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const script = path.join(__dirname, 'agents-linux', 'agents-linux.js');
const { writeJson, parseList, findGame, decide, parseStatus, STALE_MS } = require(script);
let passed = 0; let failed = 0;
const check = (name, ok, got) => { if (ok) passed++; else { failed++; console.log(`FAIL ${name}${got === undefined ? '' : ` got ${JSON.stringify(got)}`}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(100); } return null; };

const list = parseList('  NAME                  STATE           VERSION\r\n* Ubuntu                Running         2\r\n  agents                Stopped         2\r\n');
check('list reads every system', list.Ubuntu === 'Running' && list.agents === 'Stopped' && Object.keys(list).length === 2, list);
check('empty list', Object.keys(parseList('')).length === 0);

const steam = 'D:\\SteamLibrary\\steamapps\\common\\Some Game\\game.exe';
const work = ['C:\\Windows\\explorer.exe', 'C:\\Program Files\\Image-Line\\FL Studio\\FL64.exe', 'C:\\Program Files (x86)\\Steam\\steam.exe', 'C:\\Program Files\\Epic Games\\Launcher\\Portal\\EpicGamesLauncher.exe', 'C:\\Riot Games\\Riot Client\\RiotClientServices.exe'];
check('work programs and launchers are no game', findGame(work) === null, findGame(work));
check('a game from a store folder', findGame([...work, steam]) === steam);
check('a game named in the settings', findGame(['E:\\x\\vodka.exe'], { games: ['\\vodka.exe'] }) === 'E:\\x\\vodka.exe');
check('a program excepted in the settings', findGame([steam], { notGames: ['\\some game\\'] }) === null);

const ok = { quietFile: false, paths: work, pathsAgeMs: 1000, play: {} };
check('runs when nothing speaks against it', decide(ok).word === 'run');
check('pauses on PC-QUIET.md', decide({ ...ok, quietFile: true }).word === 'pause');
check('pauses on a game', decide({ ...ok, paths: [steam] }).word === 'pause');
check('pauses before the first look', decide({ ...ok, paths: null }).word === 'pause');
check('pauses on an old look', decide({ ...ok, pathsAgeMs: STALE_MS + 1 }).word === 'pause');
check('pauses on a look without a time', decide({ ...ok, pathsAgeMs: NaN }).word === 'pause');

const st = parseStatus('frozen 1\nmemory 1048576\ndisk 99\njob agents-test-12.service\n');
check('status line by line', st.frozen && st.memory === 1048576 && st.disk === 99 && st.jobs[0] === 'agents-test-12', st);
check('status of a machine without jobs', parseStatus('frozen 0\nmemory\ndisk 5\n').jobs.length === 0);

const setup = fs.readFileSync(path.join(__dirname, 'agents-linux', 'setup.sh'), 'utf8');
check('the shared list is hidden before any package', setup.indexOf('enable --now agents-leave-shared-list') > 0 && setup.indexOf('enable --now agents-leave-shared-list') < setup.indexOf('apt-get'));
check('Windows drives and programs are off', /\[automount\]\nenabled=false/.test(setup) && /\[interop\]\nenabled=false\nappendWindowsPath=false/.test(setup));
const code = fs.readFileSync(script, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
check('never stops the other Linux systems', !/--shutdown|wslconfig/.test(code));

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-linux-'));
  const f = (n) => path.join(tmp, n);
  fs.mkdirSync(f('state')); fs.mkdirSync(f('own'));
  // A folder in the place of the file refuses the replacement on every system, as an open file does on Windows.
  fs.mkdirSync(f('busy/x'), { recursive: true });
  check('a refused state write is no crash', writeJson(f('busy'), {}) === false && !fs.readdirSync(tmp).some((n) => /tmp$/.test(n)), fs.readdirSync(tmp));
  check('a normal state write', writeJson(f('fine'), { a: 1 }) === true && JSON.parse(fs.readFileSync(f('fine'), 'utf8')).a === 1);
  fs.writeFileSync(f('paths'), work.join('|'));
  fs.writeFileSync(f('look.js'), `const fs=require('fs');setInterval(()=>{try{process.stdout.write(fs.readFileSync(${JSON.stringify(f('paths'))},'utf8')+'\\n')}catch{}},200)`);
  fs.writeFileSync(f('guard.js'), `const fs=require('fs');process.stdin.on('data',d=>fs.appendFileSync(${JSON.stringify(f('said'))},d));process.stdin.on('end',()=>process.exit(0))`);
  const env = { ...process.env, AUTODEV_STATE_DIR: f('state'), AGENTS_LINUX_DIR: f('own'), AGENTS_LINUX_LOOK: f('look.js'), AGENTS_LINUX_GUARD: f('guard.js') };
  const said = () => { try { return fs.readFileSync(f('said'), 'utf8').trim().split('\n'); } catch { return []; } };
  const last = () => said().slice(-1)[0];
  fs.writeFileSync(f('own/want'), 'on\n');
  const w = spawn(process.execPath, [script, 'watch'], { env, windowsHide: true, stdio: 'ignore' });
  let gone = false; w.on('exit', () => { gone = true; });
  try {
    check('watcher starts with pause', (await until(() => said()[0])) === 'pause', said());
    check('watcher then lets jobs run', await until(() => last() === 'run'), said());
    fs.writeFileSync(f('state/PC-QUIET.md'), 'x');
    check('PC-QUIET.md pauses', await until(() => last() === 'pause'), said());
    fs.rmSync(f('state/PC-QUIET.md'));
    check('it continues afterwards', await until(() => last() === 'run'), said());
    fs.writeFileSync(f('paths'), [...work, steam].join('|'));
    check('a game pauses', await until(() => last() === 'pause'), said());
    const s = JSON.parse(fs.readFileSync(f('own/state.json'), 'utf8'));
    check('the state says why', s.word === 'pause' && /game\.exe/.test(s.why), s);
    fs.writeFileSync(f('paths'), work.join('|'));
    check('it continues after the game', await until(() => last() === 'run'), said());
    const n = said().length;
    check('it keeps answering while nothing changes', await until(() => said().length > n, 9000), said());
    fs.rmSync(f('own/want'));
    check('off ends the watcher', await until(() => gone));
    check('its last word is stop', last() === 'stop', last());
    check('no state file stays', !fs.existsSync(f('own/state.json')));
  } finally {
    if (!gone) w.kill();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(`test-agents-linux: ${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
