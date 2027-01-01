#!/usr/bin/env node
'use strict';
// where-to-run.js: PC, Mac or wait. Planted switches, a planted Mac and planted usage
// readings go through the real command, the real admission step and the real gate queue.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const SCRIPTS = path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const CLI = path.join(SCRIPTS, 'where-to-run.js');
for (const k of ['AUTODEV_CAPACITY', 'AUTODEV_CAPACITY_CONFIG', 'AUTODEV_STATE_DIR', 'AUTODEV_MAC_PROBE_FILE', 'AUTODEV_GATE_LANES', 'AUTODEV_GATE_CLASS', 'AUTODEV_CAPACITY_WAIT_MS']) delete process.env[k];
const W = require(CLI);
const capacity = require(path.join(SCRIPTS, 'capacity.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'where-to-run-'));
const kids = [];
let pass = 0;
let fail = 0;
let n = 0;
const check = (name, ok, got) => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${got === undefined ? '' : `: ${JSON.stringify(got).slice(0, 400)}`}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60000;
const HOUR = 60 * MIN;
const GIB = 1024 ** 3;

/** A home of its own: state beside locks, as on a real machine. */
function home() {
    const root = path.join(tmp, `h${++n}`);
    const state = path.join(root, 'state');
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(path.join(root, 'locks'));
    fs.writeFileSync(path.join(root, 'locks', 'probe.json'), JSON.stringify({ diskFreeBytes: 900 * GIB, diskTotalBytes: 1000 * GIB, commitFreeBytes: 90 * GIB }));
    fs.writeFileSync(path.join(state, 'pc-balance.json'), JSON.stringify({ mac: { repos: { shop: { kinds: ['full-test', 'safari'], how: 'Start it with the Mac queue.' } } }, weights: { shop: 10, blog: 1 } }));
    return { root, state, base: path.join(root, 'locks', 'full-gate.lock') };
}
const hand = (h) => fs.writeFileSync(path.join(h.state, 'PC-QUIET.md'), '# by hand\n');
function game(h, ageMs = 0, sw = 'play') {
    fs.writeFileSync(path.join(h.state, 'PC-QUIET.md'), `# Quiet PC\n\n${W.MARK}\n`);
    fs.writeFileSync(path.join(h.state, 'pc-play.json'), JSON.stringify({ at: new Date(Date.now() - ageMs).toISOString(), playing: true, game: 'game.exe', switch: sw }));
}
function env(h, macAnswer) {
    const e = { ...process.env, AUTODEV_STATE_DIR: h.state, AUTODEV_GATE_LOCK_PATH: h.base, AUTODEV_GATE_LANES: '1', AUTODEV_CAPACITY_PROBE_FILE: path.join(h.root, 'locks', 'probe.json'), AUTODEV_GATE_BOOT_CACHE: path.join(h.root, 'boot.json') };
    if (macAnswer) { e.AUTODEV_MAC_PROBE_FILE = path.join(h.root, 'mac.json'); fs.writeFileSync(e.AUTODEV_MAC_PROBE_FILE, JSON.stringify(macAnswer)); }
    return e;
}
const run = (args, e) => { const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: e, windowsHide: true, timeout: 60000 }); return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }; };
const ask = (h, kind, repo, macAnswer) => run(['ask', '--kind', kind, ...(repo ? ['--repo', repo] : [])], env(h, macAnswer));

const FREE = { reachable: true, free: true };
const BUSY = { reachable: true, free: false };
const GONE = { reachable: false, why: 'its runner is offline' };

function placement() {
    console.log('\nwhere work goes');
    let h = home();
    let r = ask(h, 'full-test', 'shop', FREE);
    check('no switch: a full test runs on the PC', r.code === 0 && r.out.startsWith('PC:'), r);
    r = ask(h, 'safari', 'shop', FREE);
    check('no switch: a Safari test goes to the free Mac', r.code === 10 && r.out.startsWith('MAC:'), r);

    for (const [by, set] of [['a game', game], ['a switch by hand', hand]]) {
        h = home(); set(h);
        r = ask(h, 'full-test', 'shop', FREE);
        check(`${by}: a product's full test goes to the Mac, and the answer says how`, r.code === 10 && /Mac queue/.test(r.out), r);
        h = home(); set(h);
        r = ask(h, 'full-test', 'shop', GONE);
        check(`${by}, Mac not reachable: wait, never the PC`, r.code === 11 && /offline/.test(r.out), r);
        r = ask(h, 'full-test', 'other', FREE);
        check(`${by}: a repository the Mac does not take waits`, r.code === 11, r);
        for (const kind of ['gpu', 'render', 'audio', 'windows-game']) check(`${by}: ${kind} waits for the PC`, ask(h, kind, 'shop', FREE).code === 11);
    }
    h = home(); game(h);
    r = ask(h, 'full-test', 'shop', BUSY);
    check('a busy Mac: the job waits for its turn there, and the answer says so', r.code === 10 && /turn/.test(r.out), r);
    h = home(); game(h);
    r = ask(h, 'safari', 'shop', BUSY);
    check('a small browser job does not need the busy slot', r.code === 10 && !/turn/.test(r.out), r);

    h = home(); game(h, 20 * MIN);
    r = ask(h, 'full-test', 'shop', FREE);
    check('a switch whose watcher died 20 minutes ago no longer holds the fleet', r.code === 0, r);
    h = home(); game(h, 10 * MIN);
    check('control: 10 minutes ago still does', ask(h, 'gpu').code === 11);
    h = home(); game(h, 20 * MIN, 'hand');
    check('the watcher\'s own file, edited by hand, never expires', ask(h, 'gpu').code === 11);
    h = home(); hand(h);
    check('a switch by hand never expires', W.quiet(h.state, Date.now() + 1000 * HOUR).on === true);

    check('balance: the PC lanes are taken and the Mac is free, so the Mac', W.decide({ kind: 'full-test', switchState: { on: false, why: '' }, target: { kinds: ['full-test'] }, pcLaneFree: false, macState: () => FREE }).where === 'mac');
    check('balance: both are taken, so the PC queue', W.decide({ kind: 'full-test', switchState: { on: false, why: '' }, target: { kinds: ['full-test'] }, pcLaneFree: false, macState: () => BUSY }).where === 'pc');
    let asked = 0;
    W.decide({ kind: 'build', switchState: { on: false, why: '' }, target: { kinds: ['build'] }, macState: () => { asked++; return FREE; } });
    check('the Mac is not asked when the answer does not need it', asked === 0);
    h = home();
    asked = 0;
    const q = { ask: () => { asked++; return FREE; } };
    W.mac([], h.state, { now: 1e12, ...q }); W.mac([], h.state, { now: 1e12 + 50000, ...q });
    const kept = asked;
    W.mac([], h.state, { now: 1e12 + 70000, ...q });
    check('many askers in a minute cost one question to the Mac', kept === 1 && asked === 2, { kept, asked });
    const node = (code) => W.probeMac([process.execPath, '-e', `process.exitCode=${code}`]);
    check('the status command: 0 is free, 1 is taken, 255 is not reachable', node(0).free === true && node(1).reachable === true && node(1).free === false && node(255).reachable === false, [node(0), node(1), node(255)]);
    check('a status command that does not exist is not reachable', W.probeMac(['no-such-program-here']).reachable === false && W.probeMac(undefined).reachable === false);
    // The PC short of room: 30 GB of disk with a reserve that needs 36, then 9 GB of memory.
    const tight = (over) => { const x = home(); fs.writeFileSync(path.join(x.root, 'locks', 'probe.json'), JSON.stringify({ diskFreeBytes: 900 * GIB, diskTotalBytes: 300 * GIB, commitFreeBytes: 90 * GIB, ...over })); return x; };
    for (const [name, over, words] of [['disk', { diskFreeBytes: 30 * GIB }, /30 GB of disk are free and a full test needs 36/], ['memory', { commitFreeBytes: 9 * GIB }, /9 GB of memory are free/]]) {
        let t = ask(tight(over), 'full-test', 'shop', FREE);
        check(`short of ${name}: a full test goes to the Mac`, t.code === 10 && words.test(t.out), t);
        t = ask(tight(over), 'full-test', 'shop', BUSY);
        check(`short of ${name}, the Mac busy: it waits for its turn there`, t.code === 10 && /waits for its turn there/.test(t.out), t);
        t = ask(tight(over), 'full-test', 'shop', GONE);
        check(`short of ${name}, the Mac not reachable: the PC queue, and it says why`, t.code === 0 && /does not answer/.test(t.out), t);
        t = ask(tight(over), 'full-test', 'blog', FREE);
        check(`short of ${name}, a repository the Mac does not take: the PC queue`, t.code === 0, t);
    }
    const taken = home();
    fs.writeFileSync(taken.base, `${process.pid}\na gate\n`);
    check('the lane is taken: a full test goes to the Mac', ask(taken, 'full-test', 'shop', FREE).code === 10);
    check('control: the lanes it reads are this home\'s own, not the machine\'s', ask(home(), 'full-test', 'shop', FREE).code === 0);
    const shared = (pid) => { const x = tight({ diskFreeBytes: 40 * GIB }); fs.writeFileSync(x.base.replace(/\.lock$/, '.capacity.json'), JSON.stringify({ schema: 1, reservations: [{ id: 'a', pid, cls: 'gate', diskBytes: 6 * GIB, commitBytes: 6 * GIB, dev: null }], classes: {} })); return ask(x, 'full-test', 'shop', FREE); };
    const both = shared(process.pid);
    check('room that a running test was promised does not count as free', both.code === 10 && /40 GB of disk are free, 6 of them promised/.test(both.out), both);
    const ended = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
    check('control: a test that ended holds no room', shared(ended).code === 0);
    check('control: just enough room stays on the PC', ask(tight({ diskFreeBytes: 37 * GIB, commitFreeBytes: 15 * GIB }), 'full-test', 'shop', FREE).code === 0);
    check('a probe that fails sends nothing away', ask(tight({ diskFreeBytes: 'throw' }), 'full-test', 'shop', FREE).code === 0);
    const on = { on: true, why: 'a game is running' };
    const there = (kind) => W.decide({ kind, switchState: on, target: { kinds: ['pictures', 'voice', 'encode'] }, macState: () => BUSY });
    check('pictures wait for the Mac\'s one heavy turn', there('pictures').where === 'mac' && /waits for its turn/.test(there('pictures').why), there('pictures'));
    check('voice and film encoding run beside it', ['voice', 'encode'].every((k) => there(k).where === 'mac' && !/waits for its turn/.test(there(k).why)));
    check('an unknown kind is refused, not guessed', ask(home(), 'tests').code === 2);
}

async function queue() {
    console.log('\nthe gate queue and the other heavy starters');
    const h = home();
    const e = env(h);
    const opts = { env: e, base: h.base };
    for (const cls of ['gate', 'frontier', 'verify']) { game(h); const a = capacity.admit({ cls, path: h.root }, opts); check(`a game: class ${cls} is not admitted`, a.admitted === false && a.quiet === true, a); }
    const w = capacity.admit({ cls: 'worker', path: h.root, pid: process.pid }, opts);
    check('a game: a worker, which mostly waits for a model, still is', w.admitted === true, w);
    capacity.release(w.id, opts);

    // The real queue, with a wait limit of a third of a second for shortages. Outside any repository:
    // the queue refuses a checkout that is behind its remote, and this case is not about that.
    const q = spawn(process.execPath, [path.join(SCRIPTS, 'full-gate-queue.js'), 'wait', '--pid', String(process.pid), '--what', 'planted'],
        { env: { ...e, AUTODEV_CAPACITY_WAIT_MS: '300', AUTODEV_GATE_LOCK_POLL_MS: '200' }, cwd: h.root, windowsHide: true });
    kids.push(q);
    let out = '';
    let code = null;
    q.stdout.on('data', (d) => { out += d; }); q.stderr.on('data', (d) => { out += d; });
    q.on('exit', (c) => { code = c; });
    for (let i = 0; i < 100 && !/a game is running/.test(out); i++) await sleep(200);
    await sleep(2000);
    check('a full test waits for the end of the game, past the limit for shortages', code === null && /a game is running/.test(out) && !fs.existsSync(h.base), { code, out });
    fs.unlinkSync(path.join(h.state, 'PC-QUIET.md'));
    for (let i = 0; i < 100 && code === null; i++) await sleep(200);
    check('and starts by itself when the switch is gone', code === 0 && fs.existsSync(h.base), { code, out });

    const h2 = home(); hand(h2);
    const e2 = env(h2);
    const js = (f, args) => { const r = spawnSync(process.execPath, [path.join(SCRIPTS, f), ...args], { encoding: 'utf8', env: e2, cwd: h2.root, windowsHide: true, timeout: 60000 }); return { code: r.status, out: r.stdout + r.stderr }; };
    for (const [name, f, args] of [
        ['the fast lane', 'fast-lane.js', ['run', '--repo-dir', h2.root, '--head', 'a'.repeat(40), '--out', path.join(h2.root, 'r.log')]],
        ['the browser playtest', 'qa-playtest.js', ['run', '--base', 'http://127.0.0.1:9', '--out', path.join(h2.root, 'o')]],
        ['the layout sweep', 'unslop-sweep.js', ['sweep', '--base', 'http://127.0.0.1:9']],
    ]) { const r = js(f, args); check(`${name} leaves with "not run", exit 2`, r.code === 2 && /NOT RUN/.test(r.out), r); }
    const g = spawnSync(process.execPath, [path.join(__dirname, 'gate-fast.js')], { encoding: 'utf8', env: e2, windowsHide: true, timeout: 60000 });
    check('the fast gate too', g.status === 2 && /NOT RUN/.test(g.stdout + g.stderr), (g.stdout + g.stderr).slice(-300));
    check('control: with the switch off none of them is held back', W.heldBack('x', env(home())) === '');
    check('a person can still run one on purpose', W.heldBack('x', { ...e2, AUTODEV_CAPACITY: 'off' }) === '');
}

function week() {
    console.log('\nthe week');
    const now = Date.parse('2027-03-03T12:00:00Z');
    const resetsAt = Date.parse('2027-03-08T12:00:00Z'); // the week is 2 days old
    const at = (h, pct, r = resetsAt) => ({ at: now - h * HOUR, pct, resetsAt: r });
    let f = W.forecast([at(20, 30), at(0, 60)], now);
    check('high usage: 60% after 2 days, 30 points in 20 hours, is early', f.early && Math.abs(f.runsOutAt - (now + (40 / 30) * 20 * HOUR)) < MIN, f);
    f = W.forecast([at(24, 10), at(0, 22)], now);
    check('control: 12 points a day lasts the week', f.known && !f.early, f);
    f = W.forecast([at(0, 61)], now);
    check('one reading alone is measured from the start of the week', f.early && Math.round(f.perDay) === 31, f);
    f = W.forecast([at(100, 95, resetsAt - 168 * HOUR), at(0, 5)], now);
    check('last week\'s readings do not count', f.known && !f.early, f);
    f = W.forecast([], now);
    check('no reading is said, not read as fine', !f.known && /no reading/i.test(W.reportLine(f)));
    check('a used-up week is early', W.forecast([at(5, 99), at(0, 100)], now).early === true);

    const line = W.reportLine(W.forecast([at(20, 30), at(0, 60)], now), { priorAvg: 100, days: { '2027-03-02': { cost: 360 }, '2027-02-01': { cost: 9000 } } }, now);
    check('the report says it in one line, with the reason', !line.includes('\n') && /runs out early/.test(line) && /36 points a day/.test(line) && /2027-03-02 alone used 3\.6 times/.test(line), line);
    check('and nothing when the week lasts', W.reportLine(W.forecast([at(24, 10), at(0, 22)], now), null, now) === '');

    const jobs = [{ id: 'tool', class: 'harness', project: 'x', arrived: 1 }, { id: 'blog', project: 'blog', arrived: 2 }, { id: 'new', project: 'zzz', arrived: 3 }, { id: 'shop', project: 'shop', arrived: 4 }];
    const ids = (o) => W.order(jobs, o).map((j) => j.id).join(' ');
    check('normal week: products in the order they came, tooling last', ids({ early: false, weights: { shop: 10, blog: 1 } }) === 'blog new shop tool', ids({}));
    check('early week: the heavier product first', ids({ early: true, weights: { shop: 10, blog: 1 } }) === 'shop blog new tool', ids({ early: true, weights: { shop: 10, blog: 1 } }));
    check('no job is ever dropped', W.order(jobs, { early: true }).length === jobs.length && jobs[0].id === 'tool');

    const h = home();
    const e = env(h);
    const usage = path.join(h.root, 'u.json');
    fs.writeFileSync(usage, JSON.stringify({ plan: { windows: [{ label: 'Weekly · all models', percentUsed: 97, resetsAt: new Date(Date.now() + 100 * HOUR).toISOString() }, { label: 'Weekly · Fable', percentUsed: 3, resetsAt: new Date(Date.now() + 100 * HOUR).toISOString() }] } }));
    check('a reading is recorded', run(['week', 'record', '--usage', usage], e).out === 'recorded 97%');
    const rep = run(['week', 'report'], e);
    check('the command reports it', rep.code === 0 && /runs out early/.test(rep.out) && rep.out.split('\n').length === 1, rep);
    fs.writeFileSync(path.join(h.root, 'jobs.json'), JSON.stringify(jobs));
    const o = run(['order', '--jobs', path.join(h.root, 'jobs.json')], e);
    check('the command orders by it', o.code === 0 && JSON.parse(o.out).map((j) => j.id).join(' ') === 'shop blog new tool', o);
    check('97% used holds no start back', ask(h, 'full-test', 'shop', FREE).code === 0);
    fs.writeFileSync(usage, '{}');
    check('an answer without the weekly line is refused', run(['week', 'record', '--usage', usage], e).code === 2);
}

(async () => {
    try { placement(); await queue(); week(); } catch (e) { fail++; console.log(`  FAIL  suite threw: ${e.stack}`); }
    for (const k of kids) try { k.kill(); } catch { /* ended */ }
    console.log(`\n${pass} passed, ${fail} failed`);
    await sleep(200);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* a closing child can hold a file */ }
    process.exitCode = fail ? 1 : 0;
})();
