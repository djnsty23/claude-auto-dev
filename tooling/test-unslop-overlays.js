#!/usr/bin/env node
'use strict';
// Suite for the opened-menu rule: overlay-reach.js (the in-page harvest, the
// driver and the judge), its OVERLAY-UNREACHABLE verdict inside
// layout-checks.js analyse(), the short phone viewports, and the sweep's
// --live-read-only flag.
//
// WHAT IT RUNS AGAINST. tooling/fixtures/layout/overlays/records.json, one
// record per fixture case and viewport, captured from a REAL browser by
// `node tooling/capture-component-fixtures.js --overlays --playwright <dir>`
// through the sweep's own capture(). menu.html says what each case is.
//
// The expected hidden pixels are worked out here from the fixture's CSS (a 49px
// bar, 48px items), not read from the judge, so weakening the judge cannot
// weaken them. With UNSLOP_PLAYWRIGHT=<dir of a playwright package> the live
// leg re-captures every case and requires the same verdicts.
//
// Run: node tooling/test-unslop-overlays.js

const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'plugins', 'autodev-core', 'scripts');
const SWEEP_FILE = path.join(SCRIPTS, 'unslop-sweep.js');
const OVERLAYS = require(path.join(SCRIPTS, 'overlay-reach.js'));
const CHECKS = require(path.join(SCRIPTS, 'layout-checks.js'));
const SWEEP = require(SWEEP_FILE);
const DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'overlays');
const SNAPS = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'components', 'snapshots');
const CODE = 'OVERLAY-UNREACHABLE';

let passed = 0;
const failures = [];
function check(name, cond, detail) {
    if (cond) { passed++; return; }
    failures.push(name + (detail === undefined ? '' : '  got ' + JSON.stringify(detail).slice(0, 400)));
}

// ------------------------------------------------------------ expectations

const HEIGHT = { 390: 844, '390x664': 664, '414x736': 736, 1280: 844 };
const VIEWS = Object.keys(HEIGHT).sort();
// Where the list ends when open: its top, plus 24 items (15 for
// tall-only and offset-fits). A bar under the banner is measured once it sticks.
const past = (end) => (h) => Math.max(0, end - h);
const FIRES = {
    'sticky-defect': past(48 + 24 * 48),
    'fixed-defect': past(49 + 24 * 48),
    clipped: past(49 + 24 * 48),
    locked: past(48 + 24 * 48),
    closes: past(49 + 24 * 48),
    'top-cut': (h) => (24 * 48 - h) / 2,
    sheet: (h) => 24 * 48 - h,
    'tall-only': past(49 + 15 * 48),
    covered: () => 0,
    'sticky-release': past(48 + 24 * 48),
    'offset-fits': past(48 + 15 * 48),
};
const PASSES = ['sticky-fixed', 'fixed-fixed', 'dropdown', 'flow'];
const OTHER = ['dead', 'marked', 'none', 'unsafe'];
const CASES = [...Object.keys(FIRES), ...PASSES, ...OTHER];
// How each defect must be explained: the reason has to be the planted one.
const WHY = {
    'sticky-defect': /position sticky and does not scroll/, 'fixed-defect': /position fixed and does not scroll/,
    clipped: /hides its overflow \(overflow-y: hidden\)/, locked: /page is scroll-locked/, closes: /closes when the page scrolls/,
    'top-cut': /position fixed and does not scroll/, sheet: /the first item "First section".*position fixed and does not scroll/, 'tall-only': /position fixed and does not scroll/, covered: /div\.strip covers it/,
    'sticky-release': /position sticky and does not scroll/, 'offset-fits': /position sticky and does not scroll/,
};

/** One capture's verdict against the table. `r` is analyse() output. */
function grade(tag, name, view, r) {
    const c = r.counts && r.counts.overlays;
    const hits = (r.findings || []).filter((f) => f.code === CODE);
    if (!c || c.status !== 'MEASURED') { check(`${tag}: the menu leg measured`, false, c); return; }
    const h = HEIGHT[view];
    if (name === 'none') { check(`${tag}: no trigger, no finding`, c.found === 0 && !hits.length, c); return; }
    if (name === 'unsafe') { check(`${tag}: no unsafe control is a trigger`, c.found === 0 && c.opened === 0, c); return; }
    if (name === 'dead') { check(`${tag}: a trigger that opens nothing is counted, not passed`, c.found === 1 && c.noPanel === 1 && c.panels === 0 && !hits.length, c); return; }
    check(`${tag}: one trigger found, one panel opened and judged`, c.found === 1 && c.opened === 1 && c.panels === 1, c);
    if (name === 'marked') { check(`${tag}: a marked panel is counted as marked`, c.markedOk === 1 && !hits.length, c); return; }
    const fires = FIRES[name] && (name === 'covered' || FIRES[name](h) > 0);
    if (!fires) { check(`${tag}: passes`, !hits.length && c.unreachable === 0, hits[0]); return; }
    check(`${tag}: fires once`, hits.length === 1 && c.unreachable === 1, c);
    const d = hits[0] && hits[0].detail;
    check(`${tag}: ${FIRES[name](h)}px hidden`, !!d && Math.abs(d.hiddenPx - FIRES[name](h)) <= 1, d && d.hiddenPx);
    check(`${tag}: names the item, the trigger and the panel`, !!d && d.item === (name === 'sheet' ? 'First section' : 'Last section') && /^Overview/.test(d.triggerLabel) && /\.toggle$/.test(d.trigger) && /nav\.list$/.test(d.panel), d);
    check(`${tag}: gives the planted reason`, !!hits[0] && WHY[name].test(hits[0].note), hits[0] && hits[0].note);
}

const snapOf = (overlays, width) => Object.assign(JSON.parse(fs.readFileSync(path.join(SNAPS, `components-clean-${width >= 768 ? 1280 : width}.json`), 'utf8')), { overlays });

// ------------------------------------------------------------ records

const RECORDS = JSON.parse(fs.readFileSync(path.join(DIR, 'records.json'), 'utf8'));
let judged = 0;
check('records: every case at every viewport, and nothing else',
    Object.keys(RECORDS).sort().join() === CASES.flatMap((n) => VIEWS.map((v) => `${n}@${v}`)).sort().join(), Object.keys(RECORDS).length);
for (const name of CASES) {
    for (const view of VIEWS) {
        const rec = RECORDS[`${name}@${view}`];
        if (!rec) continue;
        check(`${name}@${view}: captured by the current harvester (else re-capture with --overlays)`, rec.sha === OVERLAYS.overlaySha(), rec.sha);
        grade(`${name}@${view}`, name, view, CHECKS.analyse(snapOf(rec, parseInt(view, 10))));
        judged++;
    }
}
check('records: a tall viewport alone would have missed a menu', (() => {
    const at = (v) => OVERLAYS.judgeOverlays(RECORDS[`tall-only@${v}`], CHECKS.DEFAULTS, 390).findings.length;
    return at('390') === 0 && at('390x664') === 1 && at('414x736') === 1;
})());

// ------------------------------------------------------------ the judge

{
    const T = CHECKS.DEFAULTS;
    for (const [what, rec] of [['a failed leg', { status: 'UNMEASURED', reason: 'x', overlays: [] }], ['no record', null]]) {
        const j = OVERLAYS.judgeOverlays(rec, T, 390);
        check(`judge: ${what} reads UNMEASURED with null counts, never 0`, j.counts.status === 'UNMEASURED' && j.counts.found === null && j.counts.panels === null && !j.findings.length, j.counts);
    }
    const rec = JSON.parse(JSON.stringify(RECORDS['fixed-fixed@390x664']));
    const last = rec.overlays[0].items.find((m) => m.role === 'last');
    last.cutPx = T.overlayTolPx;
    check('judge: exactly the tolerance passes', OVERLAYS.judgeOverlays(rec, T, 390).findings.length === 0);
    last.cutPx = T.overlayTolPx + 0.5;
    check('judge: past the tolerance fires', OVERLAYS.judgeOverlays(rec, T, 390).findings.length === 1);
    last.cutPx = 0; last.hit = false;
    check('judge: an item on screen that a tap misses fires', OVERLAYS.judgeOverlays(rec, T, 390).findings.length === 1);
    rec.overlays[0].status = 'UNMEASURED';
    const u = OVERLAYS.judgeOverlays(rec, T, 390).counts;
    check('judge: an unmeasured panel is not judged', u.panels === 0 && u.unmeasured === 1 && u.unreachable === 0, u);
    check('wiring: weight, overflow family and knob exist', SWEEP.RULE_WEIGHT[CODE] === 5 && SWEEP.scoreOf({ status: 'MEASURED', findings: [{ code: CODE }], counts: {} }).ooc === 1 && T.overlayTolPx === 2);
    check('harvester: never scrolls an item the way a finger cannot', !/\.scrollIntoView\(/.test(OVERLAYS.overlaySource({ op: 'find' })));
}

// ------------------------------------------------------------ the driver

const fast = { appearMs: 30, settleMs: 60, frameGapMs: 1, scrollGapMs: 1 };
const trig = (id, over) => Object.assign({ id, sel: 'button.m' + id, label: 'Menu ' + id, why: 'aria-expanded', rank: 3, open: false, lm: 'header', shape: 's' + id }, over);

/** A scripted page: each press toggles that trigger's panel. */
function fakePage(spec) {
    const s = Object.assign({ triggers: [], url: 'http://localhost:1/', closes: true }, spec);
    const log = [];
    let open = null;
    let url = s.url;
    let n = 0;
    return {
        log,
        url: () => url,
        waitForTimeout: () => new Promise((r) => setTimeout(r, 1)),
        keyboard: { press: async () => { if (s.closes) open = null; } },
        locator: (q) => ({ first: () => ({
            hover: async () => { log.push('hover'); if (s.opensOnHover) open = Number(/\d+/.exec(q)[0]); },
            click: async () => {
                const id = Number(/\d+/.exec(q)[0]);
                log.push('click ' + id);
                if (s.clickFails) throw new Error('not clickable\nstack');
                if (s.navigates) { url = 'http://localhost:1/away'; return; }
                if (open === id) { if (s.closes) open = null; } else if (!s.dead) open = id;
            },
        }) }),
        evaluate: async (src) => {
            if (s.snapshot && String(src).startsWith('(function (o)')) return s.snapshot;
            if (s.snapshot && String(src).startsWith('(function sliderHarvest')) return { sliders: [] };
            if (s.empty) return undefined;
            if (s.throws) throw new Error('context destroyed\nstack');
            const o = JSON.parse(/\)\((\{[^{}]*\})\)$/.exec(src)[1]);
            if (o.op === 'find') return { triggers: s.triggers, hidden: 0, unsafe: 0 };
            if (o.op === 'base') return { showing: 5 };
            if (o.op === 'state') {
                if (open === null) return { panel: null, fresh: 0, says: !!s.says };
                return { panel: { sel: 'nav', ok: [], box: { h: s.jitter ? n++ : 9 }, items: s.items === undefined ? 2 : s.items }, roles: ['last'], animating: false, locked: false, viewport: { w: 390, h: 664 } };
            }
            return { role: o.role, label: 'Last', cutPx: 0, hit: true, box: { y: 1, h: 48 }, locked: false, pageMovedPx: 0 };
        },
        goto: async () => { log.push('goto'); open = null; url = s.url; return { status: () => 200 }; },
        restore: async () => { log.push('reload'); open = null; url = s.url; },
    };
}

async function driverTests() {
    const go = (spec, over) => { const p = fakePage(spec); return OVERLAYS.measureOverlays(p, Object.assign({ reload: p.restore }, fast, over)).then((r) => ({ r, p })); };
    let { r, p } = await go({ empty: true });
    check('driver: a page whose harvest returns nothing is UNMEASURED', r.status === 'UNMEASURED' && r.found === null, r);
    ({ r } = await go({ throws: true }));
    check('driver: a harvest that throws is UNMEASURED with the first line', r.status === 'UNMEASURED' && r.reason === 'overlay harvest failed: context destroyed', r.reason);
    ({ r, p } = await go({ triggers: [trig(0), trig(1)] }));
    check('driver: two menus, both judged, closed without a reload', r.overlays.every((v) => v.status === 'MEASURED') && !p.log.includes('reload'), [r.overlays, p.log]);
    ({ r } = await go({ triggers: [trig(0)], dead: true }));
    check('driver: nothing appeared reads NO-PANEL', r.overlays[0].status === 'NO-PANEL', r.overlays[0]);
    ({ r } = await go({ triggers: [trig(0)], dead: true, says: true }));
    check('driver: a trigger that says open with no panel is UNMEASURED, not a pass', r.overlays[0].status === 'UNMEASURED' && /says it is open/.test(r.overlays[0].reason), r.overlays[0]);
    ({ r } = await go({ triggers: [trig(0)], jitter: true }));
    check('driver: a panel that never holds still is UNMEASURED', r.overlays[0].status === 'UNMEASURED' && /hold still/.test(r.overlays[0].reason), r.overlays[0]);
    ({ r } = await go({ triggers: [trig(0)], clickFails: true }));
    check('driver: a failed press is UNMEASURED with its reason', r.overlays[0].reason === 'pressing it failed: not clickable', r.overlays[0]);
    ({ r, p } = await go({ triggers: [trig(0), trig(1)], navigates: true }));
    check('driver: a trigger that leaves the page is UNMEASURED and the page is restored', r.overlays.every((v) => v.reason === 'the trigger left the page') && p.log.filter((x) => x === 'reload').length === 2, [r.overlays, p.log]);
    ({ r, p } = await go({ triggers: [trig(0), trig(1)], closes: false }));
    check('driver: a panel that will not close forces a reload', p.log.includes('reload') && r.overlays[1].status === 'MEASURED', [r.overlays[1], p.log]);
    ({ r } = await go({ triggers: [trig(0), trig(1)], closes: false }, { reload: null }));
    check('driver: with no way back, the rest is UNMEASURED', r.overlays[0].status === 'MEASURED' && r.overlays[1].status === 'UNMEASURED' && /could not be restored/.test(r.overlays[1].reason), r.overlays[1]);
    ({ r, p } = await go({ triggers: [trig(0, { open: true }), trig(1, { rank: 0 }), trig(2, { shape: 'x' }), trig(3, { shape: 'x' })] }, { maxTriggers: 1, maxPerShape: 1 }));
    check('driver: open, capped and repeated triggers are counted, the likeliest menu goes first',
        r.overlays.map((v) => v.status).join() === 'SKIPPED,MEASURED,SKIPPED,UNMEASURED' && p.log.filter((x) => /^click/.test(x))[0] === 'click 2', r.overlays.map((v) => [v.trigger.label, v.status, v.reason]));
    ({ r, p } = await go({ triggers: [trig(0)], opensOnHover: true }, { hover: true }));
    check('driver: a menu that hovering opened is not pressed shut', r.overlays[0].status === 'MEASURED' && !p.log.includes('click 0'), p.log);
}

/** reachItem() against a panel that a script puts back after each page scroll. */
async function pinnedTests() {
    let pages = 0;
    const page = {
        waitForTimeout: async () => {},
        evaluate: async (src) => {
            const o = JSON.parse(/\)\((\{[^{}]*\})\)$/.exec(src)[1]);
            if (o.page) { pages++; return { role: 'last', cutPx: 0, hit: true, box: { y: 300 }, pageMovedPx: 400, stuckPx: 0 }; }
            return { role: 'last', cutPx: 500 - 5 * pages, hit: false, box: { y: 1100 - 5 * pages }, locked: false, pageMovedPx: 0, stuckPx: 0 };
        },
    };
    const m = await OVERLAYS.reachItem(page, 0, 'last', Object.assign({ tolPx: 2 }, OVERLAYS.LIMITS, fast));
    check('driver: a panel that a script puts back is pinned, and the page is not scrolled further', pages === 1 && m.stuckPx === 395 && m.cutPx === 495, [pages, m]);
}

async function namedTests() {
    const go = async (why, items) => {
        const p = fakePage({ triggers: [trig(0, { why }), trig(1)], items });
        const rec = await OVERLAYS.measureOverlays(p, Object.assign({ tolPx: 2 }, fast));
        return rec.overlays[0];
    };
    const picker = await go('named menu', 0);
    check('driver: a button only named "menu" that shows nothing to press opened no panel', picker.status === 'NO-PANEL' && !picker.panel && /nothing to press/.test(picker.reason), picker);
    const menu = await go('named menu', 2);
    check('driver: a button only named "menu" that shows items is judged', menu.status === 'MEASURED', menu);
    const said = await go('aria-expanded', 0);
    check('driver: a button that says it expands is judged even when its text holds no items', said.status === 'MEASURED', said);
}

async function captureTests() {
    const p = fakePage({ triggers: [trig(0), trig(1)], closes: false, snapshot: snapOf(undefined, 390) });
    const cap = await SWEEP.capture(p, 'http://localhost:1/', 390, { overlayLimits: fast });
    const o = cap.snapshot.overlays;
    check('capture: a menu that will not close is reset by loading the page again, and the next is still judged',
        p.log.filter((x) => x === 'goto').length === 3 && o.overlays.length === 2 && o.overlays.every((v) => v.status === 'MEASURED'), [p.log, o]);
    const off = await SWEEP.capture(fakePage({ triggers: [trig(0)], snapshot: snapOf(undefined, 390) }), 'http://localhost:1/', 390, { overlays: false });
    check('capture: --no-overlays opens nothing and records nothing', !off.snapshot.overlays, off.snapshot.overlays);
}

// ------------------------------------------------------------ viewports, scorecard, compare

function viewportTests() {
    check('viewports: the default matrix has both short phones', SWEEP.parseViewports().map((v) => v.key).join() === '390,414,1280,390x664,414x736');
    check('viewports: 390x844 is plain 390, so old baselines still match', SWEEP.parseViewports('390x844')[0].key === 390);
    let threw = null;
    try { SWEEP.parseViewports('390,tall'); } catch (e) { threw = e; }
    check('viewports: an unreadable one is refused with exit 2', !!threw && threw.exitCode === 2, threw && threw.message);
    const f = { code: CODE, sel: 'nav', detail: {}, note: 'n', threshold: 't' };
    const cap = (viewport, findings, panels) => ({ route: '/', state: 'signed-out', width: 390, ...(viewport ? { viewport } : {}), result: { status: 'MEASURED', findings, counts: { overlays: { status: 'MEASURED', found: 1, opened: panels, panels, noPanel: 1 - panels, skipped: 0, unmeasured: 0, unreachable: findings.length } } } });
    const caps = [cap(null, [], 1), cap('390x664', [f], 1)];
    const meta = { widths: [390, '390x664'] };
    const before = SWEEP.scorecardOf(caps, meta);
    check('scorecard: 390 and 390x664 are separate rows', Object.keys(before.routes[0].widths).join() === '390,390x664', Object.keys(before.routes[0].widths));
    check('ranking: the short viewport is named', SWEEP.rankFindings(caps)[0].widths.join() === '390x664', SWEEP.rankFindings(caps)[0].widths);
    const report = SWEEP.printReport({ meta, captures: caps });
    check('report: prints the population per viewport', report.includes('  390: 1 / 1 / 1 / 0 / 0 / 0 / 0 over 1 of 1 captures') && report.includes('  390x664: 1 / 1 / 1 / 0 / 0 / 0 / 1 over 1 of 1 captures') && !/NO PANEL WAS JUDGED/.test(report), report);
    check('report: a sweep that judged no panel says so', /NO PANEL WAS JUDGED/.test(SWEEP.printReport({ meta, captures: [cap(null, [], 0)] })));
    const fixed = SWEEP.compareScorecards(before, SWEEP.scorecardOf([cap(null, [], 1), cap('390x664', [], 1)], meta), { codes: [CODE] });
    check('compare: a fixed menu counts', fixed.verdict === 'COUNTS', fixed);
    const gone = SWEEP.compareScorecards(before, SWEEP.scorecardOf([cap(null, [], 1), cap('390x664', [], 0)], meta), { codes: [CODE] });
    check('compare: a menu that no longer opens is not a fix', gone.verdict === 'REGRESSED-ELSEWHERE', gone.rises);
}

// ------------------------------------------------------------ live, read only

const FAKE = `
const fs = require('fs');
const log = (s) => fs.appendFileSync(process.env.FAKE_LOG, s + '\\n');
module.exports = { chromium: { launch: async () => ({
    close: async () => {},
    newContext: async (o) => { log('context sw=' + o.serviceWorkers + ' ' + o.viewport.width + 'x' + o.viewport.height); let h = null; return {
        route: async (g, fn) => { log('route ' + g); h = fn; },
        routeWebSocket: async () => log('sockets'),
        addInitScript: async () => log('storage'), addCookies: async () => log('cookies'), close: async () => {},
        newPage: async () => ({
            goto: async (u) => {
                log('goto ' + u);
                for (const [m, url] of [['GET', u], ['POST', u], ['GET', 'https://www.googletagmanager.com/gtm.js']])
                    if (h) h({ request: () => ({ method: () => m, url: () => url }), continue: () => log('sent ' + m + ' ' + url), abort: () => log('blocked ' + m + ' ' + url) });
                return { status: () => 200 };
            },
            url: () => 'https://shop.example.com/', evaluate: async (src) => (String(src).startsWith('(function (o)') ? JSON.parse(fs.readFileSync(process.env.FAKE_SNAP, 'utf8')) : undefined), waitForTimeout: async () => {}, waitForLoadState: async () => {}, waitForFunction: async () => {},
            screenshot: async () => Buffer.alloc(0), mouse: { move: async () => {} },
        }),
    }; },
}) } };`;

async function liveFlagTests() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unslop-overlays-'));
    const fake = path.join(tmp, 'fake-playwright.js');
    const list = path.join(tmp, 'routes.txt');
    const logFile = path.join(tmp, 'log.txt');
    fs.writeFileSync(fake, FAKE);
    fs.writeFileSync(list, '/\n');
    const run = (...args) => {
        fs.writeFileSync(logFile, '');
        const r = spawnSync(process.execPath, [SWEEP_FILE, 'sweep', '--out', path.join(tmp, 'out'), '--routes-file', list, '--playwright', fake, '--no-axe', '--quiet', ...args], { encoding: 'utf8', windowsHide: true, env: Object.assign({}, process.env, { FAKE_LOG: logFile, FAKE_SNAP: path.join(SNAPS, 'components-clean-390.json') }) });
        return { code: r.status, text: r.stdout + r.stderr, log: fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean) };
    };
    const LIVE = 'https://shop.example.com';
    let r = run('--base', LIVE);
    check('live: without the flag a live site is still refused', r.code === 2 && /local development host/.test(r.text) && !r.log.length, r);
    for (const extra of [['--email-env', 'A', '--password-env', 'B'], ['--password-env', 'B'], ['--login-path', '/in'], ['--signed-in-all'], ['--cookies', 'a=b'], ['--init-storage', list]]) {
        r = run('--base', LIVE, '--live-read-only', ...extra);
        check(`live: refused with ${extra[0]}, before a browser opens`, r.code === 2 && /signed out only/.test(r.text) && !r.log.length, r);
    }
    for (const base of ['http://shop.example.com', 'https://localhost:3000', 'https://user:pw@shop.example.com', 'https://10.0.0.1', 'file:///x']) {
        r = run('--base', base, '--live-read-only');
        check(`live: refuses ${base.replace('user:pw', 'credentials')}`, r.code === 2 && !r.log.length, r);
    }
    r = run('--base', LIVE, '--live-read-only', '--sitemap', 'https://other.example.net/sitemap.xml');
    check('live: refuses a sitemap on another host', r.code === 2 && /same host/.test(r.text), r);
    r = run('--base', LIVE, '--live-read-only', '--widths', '390x664');
    check('live: a signed-out live sweep runs', r.code === 0 && r.log.some((l) => l.startsWith('goto ')), r);
    const first = r.log.findIndex((l) => l.startsWith('goto '));
    check('live: the guard is on before the first page loads, with service workers blocked',
        r.log[0] === 'context sw=block 390x664' && r.log.indexOf('route **/*') > 0 && r.log.indexOf('route **/*') < first && r.log.indexOf('sockets') < first, r.log);
    check('live: reads are sent, writes and analytics are not', r.log.includes('sent GET https://shop.example.com/') && r.log.includes('blocked POST https://shop.example.com/') && r.log.includes('blocked GET https://www.googletagmanager.com/gtm.js') && !r.log.some((l) => /^sent POST|^sent .*googletag/.test(l)), r.log);
    const data = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'findings.json'), 'utf8'));
    check('live: the run records itself as live and what it blocked', !!data.meta.live && data.meta.live.blockedRequests >= 2, data.meta.live);
    check('live: the report says so', /live, read only: signed out/.test(SWEEP.printReport(data)));
    r = run('--base', 'http://localhost:3999', '--widths', '390');
    check('local: an ordinary sweep installs no live guard', r.code === 0 && !r.log.includes('route **/*'), r);
    let threw = false;
    try { await SWEEP.guardLive({ route: async () => { throw new Error('no routing'); } }); } catch { threw = true; }
    check('live: a context that cannot be guarded stops the sweep', threw);
    fs.rmSync(tmp, { recursive: true, force: true });
}

// ------------------------------------------------------------ real browser (optional)

async function browserTests() {
    const dir = process.env.UNSLOP_PLAYWRIGHT;
    if (!dir) { console.log('browser leg: not run (set UNSLOP_PLAYWRIGHT=<dir of a playwright package> to re-capture every case in a headless browser)'); return; }
    const pw = require(path.resolve(dir));
    const requests = [];
    const server = http.createServer((req, res) => {
        requests.push(req.method + ' ' + req.url);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(path.join(DIR, 'menu.html')));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    let browser = null;
    try {
        browser = await pw.chromium.launch({ headless: true });
        for (const name of CASES) {
            for (const v of SWEEP.parseViewports(VIEWS.join())) {
                const ctx = await browser.newContext(SWEEP.contextOptions(v.width, v.height));
                const pg = await ctx.newPage();
                const cap = await SWEEP.capture(pg, `http://127.0.0.1:${server.address().port}/menu.html?case=${name}`, v.width, {});
                const r = CHECKS.analyse(cap.snapshot);
                console.log(`browser ${name}@${v.key}: ${SWEEP.overlayLine(r.counts.overlays)}`);
                for (const f of r.findings.filter((x) => x.code === CODE)) console.log(`    ${CODE}: ${f.note}`);
                grade(`browser ${name}@${v.key}`, name, String(v.key), r);
                await ctx.close();
            }
        }
        check('browser: no control left the page or wrote', !requests.some((q) => !/^GET /.test(q) || /gone/.test(q)), requests.filter((q) => /gone|POST/.test(q)));
    } finally {
        if (browser) await browser.close();
        server.close();
    }
}

(async () => {
    try {
        await driverTests();
        await captureTests();
        await pinnedTests();
        await namedTests();
        viewportTests();
        await liveFlagTests();
        await browserTests();
    } catch (e) {
        failures.push('suite threw: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
    }
    if (failures.length) {
        console.log(`FAIL  ${failures.length} of ${failures.length + passed} assertions`);
        for (const f of failures) console.log('  x ' + f);
        process.exitCode = 1;
    } else {
        console.log(`PASS  ${passed} assertions over ${judged} real-browser menu records (${Object.keys(FIRES).length} planted defects, ${PASSES.length} correct menus, ${OTHER.length} controls at ${VIEWS.length} viewports), a scripted driver, and the live flag run as a command.`);
    }
})();
