#!/usr/bin/env node
'use strict';
/**
 * test-agents-linux.js - the rule that lets jobs run, and the watcher that applies it, without WSL.
 * The scripts for the Linux side run here too, against stand-ins for systemctl and systemd-run. What only
 * the real system can show is in docs/agents-linux.md.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const script = path.join(__dirname, 'agents-linux', 'agents-linux.js');
const { writeJson, parseList, findGame, decide, parseStatus, receipt, ONLY_INSIDE, STALE_MS } = require(script);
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
check('pauses when the look saw no program at all', decide({ ...ok, paths: [] }).word === 'pause');
check('pauses on an old look', decide({ ...ok, pathsAgeMs: STALE_MS + 1 }).word === 'pause');
check('pauses on a look without a time', decide({ ...ok, pathsAgeMs: NaN }).word === 'pause');

const st = parseStatus('frozen 1\nmemory 1048576\ndisk 99\njob agents-test-12.service\nend\n');
check('a cut-off status is no answer', st.ok && !parseStatus('frozen 0\nmemory 5\n').ok && !parseStatus('').ok);
check('status line by line', st.frozen && st.memory === 1048576 && st.disk === 99 && st.jobs[0] === 'agents-test-12', st);
check('status of a machine without jobs', parseStatus('frozen 0\nmemory\ndisk 5\n').jobs.length === 0);

const sha = 'a'.repeat(40); const tree = 'b'.repeat(40);
const text = (head, changed = 0, neu = 0) => `head ${head}\ntree ${tree}\nchanged ${changed}\nnew ${neu}\n`;
const rec = (o) => receipt({ kind: 'test', sha, code: 0, status: 0, text: text(sha), ...o });
check('a green run stays green', rec({}).code === 0 && rec({}).head === sha && !rec({}).keep, rec({}));
check('a red run keeps its code', rec({ code: 7 }).code === 7);
check('no exit code is red', rec({ code: null }).code === 1);
check('green for another commit is red', rec({ text: text('c'.repeat(40)) }).code === 1);
check('green without a readable commit is red', rec({ status: 1, text: '' }).code === 1 && rec({ text: '' }).code === 1);
check('a thread with edits keeps its folder', /2 changed/.test(rec({ kind: 'thread', text: text(sha, 2) }).keep));
check('a thread with commits keeps its folder', rec({ kind: 'thread', text: text('c'.repeat(40), 0, 1) }).keep !== '' && rec({ kind: 'thread', text: text('c'.repeat(40), 0, 1) }).code === 0);
check('a thread that could not be read keeps its folder', rec({ kind: 'thread', status: 1, text: '' }).keep !== '');
check('a clean thread folder goes', rec({ kind: 'thread' }).keep === '');

const setup = fs.readFileSync(path.join(__dirname, 'agents-linux', 'setup.sh'), 'utf8').replace(/\r\n/g, '\n');
check('the shared list is hidden before any package', setup.indexOf('enable --now agents-leave-shared-list') > 0 && setup.indexOf('enable --now agents-leave-shared-list') < setup.indexOf('apt-get'));
check('Windows drives and programs are off', /\[automount\]\nenabled=false/.test(setup) && /\[interop\]\nenabled=false\nappendWindowsPath=false/.test(setup));
const code = fs.readFileSync(script, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
check('never stops the other Linux systems', !/--shutdown|wslconfig/.test(code));

// On Windows plain "bash" can be the one that starts Linux, so take the one that came with git.
function findBash() {
  if (process.platform !== 'win32') return 'bash';
  const at = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).stdout.trim();
  return path.resolve(at, '..', '..', '..', 'bin', 'bash.exe');
}
const bash = findBash();
const unix = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`);
/** One of the scripts that setup.sh writes, with its fixed places moved into a folder of the test. */
function script2(name, root) {
  const m = new RegExp(`cat > /usr/local/sbin/${name} <<'EOF'\\n([\\s\\S]*?)\\nEOF\\n`).exec(setup);
  const s = m ? m[1].replace(/\/run\//g, `${root}/run/`).replace(/\/sys\/fs\/cgroup\/agents\.slice/g, `${root}/roof`).replace(/\+?\/usr\/local\/sbin\//g, `${root}/`) : 'exit 99';
  fs.writeFileSync(path.join(root.win, name), `${s}\n`, { mode: 0o755 });
}
function machine(tmp, name) {
  const win = path.join(tmp, name); const root = Object.assign(new String(unix(win)), { win });
  for (const d of ['run', 'roof', 'bin']) fs.mkdirSync(path.join(win, d), { recursive: true });
  for (const s of ['agents-run', 'agents-end', 'agents-guard']) script2(s, root);
  const exe = (n, t) => fs.writeFileSync(path.join(win, 'bin', n), `#!/bin/bash\n${t}\n`, { mode: 0o755 });
  // Like the real one: 0 for a job that a stop signal ended, and the true reason only for ExecStopPost.
  exe('systemd-run', `for a; do case "$a" in --property=ExecStopPost=*) post="${'$'}{a#*ExecStopPost=}";; esac; done
cmd="${'$'}{!#}"
bash -c "$cmd" & p=$!
while kill -0 $p 2>/dev/null; do [ ! -e ${root}/run/stop ] || { kill $p; EXIT_CODE=killed EXIT_STATUS=TERM bash $post; exit 0; }; sleep 0.1; done
wait $p; c=$?
case "$cmd" in *SILENT*) exit 0;; esac
EXIT_CODE=exited EXIT_STATUS=$c bash $post; exit $c`);
  exe('systemctl', `case "$1" in
stop) touch ${root}/run/stop;;
freeze) echo x >> ${root}/asked; [ "$(wc -l < ${root}/asked)" -lt 2 ] || { echo 'frozen 1' > ${root}/roof/cgroup.events; echo 1 > ${root}/roof/cgroup.freeze; };;
thaw) echo 'frozen 0' > ${root}/roof/cgroup.events; echo 0 > ${root}/roof/cgroup.freeze;; esac`);
  const env = { ...process.env, AGENTS_LIMIT_S: '' };
  const go = (line, extra = {}) => `export PATH="${root}/bin:$PATH"; ${line}`;
  return { root, win, env, go, job: (kind, cmd, extra) => new Promise((resolve) => {
    let err = ''; const c = spawn(bash, ['-c', go(`exec bash ${root}/agents-run ${kind} / '${cmd}'`)], { windowsHide: true, env: { ...env, ...extra }, stdio: ['ignore', 'ignore', 'pipe'] });
    c.stderr.on('data', (d) => { err += d; }); c.on('close', (code) => resolve({ code, err })); }) };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-linux-'));
  const f = (n) => path.join(tmp, n);
  fs.mkdirSync(f('state')); fs.mkdirSync(f('own'));
  // A folder in the place of the file refuses the replacement on every system, as an open file does on Windows.
  fs.mkdirSync(f('busy/x'), { recursive: true });
  check('a refused state write is no crash', writeJson(f('busy'), {}) === false && !fs.readdirSync(tmp).some((n) => /tmp$/.test(n)), fs.readdirSync(tmp));
  check('a normal state write', writeJson(f('fine'), { a: 1 }) === true && JSON.parse(fs.readFileSync(f('fine'), 'utf8')).a === 1);

  // One job after another way to end, at the same time.
  const on = (n) => { const m = machine(tmp, n); fs.writeFileSync(path.join(m.win, 'run/agents-on'), ''); return m; };
  const [green, red, slow, silent, offNow, paused] = await Promise.all([
    on('m1').job('test', 'exit 0'), on('m2').job('test', 'exit 7'),
    on('m3').job('test', 'sleep 60', { AGENTS_LIMIT_S: '5' }), on('m4').job('test', ': SILENT'),
    machine(tmp, 'm5').job('test', 'exit 0'),
    (() => { const m = on('m6'); return m.job('test', `echo 1 > ${m.root}/run/agents-pauses; exit 1`); })(),
  ]);
  check('a job that ends with 0 is green', green.code === 0, green);
  check('a red job keeps its code', red.code === 7, red);
  check('a job stopped at its time limit is red', slow.code === 124, slow);
  check('a job without a reported end is red', silent.code === 137, silent);
  check('no job starts while the machine is paused', offNow.code === 75, offNow);
  check('red after a pause is no result', paused.code === 75, paused);

  // systemd refuses the first freeze here, and the direct way is a plain file that freezes nothing.
  const g = machine(tmp, 'g1');
  const gp = spawn(bash, ['-c', g.go(`exec bash ${g.root}/agents-guard`)], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const events = () => { try { return fs.readFileSync(path.join(g.win, 'roof/cgroup.events'), 'utf8').trim(); } catch { return ''; } };
  gp.stdin.write('run\n'); check('guard lets jobs run', await until(() => events() === 'frozen 0'), events());
  gp.stdin.write('pause\n'); await sleep(1500); check('the stand-in refused the first freeze', events() === 'frozen 0', events());
  gp.stdin.write('pause\n'); check('the guard freezes again until it holds', await until(() => events() === 'frozen 1'), events());
  gp.stdin.write('run\n'); check('guard lets them go on', await until(() => events() === 'frozen 0'), events());
  gp.stdin.end(); check('a closed line freezes', await until(() => events() === 'frozen 1'), events());

  // What only exists inside, with real git.
  const home = path.join(tmp, 'agent'); const gitIn = (cwd, ...a) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8', windowsHide: true });
  const bare = path.join(home, 'repos/p.git'); const wt = path.join(home, 'work/p-1');
  fs.mkdirSync(path.join(home, 'work'), { recursive: true }); fs.mkdirSync(bare, { recursive: true });
  const only = () => { const r = spawnSync(bash, ['-s'], { input: ONLY_INSIDE.replace(/\/srv\/agent/g, unix(home)), encoding: 'utf8', windowsHide: true }); return r.status === 0 ? r.stdout.trim() : `status ${r.status} ${r.stderr}`; };
  gitIn(bare, 'init', '-q', '--bare'); const t0 = gitIn(bare, 'mktree').stdout.trim() || gitIn(bare, 'hash-object', '-t', 'tree', '-w', '--stdin').stdout.trim();
  const c0 = gitIn(bare, 'commit-tree', '-m', 'x', t0).stdout.trim(); gitIn(bare, 'update-ref', `refs/sent/${c0}`, c0); gitIn(bare, 'worktree', 'add', '-q', '--detach', wt, c0);
  check('sent work is not reported', only() === '', only());
  fs.writeFileSync(path.join(wt, 'a'), '1'); check('an edit is reported', /p-1: 1 changed files, 0 commits/.test(only()), only());
  gitIn(wt, 'checkout', '-q', '-b', 'mine'); gitIn(wt, 'add', 'a'); gitIn(wt, 'commit', '-q', '-m', 'y');
  check('a commit on a branch made inside is reported', /p-1: 0 changed files, 1 commits/.test(only()), only());
  gitIn(bare, 'worktree', 'remove', '--force', wt); check('it is still reported without its folder', /p\.git: 1 commits/.test(only()), only());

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
