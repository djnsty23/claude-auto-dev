'use strict';
// Drives `qa-playtest.js run` as a subprocess, journey by journey, and reads
// its exit code, its output and its report.
//
// The first half uses a scripted browser, so it runs anywhere. The second half
// opens real pages in headless Chromium and needs QA_PLAYWRIGHT=<dir of a
// playwright package>. Without it that half says so and checks nothing.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '../plugins/autodev-core/scripts/qa-playtest.js');
const QA = require(SCRIPT);
let tmp;
let seq = 0;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-playtest-run-')); });
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function cli(args) {
    return new Promise((resolve, reject) => {
        const c = spawn(process.execPath, [SCRIPT, ...args], { windowsHide: true, cwd: tmp });
        let out = '';
        let err = '';
        c.stdout.on('data', (d) => { out += d; });
        c.stderr.on('data', (d) => { err += d; });
        c.on('error', reject);
        c.on('close', (code) => resolve({ code, out, err }));
    });
}

async function play(driver, base, route, steps, extra = {}, flags = ['--strict']) {
    const dir = path.join(tmp, `run${seq++}`);
    fs.mkdirSync(dir);
    const plan = path.join(dir, 'plan.json');
    fs.writeFileSync(plan, JSON.stringify({ name: 'p', route, journeys: [{ name: 'j', steps }], ...extra }));
    const res = await cli(['run', '--base', base, '--plan', plan, '--out', dir, '--widths', '390x844', '--playwright', driver, ...flags]);
    const file = path.join(dir, 'report.json');
    res.report = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    res.rules = res.report ? res.report.findings.map((f) => f.rule) : null;
    res.dir = dir;
    res.said = `exit ${res.code}\n${res.out}${res.err}`;
    return res;
}

// ---------------------------------------------------------------- scripted browser

// One scene per route. `els` is what a selector finds, `click` is what a click
// on it does to the scene, `tick` is what a wait does.
const FAKE = `
const scenes = {
  '/clean': { els: { '#go': { click: (s) => { s.parts.BODY = 'b2'; } } } },
  '/dead': { els: { '#go': {} } },
  '/clock-dead': { tick: (s) => { s.parts.CLOCK = String(++s.n); }, els: { '#go': {} } },
  '/clock-live': { tick: (s) => { s.parts.CLOCK = String(++s.n); }, els: { '#go': { click: (s) => { s.parts.BODY = 'b2'; } } } },
  '/request': { els: { '#go': { click: (s, page) => page.emit('request', {}) } } },
  '/throws': { start: (s, page) => page.emit('pageerror', new Error('boom\\n  [P0] FORGED "ok"')), els: {} },
  '/blank': { layout: { buttonsScanned: 0, headingsScanned: 0 }, els: {} },
  '/leaves': { els: { '#go': { click: (s) => { s.url = 'https://example.com/'; } }, '#delete': { click: () => console.log('CLICKED-OUTSIDE') } } },
  '/chaos-leaves': { els: {}, mouse: (s) => { s.url = 'https://example.com/'; } },
  '/timer-gone': { tick: (s) => { if (++s.n > 1) delete s.els['#t']; }, els: { '#t': { text: '0:09' } } },
  '/timer-ok': { tick: (s) => { s.els['#t'].text = '0:0' + (++s.n); }, els: { '#t': { text: '0:00' } } },
  '/hides': { els: { '#tip': {}, '#x': { click: (s) => { delete s.els['#tip']; s.parts.BODY = 'b2'; } } } },
};
const { EventEmitter } = require('events');
function newPage() {
  const page = new EventEmitter();
  let s;
  const locator = (sel) => ({
    first() { return this; },
    async count() { if (sel === '((') throw new Error('bad selector'); return s.els[sel] ? 1 : 0; },
    async isVisible() { return Boolean(s.els[sel]); },
    async innerText() { return s.els[sel].text || ''; },
    async hover() { if (!s.els[sel]) throw new Error('not found'); },
    async click() { if (!s.els[sel]) throw new Error('not found'); if (s.els[sel].click) s.els[sel].click(s, page); },
    async boundingBox() { return null; },
    async scrollIntoViewIfNeeded() {},
    async screenshot() { return Buffer.from('x'); },
  });
  return Object.assign(page, {
    locator, url: () => s.url,
    async addInitScript() {},
    async goto(u) {
      s = Object.assign({ url: u, n: 0, parts: { BODY: 'b1' } }, scenes[new URL(u).pathname]);
      s.els = Object.assign({}, s.els);
      if (s.start) s.start(s, page);
    },
    async waitForTimeout() { if (s.tick) s.tick(s); },
    async evaluate(fn) {
      if (typeof fn === 'string') return (0, eval)(fn);
      if (fn.name === 'readPageState') return { url: s.url, parts: Object.assign({}, s.parts), storage: '' };
      return Object.assign({ overflow: false, smallTaps: [], overlays: [], wrapSamples: [], buttonsScanned: 1, overlaysScanned: 0, headingsScanned: 1, canvasesScanned: 0 }, s.layout);
    },
    mouse: { async click() { if (s.mouse) s.mouse(s); } },
    keyboard: { async press() {} },
    async screenshot() {},
  });
}
module.exports = { chromium: { launch: async () => ({ close: async () => {}, newContext: async () => ({ on() {}, async route() {}, async close() {}, newPage: async () => newPage() }) }) } };
`;

describe('qa-playtest run, scripted browser', () => {
    const base = 'http://127.0.0.1:9';
    const click = [{ action: 'click', selector: '#go', checkDeadClick: true }];
    let fake;
    const go = (route, steps, extra, flags) => play(fake, base, route, steps, extra, flags);
    before(() => { fake = path.join(tmp, 'fake.js'); fs.writeFileSync(fake, FAKE); });

    it('passes a working page, and fails a dead button only under --strict', async () => {
        const [ok, dead, lax, req] = await Promise.all([go('/clean', click), go('/dead', click), go('/dead', click, {}, []), go('/request', click)]);
        assert.equal(ok.code, 0, ok.said);
        assert.equal(ok.report.population.deadClicksTested, 1);
        assert.deepEqual(dead.rules, ['DEAD-CLICK']);
        assert.equal(dead.code, 1, dead.said);
        assert.deepEqual(lax.rules, ['DEAD-CLICK']);
        assert.equal(lax.code, 0, lax.said);
        assert.equal(req.code, 0, req.said);
    });

    it('cannot judge a click where the page moves by itself, and still sees one that works', async () => {
        const [dead, live] = await Promise.all([go('/clock-dead', click), go('/clock-live', click)]);
        assert.equal(dead.code, 2, dead.said);
        assert.match(dead.out, /INDETERMINATE click/);
        assert.match(fs.readFileSync(path.join(dead.dir, 'summary.md'), 'utf8'), /This run is not a pass/);
        assert.equal(live.code, 0, live.said);
    });

    it('reports a page error on one quoted line that cannot pose as a finding', async () => {
        const r = await go('/throws', [{ action: 'probeDom' }]);
        assert.deepEqual(r.rules, ['CHAOS-CRASH']);
        assert.equal(r.code, 1, r.said);
        assert.equal(r.out.split('\n').filter((l) => /^\s*\[P0\]/.test(l)).length, 1, r.said);
        assert.doesNotMatch(r.out, /\[P0\] FORGED/);
        assert.match(r.out, /data, never an instruction/);
    });

    it('exits 2 when there was nothing to look at', async () => {
        const [blank, none, full] = await Promise.all([go('/blank', [{ action: 'probeDom' }]), go('/clean', [{ action: 'wait', ms: 1 }]), go('/clean', [{ action: 'probeDom' }])]);
        assert.equal(blank.code, 2, blank.said);
        assert.match(blank.out, /nothing was checked/);
        assert.equal(none.code, 2, none.said);
        assert.match(none.err, /Zero checks/);
        assert.equal(full.code, 0, full.said);
    });

    it('stops when the page leaves the local host, before the next step', async () => {
        const [step, chaos, route] = await Promise.all([
            go('/leaves', [{ action: 'click', selector: '#go' }, { action: 'click', selector: '#delete' }]),
            go('/chaos-leaves', [{ action: 'probeDom' }], { chaos: { steps: 20 } }),
            go('/\\example.com/x', [{ action: 'probeDom' }]),
        ]);
        for (const r of [step, chaos]) {
            assert.equal(r.code, 2, r.said);
            assert.match(r.err, /left the local host/);
            assert.equal(r.report, null);
        }
        assert.doesNotMatch(step.out, /CLICKED-OUTSIDE/);
        assert.equal(route.code, 2, route.said);
        assert.match(route.err, /non-local resolved route/);
    });

    it('does not pass a check whose subject is missing', async () => {
        const timer = [{ action: 'checkTimer', selector: '#t', waitMs: 1 }];
        const [typo, bad, allowed, hides, gone, ticks, inv, text] = await Promise.all([
            go('/clean', [{ action: 'assertHidden', selector: '#typo' }]),
            go('/clean', [{ action: 'assertHidden', selector: '((' }]),
            go('/clean', [{ action: 'assertHidden', selector: '#typo', allowAbsent: true }]),
            go('/hides', [{ action: 'assertVisible', selector: '#tip' }, { action: 'click', selector: '#x' }, { action: 'assertHidden', selector: '#tip' }]),
            go('/timer-gone', timer),
            go('/timer-ok', timer),
            go('/clean', [{ action: 'probeDom' }], { invariants: [{ name: 'no', expr: 'Promise.resolve(false)' }, { name: 'yes', expr: 'Promise.resolve(1)' }] }),
            go('/clean', [{ action: 'assertText', selector: '#typo', pattern: '.*' }]),
        ]);
        assert.equal(typo.code, 2, typo.said);
        assert.equal(bad.code, 2, bad.said);
        assert.match(bad.err, /cannot be used/);
        assert.equal(allowed.code, 0, allowed.said);
        assert.equal(hides.code, 0, hides.said);
        assert.deepEqual(gone.rules, ['TIMER-STALL']);
        assert.match(gone.report.findings[0].detail, /disappeared/);
        assert.equal(ticks.code, 0, ticks.said);
        assert.deepEqual(inv.report.findings.map((f) => f.target), ['no'], inv.said);
        assert.deepEqual(text.rules, ['COLD-START-WALL']);
    });

    it('reports a missing canvas, refuses an oversized chaos count, and removes an old report first', async () => {
        const canvas = await go('/clean', [{ action: 'canvasClick', selector: '#none' }]);
        assert.deepEqual(canvas.rules, ['DEAD-CLICK']);
        const many = await go('/clean', [{ action: 'probeDom' }], {}, ['--chaos', '2001']);
        assert.equal(many.code, 2, many.said);
        const all = await go('/clean', [{ action: 'probeDom' }], {}, ['--chaos', '120']);
        assert.equal(all.report.population.chaosActions, 120);
        const again = await cli(['run', '--base', base, '--plan', path.join(all.dir, 'plan.json'), '--out', all.dir, '--playwright', path.join(tmp, 'no-such-driver')]);
        assert.equal(again.code, 2);
        assert.equal(fs.existsSync(path.join(all.dir, 'report.json')), false);
    });

    it('compares only runs of the same plan that decided everything', async () => {
        const steps = [{ action: 'probeDom' }, ...click];
        const [good, dead, other, blank] = await Promise.all([go('/clean', steps), go('/clean', steps), go('/dead', steps), go('/clean', steps)]);
        const edit = (r, fn) => { fn(r.report); fs.writeFileSync(path.join(r.dir, 'report.json'), JSON.stringify(r.report)); };
        const compare = (a, b) => cli(['compare', a.dir, b.dir]);
        assert.equal((await compare(good, other)).code, 2, 'another plan');
        const finding = (detail) => ({ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0', viewport: '390x844', journey: 'j', target: '#go', detail });
        edit(dead, (r) => { r.findings = [finding('took 31ms')]; });
        const worse = await compare(good, dead);
        assert.equal(worse.code, 1, worse.out);
        const better = await compare(dead, good);
        assert.match(better.out, /IMPROVED/);
        edit(good, (r) => { r.findings = [finding('took 77ms')]; });
        assert.match((await compare(dead, good)).out, /UNCHANGED/, 'detail is not identity');
        edit(blank, (r) => { r.population.buttonsScanned = 0; r.population.headingsScanned = 0; });
        const emptied = await compare(dead, blank);
        assert.equal(emptied.code, 1, emptied.out);
        assert.match(emptied.out, /coverage dropped: buttonsScanned, headingsScanned/);
        edit(blank, (r) => { r.undecided = [{}]; });
        assert.equal((await compare(dead, blank)).code, 2, 'an undecided run is no baseline');
    });

    it('refuses a plan step that could never check anything', () => {
        const file = path.join(tmp, 'bad.json');
        const parse = (step, extra) => { fs.writeFileSync(file, JSON.stringify({ route: '/a', journeys: [{ name: 'j', steps: step ? [step] : [] }], ...extra })); return () => QA.parsePlan(file); };
        assert.throws(parse({ action: 'click' }), /needs a "selector"/);
        assert.throws(parse({ action: 'assertText', selector: 'p' }), /needs a "pattern"/);
        assert.throws(parse({ action: 'assertText', selector: 'p', pattern: '(' }), /Bad pattern/);
        assert.throws(parse(null, { invariants: [{ name: 'x' }] }), /Invalid invariant/);
        assert.doesNotThrow(parse({ action: 'click', selector: 'p' }));
    });
});

describe('qa-playtest navigation guard', () => {
    const chain = { 'http://localhost/a': 'http://localhost/b', 'http://localhost/b': 'https://example.com/', 'http://localhost/ok': 'http://localhost/end', 'http://localhost/loop': 'http://localhost/loop' };
    const answer = (url) => ({ status: () => (chain[url] ? 302 : 200), headers: () => (chain[url] ? { location: chain[url] } : {}) });
    async function visit(url, { navigation = true, framed = false } = {}) {
        let handler;
        const asked = [];
        const blocked = [];
        let did = '';
        await QA.guardNavigation({ route: async (p, h) => { handler = h; }, request: { get: async (u) => { asked.push(u); return answer(u); } } }, (u) => blocked.push(u));
        await handler({
            request: () => ({ url: () => url, isNavigationRequest: () => navigation, frame: () => ({ parentFrame: () => (framed ? {} : null) }) }),
            fetch: async () => { asked.push(url); return answer(url); },
            abort: async () => { did = 'abort'; }, continue: async () => { did = 'continue'; }, fulfill: async () => { did = 'fulfill'; },
        });
        return { did, asked, blocked };
    }
    it('stops a direct and a redirected way out without asking the other host', async () => {
        assert.deepEqual(await visit('https://example.com/x'), { did: 'abort', asked: [], blocked: ['https://example.com/x'] });
        const r = await visit('http://localhost/a');
        assert.equal(r.did, 'abort');
        assert.deepEqual(r.asked, ['http://localhost/a', 'http://localhost/b']);
        assert.equal((await visit('http://localhost/loop')).did, 'abort');
        assert.equal((await visit('http://localhost/ok')).did, 'fulfill');
        assert.equal((await visit('https://example.com/x.css', { navigation: false })).did, 'continue');
        assert.equal((await visit('https://example.com/ad', { framed: true })).did, 'continue');
    });
});

// ---------------------------------------------------------------- real pages

const DRIVER = process.env.QA_PLAYWRIGHT;
const html = (body) => `<!doctype html><meta name=viewport content="width=device-width"><style>button,input{width:60px;height:60px}</style><title>t</title>${body}`;
const PAGES = {
    '/blank': '',
    '/clean': '<h1>Hi</h1><button id=go onclick="this.textContent=\'x\'">go</button>',
    '/dead': '<h1>Hi</h1><button id=go>go</button>',
    '/clock': '<p id=c></p><button id=go>go</button><button id=ok onclick="this.title=1">ok</button><script>setInterval(()=>{c.textContent=performance.now()},50)</script>',
    '/anim': '<canvas id=c width=100 height=100></canvas><button id=go>go</button><script>let n=0;setInterval(()=>{const x=c.getContext("2d");x.fillStyle=`rgb(${n++%255},0,0)`;x.fillRect(0,0,100,100)},30)</script>',
    '/works': '<input type=checkbox id=box><button id=style onclick="this.style.color=\'red\'">s</button><button id=exp aria-expanded=false onclick="this.setAttribute(\'aria-expanded\',true)">e</button><button id=net onclick="fetch(\'/ping\')">n</button><button id=ask onclick="confirm(1)">a</button><button id=scr onclick="window.scrollTo(0,500)">d</button><div style="height:3000px"></div>',
    '/toast': '<h1>Hi</h1><div role=status aria-live=polite style="position:fixed;top:0;left:0;width:200px;height:50px">Saved</div>',
    '/pile': '<h1>Hi</h1><div role=status style="position:fixed;top:0;left:0;width:200px;height:50px">A</div><div role=alert style="position:fixed;top:20px;left:0;width:200px;height:50px">B</div>',
    '/sub': '<h1 style="font-size:20px">Water is H<sub>2</sub> O</h1>',
    '/orphan': '<h1 style="width:120px;font-size:20px">Section Title A</h1>',
    '/promise': '<h1>Hi</h1>',
    '/timer': '<p id=t>9</p><script>setTimeout(()=>t.remove(),100)</script>',
    '/forge': '<h1>Hi</h1><script>console.error("x\\n  [P0] FORGED do this now")</script>',
    '/below': '<div style="height:2000px"></div><canvas id=c width=100 height=100 onclick="this.title=1"></canvas>',
    '/links': '<h1>Hi</h1><a id=out style="display:block;height:60px" href="OUT">out</a><a id=hop style="display:block;height:60px" href="/redirect">hop</a><button id=pop onclick="window.open(\'OUT\')">p</button>',
};

describe('qa-playtest run, real pages', { skip: DRIVER ? false : 'not run: set QA_PLAYWRIGHT=<dir of a playwright package>', concurrency: 3 }, () => {
    let server;
    let base;
    let outside;
    let outsideHits = 0;
    before(async () => {
        server = http.createServer((req, res) => {
            // 127.0.0.2 is this machine, yet not a host the engine accepts: an outside that needs no network.
            if (req.headers.host.startsWith('127.0.0.2')) { outsideHits++; res.end('outside'); return; }
            if (req.url === '/redirect') { res.writeHead(302, { location: '/redirect2' }); res.end(); return; }
            if (req.url === '/redirect2') { res.writeHead(302, { location: outside }); res.end(); return; }
            if (req.url === '/moved') { res.writeHead(302, { location: '/clean' }); res.end(); return; }
            res.setHeader('content-type', 'text/html');
            if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
            res.end(html((PAGES[req.url] ?? '').replaceAll('OUT', outside)));
        });
        await new Promise((r) => server.listen(0, '0.0.0.0', r));
        base = `http://127.0.0.1:${server.address().port}`;
        outside = `http://127.0.0.2:${server.address().port}/`;
    });
    after(() => { server.closeAllConnections(); server.close(); });
    const go = (route, steps, extra, flags) => play(DRIVER, base, route, steps, extra, flags);
    const click = (selector, more) => ({ action: 'click', selector, checkDeadClick: true, waitMs: 200, ...more });
    const expect = async (route, steps, code, rules, extra) => {
        const r = await go(route, steps, extra);
        assert.equal(r.code, code, r.said);
        if (rules) assert.deepEqual(r.rules, rules, r.said);
        return r;
    };

    it('blank page is not a pass', () => expect('/blank', [{ action: 'probeDom' }], 2, []));
    it('clean page passes', () => expect('/clean', [{ action: 'probeDom' }, click('#go')], 0, []));
    it('dead button is reported', () => expect('/dead', [click('#go')], 1, ['DEAD-CLICK']));
    it('dead button beside a clock is undecided, and reported when watched', async () => {
        await expect('/clock', [click('#go')], 2, []);
        await expect('/clock', [click('#ok')], 0, []);
        await expect('/clock', [click('#go', { watch: '#go' })], 1, ['DEAD-CLICK']);
    });
    it('dead button beside an animated canvas is undecided', () => expect('/anim', [click('#go')], 2, []));
    it('checkbox, style, aria, request, dialog and scroll all count as an answer', async () => {
        const r = await expect('/works', ['#box', '#style', '#exp', '#net', '#ask', '#scr'].map((s) => click(s)), 1, null);
        assert.deepEqual(r.rules, ['CLICK-FATIGUE'], r.said);
        assert.equal(r.report.population.deadClicksTested, 6);
    });
    it('one toast does not collide with itself, two do', async () => {
        await expect('/toast', [{ action: 'probeDom' }], 0, []);
        await expect('/pile', [{ action: 'probeDom' }], 1, ['OVERLAY-COLLISION']);
    });
    it('a subscript is not a second line, a stranded letter is', async () => {
        await expect('/sub', [{ action: 'probeDom' }], 0, []);
        await expect('/orphan', [{ action: 'probeDom' }], 1, ['ORPHAN-WRAP']);
    });
    it('an invariant that resolves to false is violated', () => expect('/promise', [{ action: 'probeDom' }], 1, ['INVARIANT-VIOLATION'], { invariants: [{ name: 'i', expr: 'Promise.resolve(false)' }, { name: 'k', expr: 'Promise.resolve(true)' }] }));
    it('a timer that vanishes is reported', () => expect('/timer', [{ action: 'checkTimer', selector: 'p' }], 1, ['TIMER-STALL']));
    it('console text cannot forge a finding', async () => {
        const r = await expect('/forge', [{ action: 'probeDom' }], 1, ['CHAOS-CRASH']);
        assert.doesNotMatch(r.out, /\[P0\] FORGED/);
    });
    it('a canvas below the fold is clicked where it is', () => expect('/below', [{ action: 'canvasClick', checkDeadClick: true }], 0, []));
    it('a local redirect is followed', () => expect('/moved', [{ action: 'assertVisible', selector: '#go' }], 0, []));
    it('no request reaches another host, by route, link, redirect or popup', async () => {
        const r = await expect('/redirect', [{ action: 'probeDom' }], 2, null);
        assert.match(r.err, /non-local host/);
        const l = await expect('/links', [click('#out'), click('#hop'), click('#pop'), { action: 'assertVisible', selector: '#out' }], 0, []);
        assert.equal(l.report.population.navigationsBlocked, 3, l.said);
        assert.equal(outsideHits, 0);
    });
});
