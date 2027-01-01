#!/usr/bin/env node
'use strict';
/**
 * agents-linux.js - a closed-off Linux on this PC for tests and, later, one code thread.
 *
 *   on | off [--now] | status [--json] | remove [--yes]        the four commands a person needs
 *   create                                                  make it, or repair one that is there
 *   test <repo folder> [ref]                                install and full test at that commit
 *   run <test|thread|browser> <repo folder> <ref> -- <command>
 *
 * WHY. [measured 2027-01-01] the same file work takes several times longer on Windows than in Linux on
 * its own disk. docs/agents-linux.md holds the numbers and what they were measured on.
 *
 * WHAT "ON" MEANS. A hidden watcher looks every five seconds whether PC-QUIET.md exists or a game runs,
 * and tells the Linux side "run" or "pause". The Linux side freezes every job on "pause", and also when
 * the watcher falls silent: nobody looking may never mean nobody playing. Jobs continue where they stood.
 *
 * WHAT GOES IN AND OUT. Code goes in as a git bundle over a pipe, output comes back over the same pipe.
 * No Windows drive is mounted there. Only commits are sent, with their history: no loose file, no .env that
 * git ignores, no token. A secret that was ever committed goes along with its commit.
 *
 * It never runs `wsl --shutdown` and never edits .wslconfig: other Linux systems run beside this one.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const NAME = 'agents';
const IMAGE = 'Ubuntu-26.04';
const NODE_VERSION = '24.22.3';
const TOTAL_MEM = '14G';
const TOTAL_CPU = '1200%';
const DISK_MAX = '24GB';
const KEEP_FREE_C_GB = 36;
const RUN_NEEDS_C_GB = 2; // the swap file that all Linux systems share lies on C, and one run may grow it
const TICK_MS = 5000;
const STALE_MS = 30000;

const fleet = process.env.AUTODEV_STATE_DIR || path.join(os.homedir(), '.claude', 'autodev', 'state');
const dir = process.env.AGENTS_LINUX_DIR || path.join(os.homedir(), '.claude', 'autodev', 'agents-linux');
const stateFile = path.join(dir, 'state.json');
const wantFile = path.join(dir, 'want');
const place = process.env.AGENTS_LINUX_PLACE || 'F:\\wsl\\agents';

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
/** False when it could not be written now. Windows refuses to replace a file while another program reads it. */
function writeJson(f, v) {
  const t = `${f}.${process.pid}.tmp`;
  try { fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, f); return true; } catch { fs.rmSync(t, { force: true }); return false; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s || '').replace(/\0/g, '').split(/\r?\n/).filter((l) => !/^wsl: Failed to start the systemd user session/.test(l)).join('\n').trim();
// WSL_UTF8 makes wsl.exe itself answer in UTF-8.
const env = { ...process.env, WSL_UTF8: '1' };
const wsl = (args, opt = {}) => spawnSync('wsl.exe', args, { windowsHide: true, encoding: 'utf8', env, maxBuffer: 1 << 28, timeout: 120000, ...opt });
const inside = (user, script, opt = {}) => wsl(['-d', NAME, '-u', user, '--cd', '/', '--', 'bash', '-s'], { input: script, ...opt });
const ps = (command, opt = {}) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, encoding: 'utf8', timeout: 60000, ...opt });
const quote = (s) => `'${String(s).replace(/'/g, `'"'"'`)}'`;

/** The state of every Linux system, from `wsl -l -v`. */
function parseList(text) {
  const out = {};
  for (const line of clean(text).split('\n').slice(1)) {
    const m = /^\s*\*?\s*(\S+)\s+(\S.*?)\s+(\d)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}
/** The state of our own system: '' when it is not there, null when Windows gave no answer. */
function find() {
  const r = wsl(['-l', '-v']);
  return r.status === 0 && r.stdout ? parseList(r.stdout)[NAME] || '' : null;
}
const BLIND = 'Windows did not say which Linux systems there are. Nothing was changed. Try again.';

const GAME_FOLDER = /\\steamapps\\common\\|\\XboxGames\\|\\Epic Games\\(?!Launcher\\)|\\GOG Galaxy\\Games\\|\\GOG Games\\|\\Riot Games\\(?!Riot Client\\)|\\EA Games\\|\\Ubisoft Game Launcher\\games\\|-Win(64|GDK)-Shipping\.exe$/i;

/** Which of these running programs is a game. `play` is the same settings block play-watch reads. */
function findGame(paths, play = {}) {
  const hit = (list, p) => (Array.isArray(list) ? list : []).some((g) => p.toLowerCase().includes(String(g).toLowerCase()));
  return paths.find((p) => !hit(play.notGames, p) && (hit(play.games, p) || GAME_FOLDER.test(p))) || null;
}

/** One look: may jobs run now? An answer that could not be read counts as no. */
function decide({ quietFile, paths, pathsAgeMs, play }) {
  if (quietFile) return { word: 'pause', why: 'PC-QUIET.md exists' };
  if (!paths || !paths.length || !(pathsAgeMs <= STALE_MS)) return { word: 'pause', why: 'cannot see which programs run' };
  const game = findGame(paths, play);
  if (game) return { word: 'pause', why: `a game runs: ${path.win32.basename(game)}` };
  return { word: 'run', why: 'no game, no PC-QUIET.md' };
}

const freeGb = (p) => { try { const s = fs.statfsSync(p); return Math.round((s.bavail * s.bsize) / 2 ** 30); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function watcher() {
  const s = readJson(stateFile);
  return s && Date.now() - s.at < STALE_MS && alive(s.pid) ? s : null;
}

async function watch() {
  if (watcher()) return 0;
  let paths = null; let seen = 0; let buf = ''; let done = false; let last = ''; let told = 0;
  const look = process.env.AGENTS_LINUX_LOOK
    ? spawn(process.execPath, [process.env.AGENTS_LINUX_LOOK], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    : spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'look.ps1'), '-EveryMs', String(TICK_MS)], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  look.stdout.setEncoding('utf8');
  look.stdout.on('data', (d) => { buf += d; const p = buf.split(/\r?\n/); buf = p.pop(); if (p.length) { paths = p.pop().split('|').filter(Boolean); seen = Date.now(); } });
  const guardCmd = process.env.AGENTS_LINUX_GUARD ? [process.execPath, [process.env.AGENTS_LINUX_GUARD]] : ['wsl.exe', ['-d', NAME, '-u', 'root', '--cd', '/', '--', '/usr/local/sbin/agents-guard']];
  const guard = spawn(guardCmd[0], guardCmd[1], { windowsHide: true, env, stdio: ['pipe', 'ignore', 'ignore'] });
  guard.on('exit', () => { done = true; });
  guard.on('error', () => { done = true; });
  guard.stdin.on('error', () => { done = true; });
  look.on('error', () => {});
  const from = Date.now();
  try { while (!done) {
    let want = null; try { want = fs.readFileSync(wantFile, 'utf8').trim(); } catch { /* removed: stop */ }
    if (want !== 'on') break;
    const play = (readJson(path.join(fleet, 'pc-balance.json')) || {}).play || {};
    const d = decide({ quietFile: fs.existsSync(path.join(fleet, 'PC-QUIET.md')), paths, pathsAgeMs: Date.now() - seen, play });
    if (!paths && Date.now() - from < STALE_MS) d.why = 'starting';
    if (d.word !== last || Date.now() - told >= TICK_MS) { guard.stdin.write(`${d.word}\n`); told = Date.now(); }
    if (d.word !== last) try { fs.appendFileSync(path.join(dir, 'log'), `${new Date().toISOString()} ${d.word} ${d.why}\n`); } catch { /* a full drive must not end the watch */ }
    last = d.word;
    writeJson(stateFile, { pid: process.pid, at: Date.now(), word: d.word, why: d.why });
    await sleep(1000);
  } } finally {
    // Whatever ended the loop, neither helper may keep this process alive.
    try { guard.stdin.end('stop\n'); } catch { /* gone */ }
    look.kill();
    for (let i = 0; i < 20 && guard.exitCode === null && guard.signalCode === null; i++) await sleep(500);
    guard.kill();
    fs.rmSync(stateFile, { force: true });
  }
  return 0;
}

async function on() {
  const s = find();
  if (s === null) { console.log(BLIND); return 2; }
  if (!s) { console.log('There is no agents Linux on this PC. Make it with: create'); return 2; }
  const c = freeGb('C:\\');
  if (c === null || c < KEEP_FREE_C_GB) { console.log(`Drive C has ${c} GB free and ${KEEP_FREE_C_GB} must stay free. Not switched on.`); return 2; }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(wantFile, 'on\n');
  if (!watcher()) {
    const vbs = path.join(os.homedir(), '.claude', 'scripts', 'run-hidden.vbs');
    if (!fs.existsSync(vbs)) { console.log(`Not switched on: ${vbs} is missing.`); return 2; }
    spawnSync('wscript.exe', [vbs, process.execPath, __filename, 'watch'], { windowsHide: true });
  }
  for (let i = 0; i < 80; i++) { const s = watcher(); if (s && s.why !== 'starting') { console.log(`On. ${s.word === 'run' ? 'Jobs may run' : 'Jobs are paused'}: ${s.why}.`); return 0; } await sleep(500); }
  console.log('The watcher did not answer within 40 seconds. Jobs stay paused.');
  return 1;
}

const STATUS = `s=/sys/fs/cgroup/agents.slice
echo "frozen $(grep -c 'frozen 1' $s/cgroup.events 2>/dev/null)"
echo "memory $(cat $s/memory.current 2>/dev/null)"
echo "disk $(df --output=used -B1 / | tail -1)"
systemctl list-units --no-legend --plain 'agents-*.service' | grep -v leave-shared | awk '{print "job " $1}'
echo end`;

/** What the Linux side says about itself. */
function parseStatus(text) {
  const r = { ok: false, frozen: false, memory: 0, disk: 0, jobs: [] };
  for (const l of clean(text).split('\n')) {
    const [k, v] = l.trim().split(/\s+/);
    if (k === 'frozen') r.frozen = v === '1';
    else if (k === 'memory' || k === 'disk') r[k] = Number(v) || 0;
    else if (k === 'job' && v) r.jobs.push(v.replace(/\.service$/, ''));
    else if (k === 'end') r.ok = true;
  }
  return r;
}

function look() {
  const s = find();
  const w = watcher();
  const r = { blind: s === null, exists: !!s, running: s === 'Running', watcher: !!w, state: s === null ? 'unknown, Windows did not answer' : !s ? 'not there' : !w ? 'off' : w.word === 'run' ? 'on' : 'paused', why: w ? w.why : '', freeC: freeGb('C:\\'), freeF: freeGb(path.parse(place).root), file: 0, inside: null };
  try { r.file = +(fs.statSync(path.join(place, 'ext4.vhdx')).size / 2 ** 30).toFixed(1); } catch { /* none */ }
  // Without the last line the answer was cut off, and a missing job would look like no job.
  if (r.running) { const i = parseStatus(inside('root', STATUS).stdout); if (i.ok) r.inside = i; else r.blind = true; }
  return r;
}

function status(json) {
  const r = look();
  if (json) { console.log(JSON.stringify(r)); return 0; }
  const gb = (n) => (n / 2 ** 30).toFixed(1);
  console.log(`agents: ${r.state}${r.why ? ` (${r.why})` : ''}`);
  if (r.inside) console.log(`jobs: ${r.inside.jobs.length ? r.inside.jobs.join(', ') : 'none'}, ${gb(r.inside.memory)} of ${parseInt(TOTAL_MEM, 10)} GB memory`);
  if (r.inside && r.inside.jobs.length && r.state === 'paused' && !r.inside.frozen) console.log('WARNING: the jobs do not stand still yet.');
  if (r.running && !r.inside) console.log('jobs: unknown, Linux did not answer');
  if (r.exists) console.log(`disk file: ${r.file} GB of at most ${parseInt(DISK_MAX, 10)} GB, in ${place}`);
  console.log(`free: C ${r.freeC} GB, ${path.parse(place).root[0]} ${r.freeF} GB`);
  return 0;
}

async function off(now) {
  const r = look();
  if (r.blind && !(now && r.exists)) { console.log(r.exists ? 'Could not see whether a job runs. Nothing was changed. To stop it anyway: off --now' : BLIND); return 2; }
  if (!r.exists) { console.log('There is no agents Linux on this PC.'); return 0; }
  if (r.inside && r.inside.jobs.length && !now) { console.log(`Still working: ${r.inside.jobs.join(', ')}. To stop it anyway: off --now`); return 3; }
  fs.rmSync(wantFile, { force: true });
  for (let i = 0; i < 20 && watcher(); i++) await sleep(500);
  if (r.running) wsl(['--terminate', NAME]);
  const s = find();
  console.log(s === 'Stopped' ? 'Off. It uses no memory and no processor now.' : `It did not stop, its state is ${s || 'unknown'}.`);
  return s === 'Stopped' ? 0 : 1;
}

// A job can write into its repository's settings. The steps around a job must not start programs named there.
const GIT_SAFE = 'g() { GIT_CONFIG_GLOBAL=/dev/null git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }';

/** Commits and edits that exist only inside. What was sent from Windows stands under refs/sent, where no job commits. */
const ONLY_INSIDE = `${GIT_SAFE}
cd /srv/agent/work || exit 1
for d in */; do [ -e "$d/.git" ] || continue
if s=$(g -C "$d" status --porcelain 2>/dev/null); then n=$(printf '%s' "$s" | grep -c .); else n='?'; fi
c=$(g -C "$d" rev-list --count HEAD --not --glob='refs/sent/*' 2>/dev/null || echo '?')
[ "$n$c" = "00" ] || echo "\${d%/}: $n changed files, $c commits"; done
cd /srv/agent/repos || exit 1
for d in */; do [ -d "$d/objects" ] || continue
c=$(g -C "$d" rev-list --count --all --not --glob='refs/sent/*' 2>/dev/null || echo '?')
[ "$c" = 0 ] || echo "\${d%/}: $c commits on branches or in a stash"; done`;

async function remove(yes, loseWork) {
  const there = find();
  if (there === null) { console.log(BLIND); return 2; }
  if (!there) { console.log('There is no agents Linux on this PC.'); return 0; }
  const key = ps(`(Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\* | Where-Object DistributionName -eq '${NAME}').BasePath`);
  const at = clean(key.stdout).replace(/^\\\\\?\\/, '');
  if (at.toLowerCase() !== place.toLowerCase()) { console.log(`Refused: Windows keeps it in ${at || 'an unknown folder'}, not in ${place}.`); return 2; }
  const q = inside('agent', ONLY_INSIDE);
  if (q.status !== 0) { console.log('Refused: could not look whether unsaved work is inside.'); return 2; }
  const work = clean(q.stdout);
  console.log(`This deletes the agents Linux and everything in it, for good.\n${work ? `Only in there:\n${work}` : 'No unsaved work inside.'}`);
  if (!yes || (work && !loseWork)) { console.log(`Nothing was deleted. To do it: remove --yes${work ? ' --lose-work' : ''}`); return 3; }
  const o = await off(true); if (o) return o;
  const u = wsl(['--unregister', NAME]);
  for (const d of [place, path.dirname(place)]) { try { fs.rmdirSync(d); } catch { /* not empty: others live there */ } }
  fs.rmSync(dir, { recursive: true, force: true });
  const left = [find() !== '' && 'the Linux itself', fs.existsSync(place) && place, fs.existsSync(dir) && dir].filter(Boolean);
  console.log(left.length ? `Left behind: ${left.join(', ')}. ${clean(u.stdout)}` : 'Removed. Nothing of it is left.');
  return left.length ? 1 : 0;
}

function create() {
  const there = find();
  if (there === null) { console.log(BLIND); return 2; }
  if (there && (watcher() || there === 'Running')) { console.log('It is there and on. To set it up again, switch it off first: off'); return 2; }
  const c = freeGb('C:\\'); const f = freeGb(path.parse(place).root);
  if (c < KEEP_FREE_C_GB || (!there && f < parseInt(DISK_MAX, 10) + 10)) { console.log(`Not enough space: C ${c} GB free, ${place[0]} ${f} GB free.`); return 2; }
  const mk = there ? { stdout: '', stderr: '' } : wsl(['--install', IMAGE, '--name', NAME, '--location', place, '--vhd-size', DISK_MAX, '--no-launch'], { timeout: 900000 });
  if (!find()) { console.log(`Not created: ${clean(mk.stdout + mk.stderr).slice(-300)}`); return 1; }
  const setup = fs.readFileSync(path.join(__dirname, 'setup.sh'), 'utf8').replace(/\r/g, '');
  const r = wsl(['-d', NAME, '-u', 'root', '--cd', '/', '--', 'bash', '-s', NODE_VERSION, TOTAL_MEM, TOTAL_CPU], { input: setup, timeout: 900000 });
  console.log(clean(r.stdout).split('\n').pop());
  if (r.status !== 0) { console.log(`Setup failed: ${clean(r.stderr).slice(-400)}`); return 1; }
  wsl(['--terminate', NAME]);
  return 0;
}

const git = (cwd, args, opt = {}) => spawnSync('git', ['-C', cwd, ...args], { windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 30, ...opt });

/** Sends one commit and its history, leaving out what is already there. */
function send(repo, sha, name) {
  const bare = `/srv/agent/repos/${name}.git`;
  const have = clean(inside('agent', `${GIT_SAFE}\n[ -d ${bare} ] || git init -q --bare ${bare}\ng -C ${bare} for-each-ref --format='%(objectname)' refs/sent`).stdout).split('\n').filter((x) => /^[0-9a-f]{40}$/.test(x));
  if (have.includes(sha)) return null;
  const known = have.filter((x) => git(repo, ['cat-file', '-e', `${x}^{commit}`]).status === 0).map((x) => `^${x}`);
  // A bundle needs a name for the commit, and the repository of the caller should not get a new one.
  const tmp = path.join(os.tmpdir(), `agents-send-${process.pid}.git`);
  try {
    let r = spawnSync('git', ['init', '-q', '--bare', tmp], { windowsHide: true, encoding: 'utf8' });
    const common = clean(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout);
    fs.writeFileSync(path.join(tmp, 'objects', 'info', 'alternates'), `${common}/objects\n`);
    r = git(tmp, ['update-ref', 'refs/heads/in', sha]);
    if (r.status !== 0) return `cannot name ${sha}: ${r.stderr}`;
    // Over stdin: a few hundred known commits are more than a Windows command line holds.
    r = git(tmp, ['bundle', 'create', '-q', '-', '--stdin'], { encoding: 'buffer', input: `${['refs/heads/in', ...known].join('\n')}\n` });
    if (r.status !== 0) return `bundle: ${String(r.stderr)}`;
    const w = wsl(['-d', NAME, '-u', 'agent', '--cd', '/srv/agent', '--', 'sh', '-c', `cat > in-${process.pid}.bundle`], { input: r.stdout, timeout: 600000 });
    if (w.status !== 0) return `sending: ${clean(w.stderr)}`;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  const f = inside('agent', `${GIT_SAFE}\ncd ${bare} && g fetch -q ../../in-${process.pid}.bundle refs/heads/in:refs/sent/${sha}; r=$?; rm -f ../../in-${process.pid}.bundle; exit $r`);
  return f.status === 0 ? null : `unpacking: ${clean(f.stderr)}`;
}

async function run(kind, repo, ref, command) {
  const top = clean(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout);
  const sha = clean(git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]).stdout);
  if (!/^[0-9a-f]{40}$/.test(sha) || !top) { console.error(`No commit ${ref} in ${repo}.`); return 2; }
  const w = watcher();
  if (!w) { console.error('The agents Linux is off. Switch it on first: on'); return 2; }
  if (w.word !== 'run') { console.error(`Paused: ${w.why}. Not started.`); return 75; }
  const c = freeGb('C:\\');
  if (c === null || c < KEEP_FREE_C_GB + RUN_NEEDS_C_GB) { console.error(`Drive C has ${c} GB free. A run needs ${RUN_NEEDS_C_GB} and ${KEEP_FREE_C_GB} must stay free. Not started.`); return 75; }
  const name = path.basename(path.dirname(top)).replace(/[^\w.-]/g, '_');
  const bad = send(repo, sha, name);
  if (bad) { console.error(bad); return 2; }
  const work = `/srv/agent/work/${name}-${sha.slice(0, 8)}-${process.pid}`;
  const bare = `/srv/agent/repos/${name}.git`;
  const made = inside('agent', `${GIT_SAFE}\ng -C ${bare} worktree add -q --detach ${work} ${sha}`);
  if (made.status !== 0) { console.error(clean(made.stderr)); return 2; }
  const started = Date.now();
  const code = await new Promise((resolve) => {
    const c = spawn('wsl.exe', ['-d', NAME, '-u', 'root', '--cd', '/', '--', 'bash', '-s'], { windowsHide: true, env, stdio: ['pipe', 'inherit', 'pipe'] });
    c.stderr.setEncoding('utf8'); c.stderr.on('data', (d) => { const t = clean(d); if (t) process.stderr.write(`${t}\n`); });
    c.stdin.end(`exec agents-run ${kind} ${work} ${quote(command)} </dev/null\n`);
    c.on('exit', resolve); c.on('error', () => resolve(2));
  });
  const seconds = Math.round((Date.now() - started) / 1000);
  // Any question to a stopped Linux would start it again.
  if (!fs.existsSync(wantFile) || find() !== 'Running') { console.error(`agents-linux: it was switched off during the run, no result after ${seconds} seconds`); return 75; }
  const end = inside('agent', `${GIT_SAFE}
cd ${work} || exit 1
echo "head $(g rev-parse HEAD)"; echo "tree $(g rev-parse 'HEAD^{tree}')"
s=$(g status --porcelain) || exit 1
echo "changed $(printf '%s' "$s" | grep -c .)"; echo "new $(g rev-list --count HEAD --all --not --glob='refs/sent/*')"`);
  const r = receipt({ kind, sha, code, status: end.status, text: end.stdout });
  if (r.keep) console.log(`agents-linux: work stays in ${work} (${r.keep})`);
  else inside('agent', `${GIT_SAFE}\ng -C ${bare} worktree remove --force ${work}`);
  if (r.why) console.error(`agents-linux: ${r.why}`);
  console.log(`agents-linux: commit ${r.head} tree ${r.tree} changed ${r.changed} seconds ${seconds} exit ${r.code}`);
  return r.code;
}

/** What a run may claim. Green needs the job's own 0 and the commit that was asked for. */
function receipt({ kind, sha, code, status, text }) {
  const v = {}; for (const l of clean(text).split('\n')) { const [k, x] = l.trim().split(/\s+/); if (k) v[k] = x; }
  const r = { code: Number.isInteger(code) ? code : 1, head: v.head || 'unknown', tree: v.tree || 'unknown', changed: v.changed || 'unknown', keep: '', why: '' };
  const read = status === 0 && /^[0-9a-f]{40}$/.test(r.head) && /^[0-9a-f]{40}$/.test(r.tree) && v.changed !== undefined;
  if (!read) r.why = 'could not read back which commit was tested';
  else if (kind !== 'thread' && r.head !== sha) r.why = `the job moved to another commit, ${sha} was asked for`;
  if (r.why && r.code === 0) r.code = 1;
  if (kind === 'thread' && !(read && v.changed === '0' && v.new === '0')) r.keep = read ? `${v.changed} changed files, ${v.new || '?'} new commits` : 'not read';
  return r;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (f) => rest.includes(f);
  if (cmd === 'on') return on();
  if (cmd === 'off') return off(flag('--now'));
  if (cmd === 'status') return status(flag('--json'));
  if (cmd === 'remove') return remove(flag('--yes'), flag('--lose-work'));
  if (cmd === 'create') return create();
  if (cmd === 'watch') return watch();
  if (cmd === 'test' && rest[0]) return run('test', rest[0], rest[1] || 'HEAD', 'npm ci --no-audit --no-fund && npm run gate');
  const cut = rest.indexOf('--');
  if (cmd === 'run' && cut === 3 && ['test', 'thread', 'browser'].includes(rest[0])) return run(rest[0], rest[1], rest[2], rest.slice(cut + 1).join(' '));
  console.log('agents-linux.js on | off [--now] | status [--json] | remove [--yes] | create | test <repo> [ref] | run <test|thread|browser> <repo> <ref> -- <command>');
  return 64;
}

module.exports = { writeJson, parseList, findGame, decide, parseStatus, receipt, ONLY_INSIDE, STALE_MS };
if (require.main === module) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 1; });
