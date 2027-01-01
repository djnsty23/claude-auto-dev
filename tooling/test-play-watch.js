#!/usr/bin/env node
'use strict';
// play-watch.exe: the quiet switch goes on for a person's game, off after it, and never
// touches a switch set by hand. Planted looks are replayed through the built program, so
// the rule that runs live is the rule graded here. The live part starts small busy
// programs of its own, keeps the watcher inside their folder and looks at their priority. Windows only: it is a Windows program.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const DIR = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'pc-balance');
const CSC = path.join(process.env.WINDIR || '', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
const MARK = '<!-- set by play-watch -->';
let pass = 0;
let fail = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${got === undefined ? '' : `: ${JSON.stringify(got).slice(0, 1200)}`}`); } };

// What can be read anywhere: the three files that have to agree on the switch file's mark, and the build.
{
    const { MARK: known } = require('../plugins/autodev-core/scripts/where-to-run.js');
    const cs = fs.readFileSync(path.join(DIR, 'play-watch.cs'), 'utf8');
    const ps = fs.readFileSync(path.join(DIR, 'install-play-watch.ps1'), 'utf8');
    check('the watcher writes the mark that where-to-run.js reads', known === MARK && cs.includes(`Mark = "${known}"`));
    check('the installer knows the same mark', ps.includes(known));
    check('it is built as a program without a window', /\/target:winexe/.test(ps) && ps.includes("'play-watch.cs'"));
}
if (process.platform !== 'win32' || !fs.existsSync(CSC)) {
    console.log('SKIP  the rest runs the Windows program: how it behaves is not covered here');
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exitCode = fail ? 1 : 0;
} else main().catch((e) => { console.log(`  FAIL  suite threw: ${e.stack}`); process.exitCode = 1; });

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'play-watch-')));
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

async function rules() {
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
    const removed = span(0, 60, { Front: STEAM });
    removed[8].RemovedByHand = true;
    d = state();
    ev = replay(d, [...removed, ...span(60, 300, {}), ...span(360, 60, { Front: 'D:\\SteamLibrary\\steamapps\\common\\Other\\other.exe' })]);
    check('removed by hand in one game, another game minutes later still turns it on', has(d), ev);
    d = state();
    replay(d, span(0, 60, { Front: STEAM }));
    const on = path.join(d, 'held');
    const go = path.join(d, 'let-go');
    const hold = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${sw(d)}','Open','ReadWrite','None'); Set-Content '${on}' 1; for($i=0;$i -lt 300 -and -not (Test-Path '${go}');$i++){Start-Sleep -Milliseconds 100}; $f.Close()`], { windowsHide: true, stdio: 'ignore' });
    const gone = new Promise((r) => hold.on('exit', r));
    const held = await until(20000, () => fs.existsSync(on));
    ev = replay(d, span(0, 900, {}));
    check('a program that holds the file open does not make it look hand-set', held && ev.length === 0 && has(d) && fs.existsSync(path.join(d, 'pc-play-switch.txt')), ev);
    fs.writeFileSync(go, '');
    await gone;
    replay(d, span(0, 5, {}));
    check('once it lets go, the switch goes off', !has(d));
}

const pr = (pid) => { if (!pid) return 'never started'; try { // pid 0 is Windows itself
    return os.getPriority(pid); } catch { return 'gone'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(ms, f) { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await sleep(200); } return f(); }

async function live() {
    console.log('\nlive, on copies of node in a folder of this suite. Nothing outside that folder is touched');
    const b = fs.readFileSync(exe);
    check('the program has no console, so no window can open', b.readUInt16LE(b.readUInt32LE(0x3c) + 24 + 68) === 2);
    const mine = path.join(tmp, 'mine');
    const folder = path.join(mine, 'ms-playwright', 'webkit-1');
    fs.mkdirSync(folder, { recursive: true });
    const node = path.join(mine, 'busy.exe');
    fs.copyFileSync(process.execPath, node);
    // The name keeps it out of reach of other guards on this machine, which would take the credit.
    const loud = path.join(folder, 'MiniWebKit.exe');
    fs.copyFileSync(process.execPath, loud);
    // busy.js PIDFILE SECONDS [CHILD-PIDFILE GO-FILE [PROGRAM]]: busy, ends by itself. Once GO-FILE exists it starts a
    // child and leaves, or stays when the child is another PROGRAM.
    const busy = path.join(tmp, 'busy.js');
    fs.writeFileSync(busy, "const fs=require('fs'),[,,pid,sec,child,go,other]=process.argv;fs.writeFileSync(pid,String(process.pid));const e=Date.now()+sec*1000;" +
        "if(child){const t=setInterval(()=>{if(!fs.existsSync(go))return;clearInterval(t);require('child_process').spawn(other||process.execPath,[__filename,child,'120'],{detached:true,stdio:'ignore',windowsHide:true}).unref();if(!other)process.exit()},100)}" +
        'const f=()=>{const t=Date.now()+40;while(Date.now()<t);if(Date.now()<e)setTimeout(f,60);else process.exit()};f();');
    const started = [];
    const pidOf = async (f, ms = 15000) => { await until(ms, () => fs.existsSync(f) && fs.readFileSync(f, 'utf8')); const p = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; if (p) started.push(p); return p; };
    const ourEnv = { ...process.env, CLAUDE_CODE_SESSION_ID: '00000000-0000-0000-0000-000000000000' };
    const ours = (program, ...args) => { const f = path.join(tmp, `p${++n}.pid`); spawn(program, [busy, f, ...args], { windowsHide: true, stdio: 'ignore', env: ourEnv }); return pidOf(f); };
    // Started by Windows itself, so neither it nor a parent has a session.
    const his = (program) => {
        const f = path.join(tmp, `p${++n}.pid`);
        spawnSync('powershell.exe', ['-NoProfile', '-Command', `$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; (Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='"${program}" "${busy}" "${f}" 60'; ProcessStartupInformation=$s}).ReturnValue`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
        return pidOf(f);
    };
    const reach = ['--only', mine, '--every-ms', '1000'];
    const LOW = 19;
    try {
        const d = state(CONFIG);
        const front = path.join(tmp, 'front.txt');
        const outside = spawn(process.execPath, [busy, path.join(tmp, 'outside.pid'), '60'], { windowsHide: true, stdio: 'ignore', env: ourEnv });
        const a = await ours(node, '60');
        const h = await his(node);
        check('control: a program without a session could be started', h > 0);
        // The suite itself stands in front: the window in front is never lowered, so neither program may be it.
        fs.writeFileSync(front, `${process.pid} 0`);
        const t0 = Date.now();
        const watch = spawn(exe, ['--state', d, ...reach, '--front', front, '--seconds', '200'], { windowsHide: true, stdio: 'ignore' });
        await until(8000, () => fs.existsSync(path.join(d, 'pc-play.json')));
        await sleep(2500);
        const normal = pr(a);
        check('without a switch nothing is lowered', normal !== LOW && !fs.existsSync(path.join(d, 'pc-play-lowered.json')), normal);
        fs.writeFileSync(sw(d), 'by hand');
        check('with a switch, the program the fleet started goes to the lowest priority', await until(10000, () => pr(a) === LOW), pr(a));
        check('the one it did not start keeps its own', pr(h) === normal, pr(h));
        check('one outside the folder is out of reach of this suite', pr(outside.pid) === normal, pr(outside.pid));
        outside.kill();
        const second = spawnSync(exe, ['--state', d, ...reach, '--seconds', '1'], { windowsHide: true, timeout: 20000 });
        check('a second watcher leaves at once', second.status === 3, second.status);

        fs.writeFileSync(front, `${a} 1`);
        check('our own game, lowered behind another window, gets its priority back when he plays it', await until(10000, () => pr(a) === normal), pr(a));
        fs.writeFileSync(front, `${process.pid} 0`);
        await sleep(4000);
        check('and keeps it while he looks at a chat', pr(a) === normal, pr(a));

        const child = path.join(tmp, 'child.pid');
        const leave = path.join(tmp, 'leave');
        const parent = await ours(node, '60', child, leave);
        check('a parent is lowered', await until(20000, () => pr(parent) === LOW), pr(parent));
        fs.writeFileSync(leave, '');
        // It begins at the lowest priority: on a PC at full load it can take a while to get a turn.
        const c = await pidOf(child, 60000);
        check('its child starts at the lowest priority and the parent leaves', c > 0 && await until(60000, () => pr(c) === LOW && pr(parent) === 'gone'), [pr(c), pr(parent), c, parent, a, fs.readFileSync(path.join(d, 'pc-play.log'), 'utf8').slice(-700)]);
        await sleep(2500);
        fs.unlinkSync(sw(d));
        check('when the switch is gone the child gets a normal priority too', await until(10000, () => pr(c) === normal), pr(c));
        await sleep(1500);

        const last = await ours(node, '60');
        fs.writeFileSync(sw(d), 'by hand');
        await until(10000, () => pr(last) === LOW);
        const cost = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${watch.pid}).TotalProcessorTime.TotalSeconds.ToString([cultureinfo]::InvariantCulture)`], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
        const share = Number(cost.stdout) / ((Date.now() - t0) / 1000) / os.cpus().length;
        check('it uses under 1% of the processor, looking 5 times as often as it does in use', Number(cost.stdout) > 0 && share < 0.01, { seconds: cost.stdout.trim(), share });
        console.log(`        measured: ${(share * 100).toFixed(3)}% of the processor`);
        watch.kill();
        await sleep(500);
        check('control: a watcher that is ended leaves the program lowered', pr(last) === LOW, pr(last));
        spawnSync(exe, ['--state', d, ...reach, '--restore'], { windowsHide: true, timeout: 20000 });
        check('the removal step of the installer gives it back while the switch is on', pr(last) === normal && has(d), pr(last));

        // A store game in front without real input: played when he started it, a test when the fleet did.
        const shop = path.join(mine, 'steamapps', 'common', 'G');
        fs.mkdirSync(shop, { recursive: true });
        const game = path.join(shop, 'game.exe');
        fs.copyFileSync(process.execPath, game);
        const inFront = async (pid) => {
            const s = state();
            const f = path.join(s, 'front.txt');
            fs.writeFileSync(f, `${pid} 0`);
            spawnSync(exe, ['--state', s, ...reach, '--front', f, '--seconds', '7'], { windowsHide: true, timeout: 40000 });
            return has(s);
        };
        const tested = path.join(tmp, 'tested.pid');
        fs.writeFileSync(path.join(tmp, 'start'), '');
        await ours(node, '60', tested, path.join(tmp, 'start'), game);
        check('a store game the fleet started for a test is not play', !(await inFront(await pidOf(tested))));
        check('control: the same game, started by him, is', await inFront(await his(game)));

        const d2 = state();
        fs.writeFileSync(sw(d2), 'by hand');
        const look = () => spawnSync(exe, ['--state', d2, ...reach, '--seconds', '4'], { windowsHide: true, timeout: 30000 });
        const l = await ours(loud, '60');
        look();
        check('a test browser is not ended unless the settings say so', pr(l) !== 'gone');
        check('a watcher that ends by itself leaves nothing lowered', pr(l) === normal && /gave [1-9]/.test(fs.readFileSync(path.join(d2, 'pc-play.log'), 'utf8')), pr(l));
        fs.writeFileSync(path.join(d2, 'pc-balance.json'), JSON.stringify({ play: { endLoud: true } }));
        const other = await his(loud);
        look();
        await sleep(300);
        check('with the setting, one the fleet started is ended', pr(l) === 'gone');
        check('the same browser started by somebody else is not', other > 0 && pr(other) !== 'gone', other);
    } finally {
        for (const p of started) try { process.kill(p); } catch { /* ended by itself */ }
    }
}

/** Programs that play silence: Windows lists them as sound, nobody hears them. */
async function sound() {
    console.log('\nmuting test browsers');
    const src = path.join(tmp, 'quiet.cs');
    fs.writeFileSync(src, 'using System.IO;class Q{static void Main(){var b=new byte[44+88200];var w=new BinaryWriter(new MemoryStream(b));w.Write(0x46464952);w.Write(36+88200);w.Write(0x45564157);w.Write(0x20746d66);w.Write(16);w.Write((short)1);w.Write((short)1);w.Write(44100);w.Write(88200);w.Write((short)2);w.Write((short)16);w.Write(0x61746164);w.Write(88200);new System.Media.SoundPlayer(new MemoryStream(b)).PlayLooping();System.Threading.Thread.Sleep(40000);}}');
    const put = (...p) => { const f = path.join(tmp, ...p, 'chrome.exe'); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
    // A folder name of its own: another guard on this machine may mute the real one first.
    const test = put('muted-by-this-suite', 'chromium-1');
    const his = put('Google', 'Chrome', 'Application');
    const near = put('muted-by-this-suite-not', 'chromium-1');
    const c = spawnSync(CSC, ['/nologo', '/target:winexe', `/out:${test}`, src], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (c.status !== 0) { check('the silent program builds', false, c.stdout); return; }
    fs.copyFileSync(test, his);
    fs.copyFileSync(test, near);
    const d = state({ play: { muteFolders: [path.join(tmp, 'muted-by-this-suite'), 'muted-by-this-suite', os.homedir()] } });
    const list = () => spawnSync(exe, ['--state', d, '--sounds'], { encoding: 'utf8', windowsHide: true, timeout: 20000 }).stdout.split(/\r?\n/).map((l) => l.split('\t'));
    const of = (p) => (list().find((l) => l[2] === String(p.pid)) || ['none'])[0];
    const kids = [test, his, near].map((f) => spawn(f, [], { windowsHide: true, stdio: 'ignore' }));
    let w;
    try {
        for (let i = 0; i < 40 && kids.some((k) => of(k) === 'none'); i++) await sleep(250);
        if (kids.every((k) => of(k) === 'none')) { console.log('  SKIP  no sound device here: muting is not covered'); return; }
        check('control: before the watcher both can be heard', kids.every((k) => of(k) === 'heard'), list());
        w = spawn(exe, ['--state', d, '--only', path.join(tmp, 'nothing'), '--seconds', '50'], { windowsHide: true, stdio: 'ignore' });
        const t = Date.now();
        while (Date.now() - t < 9000 && of(kids[0]) !== 'muted') await sleep(200);
        check('a test browser is muted within seconds', of(kids[0]) === 'muted', list());
        check('a browser anywhere else stays as it is, same program name', of(kids[1]) === 'heard', list());
        check('nor is one in a folder whose name only begins the same', of(kids[2]) === 'heard', list());
        await sleep(5500);
        check('half a path and the whole user folder are left out, and the log says so', /2 of muteFolders left out/.test(fs.readFileSync(path.join(d, 'pc-play.log'), 'utf8')));
        check('the log says so once', (fs.readFileSync(path.join(d, 'pc-play.log'), 'utf8').match(/muted 1 test browser/g) || []).length === 1);
        check('no game was needed for it', !has(d));
        fs.writeFileSync(path.join(d, 'pc-balance.json'), JSON.stringify({ play: {} }));
        await until(12000, () => /settings read again/.test(fs.readFileSync(path.join(d, 'pc-play.log'), 'utf8')));
        const late = put('muted-by-this-suite', 'chromium-2'); // Windows remembers a mute per program file
        fs.copyFileSync(his, late);
        kids.push(spawn(late, [], { windowsHide: true, stdio: 'ignore' }));
        await until(6000, () => of(kids[3]) !== 'none');
        await sleep(3000);
        check('folders taken out of the settings are no longer muted', of(kids[3]) === 'heard', list());
    } finally { for (const k of [...kids, w].filter(Boolean)) try { k.kill(); } catch { /* ended */ } }
}

async function main() {
    await null; // the constants below the call are set by now
    exe = path.join(tmp, 'play-watch.exe');
    const b = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(DIR, 'install-play-watch.ps1'), '-BuildOnly', '-OutDir', tmp], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    check('the installer builds it', b.status === 0 && fs.existsSync(exe), b.stdout + b.stderr);
    if (fs.existsSync(exe)) { await rules(); await live(); await sound(); }
    console.log(`\n${pass} passed, ${fail} failed`);
    await sleep(500);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a file of an ended program can stay locked */ }
    process.exitCode = fail ? 1 : 0;
}
