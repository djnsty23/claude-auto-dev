#!/usr/bin/env node
'use strict';
// play-watch.exe: the quiet switch goes on for a person's game, off after it, and never
// touches a switch set by hand. Planted looks are replayed through the built program, so
// the rule that runs live is the rule graded here. The live part starts small busy
// programs of its own and looks at their priority. Windows only: it is a Windows program.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DIR = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'pc-balance');
const CSC = path.join(process.env.WINDIR || '', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const MARK = '<!-- set by play-watch -->';
let pass = 0;
let fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${got === undefined ? '' : `: ${JSON.stringify(got).slice(0, 400)}`}`); } };

if (process.platform !== 'win32' || !fs.existsSync(CSC)) {
    console.log('SKIP  play-watch is a Windows program: nothing of it is covered here');
    process.exitCode = 0;
} else main().catch((e) => { console.log(`  FAIL  suite threw: ${e.stack}`); process.exitCode = 1; });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'play-watch-'));
let exe;
let n = 0;
function state(config) {
    const d = path.join(tmp, `s${++n}`);
    fs.mkdirSync(d);
    if (config) fs.writeFileSync(path.join(d, 'pc-balance.json'), JSON.stringify(config));
    return d;
}
const sw = (d) => path.join(d, 'PC-QUIET.md');
const has = (d) => fs.existsSync(sw(d));

const CHAT = 'C:\\Program Files\\Chat\\chat.exe';
const STEAM = 'D:\\SteamLibrary\\steamapps\\common\\Some Game\\game.exe';
const OWN = 'C:\\work\\ourgame\\target\\ourgame.exe';
const CONFIG = { play: { ownFolders: ['\\work\\ourgame\\'] } };

/** `looks` from `from` for `seconds`, one every 5 s, each with the same fields. */
function span(from, seconds, fields) {
    const out = [];
    for (let t = from; t < from + seconds; t += 5) out.push({ T: t, Front: CHAT, Idle: 1, ...(typeof fields === 'function' ? fields(t) : fields) });
    return out;
}
function replay(d, looks) {
    const f = path.join(d, `looks${++n}.jsonl`);
    fs.writeFileSync(f, looks.map((l) => JSON.stringify(l)).join('\n'));
    const r = spawnSync(exe, ['--state', d, '--replay', f], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    if (r.status !== 0) throw new Error(`replay exit ${r.status} ${r.stderr}`);
    return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [t, playing, why, did] = l.split('\t'); return { t: Number(t), playing: playing === 'playing', why, did }; });
}
const firstOn = (ev) => { const e = ev.find((x) => x.playing); return e ? e.t : null; };

function rules() {
    console.log('\ngame on, game off');
    let d = state();
    let ev = replay(d, span(0, 60, { Front: STEAM }));
    check('a store game in front turns the switch on within 30 s', firstOn(ev) !== null && firstOn(ev) <= 30 && has(d), ev);
    check('the file carries the mark and says what may not start', has(d) && fs.readFileSync(sw(d), 'utf8').includes(MARK) && /test browsers/.test(fs.readFileSync(sw(d), 'utf8')));

    d = state();
    ev = replay(d, [...span(0, 60, { Front: STEAM }), ...span(60, 590, {})]);
    check('9 min 50 s after the game the switch is still on', has(d) && ev.every((e) => e.did !== 'switch off'), ev);
    d = state();
    ev = replay(d, [...span(0, 60, { Front: STEAM }), ...span(60, 620, {})]);
    const off = ev.find((e) => e.did === 'switch off');
    check('about 10 minutes after the game it goes off by itself', off && off.t >= 655 && off.t <= 665 && !has(d), ev);

    d = state();
    ev = replay(d, [...span(0, 60, { Front: STEAM }), ...span(60, 300, {}), ...span(360, 60, { Front: STEAM }), ...span(420, 500, {})]);
    check('a look at another window for 5 minutes changes nothing', has(d) && ev.length === 1, ev);

    d = state();
    ev = replay(d, [...span(0, 30, {}), { T: 30, Front: STEAM, Idle: 1 }, ...span(35, 60, {})]);
    check('a game window that flashes past once does not count', !has(d) && ev.length === 0, ev);

    d = state();
    ev = replay(d, span(0, 120, { Back: STEAM, BackGpu: 60 }));
    check('a game behind another window that uses the card counts', has(d), ev);
    d = state();
    ev = replay(d, span(0, 120, { Back: STEAM, BackGpu: 1 }));
    check('a game behind another window that does nothing does not', !has(d), ev);

    d = state();
    ev = replay(d, [...span(0, 60, { Front: STEAM }), ...span(60, 700, { Front: STEAM, Idle: 4 * 3600 })]);
    check('a game left open for hours without anyone does not hold the PC', !has(d), ev);
    d = state();
    ev = replay(d, span(0, 700, (t) => ({ Front: STEAM, Idle: 1800 + t })));
    check('control: half an hour without mouse or keyboard (a controller) still counts', has(d), ev);

    console.log('\nwhich program is a game');
    for (const [name, p] of [
        ['Steam', STEAM], ['Epic', 'E:\\Epic Games\\Some Game\\Binaries\\Win64\\SomeGame.exe'], ['Xbox', 'F:\\XboxGames\\Some Game\\Content\\forza.exe'],
        ['GOG', 'D:\\GOG Games\\Some Game\\game.exe'], ['Riot', 'C:\\Riot Games\\SOME\\live\\some.exe'], ['an Unreal game in any folder', 'D:\\x\\Foo-Win64-Shipping.exe'],
    ]) { d = state(); replay(d, span(0, 60, { Front: p })); check(`${name}: yes`, has(d)); }
    for (const [name, p] of [
        ['a moving wallpaper from Steam', 'D:\\SteamLibrary\\steamapps\\common\\wallpaper_engine\\wallpaper64.exe'], ['the Epic launcher', 'C:\\Program Files\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe'],
        ['a 3D editor from Steam', 'D:\\SteamLibrary\\steamapps\\common\\Blender\\blender.exe'], ['a chat program', CHAT],
    ]) { d = state(); replay(d, span(0, 60, { Front: p })); check(`${name}: no`, !has(d)); }
    d = state();
    replay(d, span(0, 60, { Front: 'D:\\other\\unknown.exe', Full: true }));
    check('an unknown program in a full screen game mode: yes', has(d));
    d = state();
    replay(d, span(0, 60, { Front: 'C:\\b\\chrome.exe', Full: true }));
    check('a browser in full screen: no', !has(d));
    d = state({ play: { games: ['\\odd\\launcher.exe'], notGames: ['\\Some Game\\'] } });
    replay(d, span(0, 60, { Front: STEAM }));
    check('settings can name a program that is not a game', !has(d));
    replay(d, span(0, 60, { Front: 'D:\\odd\\launcher.exe' }));
    check('settings can name one that is', has(d));

    console.log('\nour own game: a test or a person');
    d = state(CONFIG);
    ev = replay(d, span(0, 1800, { Front: OWN, Gpu: 80, Real: false, Idle: 0 }));
    check('our own game test, half an hour in front with made-up input, is not play', !has(d) && ev.length === 0, ev);
    d = state(CONFIG);
    ev = replay(d, span(0, 60, { Front: OWN, Gpu: 80, Real: true }));
    check('the same game with a real mouse is, within 30 s', firstOn(ev) !== null && firstOn(ev) <= 30 && has(d), ev);
    d = state(CONFIG);
    ev = replay(d, span(0, 300, (t) => ({ Front: OWN, Gpu: 80, Real: t === 20 || t === 200 })));
    check('a mouse that brushes past a test twice is not', !has(d), ev);
    d = state(CONFIG);
    ev = replay(d, span(0, 300, { Front: 'C:\\work\\ourgame\\editor.exe', Gpu: 1, Real: true }));
    check('typing in a tool of ours that does not use the card is not', !has(d), ev);
    d = state();
    ev = replay(d, span(0, 300, { Front: STEAM, Ours: true, Gpu: 80, Real: false }));
    check('a store game the fleet started to test it is not', !has(d), ev);
    d = state(CONFIG);
    ev = replay(d, [...span(0, 60, { Front: OWN, Gpu: 80, Real: true }), ...span(60, 900, { Front: OWN, Gpu: 80, Real: false })]);
    check('he stops and our test goes on: off', !has(d), ev);

    console.log('\na switch set by hand');
    const HAND = '# Quiet PC\n\nset by hand\n';
    d = state();
    fs.writeFileSync(sw(d), HAND);
    replay(d, [...span(0, 60, { Front: STEAM }), ...span(60, 900, {})]);
    check('a hand-set switch is the same after a game', has(d) && fs.readFileSync(sw(d), 'utf8') === HAND);
    replay(d, span(0, 900, {}));
    check('and after a day without one', has(d) && fs.readFileSync(sw(d), 'utf8') === HAND);
    d = state();
    replay(d, span(0, 60, { Front: STEAM }));
    const edited = fs.readFileSync(sw(d), 'utf8') + '\nKeep this on tonight.\n';
    fs.writeFileSync(sw(d), edited);
    replay(d, [...span(0, 60, { Front: STEAM }), ...span(60, 900, {})]);
    check('our own switch, once edited by hand, stays too', has(d) && fs.readFileSync(sw(d), 'utf8') === edited);
    d = state();
    const play = span(0, 300, { Front: STEAM });
    play[20].RemovedByHand = true;
    replay(d, play);
    check('a switch somebody removes during the game stays off for that game', !has(d));
    d = state();
    ev = replay(d, [...play, ...span(300, 700, {}), ...span(1000, 60, { Front: STEAM })]);
    check('and the next game turns it on again', has(d), ev);
    d = state();
    replay(d, span(0, 60, { Front: STEAM }));
    replay(d, span(0, 5, {}));
    check('control: our own, unchanged, is known again after a restart and goes off', !has(d));
}

const pr = (pid) => { try { return os.getPriority(pid); } catch { return 'gone'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ms, f) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(200); } return f(); }

async function live() {
    console.log('\nlive, on programs this suite starts');
    const b = fs.readFileSync(exe);
    check('the program has no console, so no window can open', b.readUInt16LE(b.readUInt32LE(0x3c) + 24 + 68) === 2);
    const d = state();
    // Each ends by itself after 40 s, whatever happens here.
    const busy = path.join(tmp, 'busy.js');
    fs.writeFileSync(busy, 'const e=Date.now()+40000;if(process.argv[2])require("fs").writeFileSync(process.argv[2],String(process.pid));const f=()=>{const t=Date.now()+40;while(Date.now()<t);if(Date.now()<e)setTimeout(f,60)};f();');
    const ours = spawn(process.execPath, [busy], { windowsHide: true, stdio: 'ignore', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '00000000-0000-0000-0000-000000000000' } });
    // Started by Windows itself, so neither it nor a parent has a session.
    const pidFile = path.join(tmp, 'his.pid');
    const made = spawnSync('powershell.exe', ['-NoProfile', '-Command', `$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; (Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='"${process.execPath}" "${busy}" "${pidFile}"'; ProcessStartupInformation=$s}).ReturnValue`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    await until(10000, () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
    const his = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0;
    check('control: a program without a session could be started', his > 0, made.stdout + made.stderr);
    const t0 = Date.now();
    const watch = spawn(exe, ['--state', d, '--every-ms', '1000', '--seconds', '60'], { windowsHide: true, stdio: 'ignore' });
    await until(8000, () => fs.existsSync(path.join(d, 'pc-play.json')));
    await sleep(2500);
    const normal = pr(ours.pid);
    check('without a switch nothing is lowered', normal !== 19 && !fs.existsSync(path.join(d, 'pc-play-lowered.json')), normal);
    fs.writeFileSync(sw(d), 'by hand');
    check('with a switch, the program the fleet started goes to the lowest priority', await until(10000, () => pr(ours.pid) === 19), pr(ours.pid));
    check('the one it did not start keeps its own', pr(his) === normal, pr(his));
    check('both are still running', pr(ours.pid) !== 'gone' && pr(his) !== 'gone');
    const second = spawnSync(exe, ['--state', d, '--seconds', '1'], { windowsHide: true, timeout: 20000 });
    check('a second watcher leaves at once', second.status === 3, second.status);
    fs.unlinkSync(sw(d));
    check('when the switch is gone it gets its old priority back', await until(10000, () => pr(ours.pid) === normal), pr(ours.pid));
    const cost = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${watch.pid}).TotalProcessorTime.TotalSeconds.ToString([cultureinfo]::InvariantCulture)`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const share = Number(cost.stdout) / ((Date.now() - t0) / 1000) / os.cpus().length;
    check('it uses under 1% of the processor, looking 5 times as often as it does in use', Number(cost.stdout) > 0 && share < 0.01, { seconds: cost.stdout.trim(), share });
    console.log(`        measured: ${(share * 100).toFixed(3)}% of the processor`);
    watch.kill();
    ours.kill();

    // A copy of node in the folder of a test browser that cannot be muted. The name keeps it out of
    // reach of other guards on this machine, which would take the credit.
    const folder = path.join(tmp, 'ms-playwright', 'webkit-1');
    fs.mkdirSync(folder, { recursive: true });
    const loud = path.join(folder, 'MiniWebKit.exe');
    fs.copyFileSync(process.execPath, loud);
    const d2 = state();
    fs.writeFileSync(sw(d2), 'by hand');
    const start = () => spawn(loud, [busy], { windowsHide: true, stdio: 'ignore', env: { ...process.env, CLAUDE_CODE_SESSION_ID: '00000000-0000-0000-0000-000000000000' } });
    const look = () => spawnSync(exe, ['--state', d2, '--every-ms', '1000', '--seconds', '4'], { windowsHide: true, timeout: 30000 });
    const a = start();
    look();
    check('a test browser is not ended unless the settings say so', pr(a.pid) !== 'gone');
    fs.writeFileSync(path.join(d2, 'pc-balance.json'), JSON.stringify({ play: { endLoud: true } }));
    const hisLoud = path.join(tmp, 'hisloud.pid');
    spawnSync('powershell.exe', ['-NoProfile', '-Command', `$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; (Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='"${loud}" "${busy}" "${hisLoud}"'; ProcessStartupInformation=$s}).ReturnValue`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    await until(10000, () => fs.existsSync(hisLoud) && fs.readFileSync(hisLoud, 'utf8'));
    const other = fs.existsSync(hisLoud) ? Number(fs.readFileSync(hisLoud, 'utf8')) : 0;
    look();
    await sleep(300);
    check('with the setting, one the fleet started is ended', pr(a.pid) === 'gone');
    check('the same browser started by somebody else is not', other > 0 && pr(other) !== 'gone', other);
    try { process.kill(a.pid); } catch { /* ended */ }
    try { process.kill(other); } catch { /* ended */ }
    try { process.kill(his); } catch { /* ended by itself */ }
}

async function main() {
    await null; // the constants below the call are set by now
    exe = path.join(tmp, 'play-watch.exe');
    const b = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(DIR, 'install-play-watch.ps1'), '-BuildOnly', '-OutDir', tmp], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    check('the installer builds it', b.status === 0 && fs.existsSync(exe), b.stdout + b.stderr);
    if (fs.existsSync(exe)) { rules(); await live(); }
    console.log(`\n${pass} passed, ${fail} failed`);
    await sleep(500);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a file of an ended program can stay locked */ }
    process.exitCode = fail ? 1 : 0;
}
