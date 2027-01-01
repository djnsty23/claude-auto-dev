#!/usr/bin/env node
'use strict';
// Suite for the component rules (layout-checks.js analyseComponents), the
// component harvester (layout-probe.js harvestComponents) and the route sweep
// (unslop-sweep.js).
//
// WHAT IT RUNS AGAINST. Forty-five snapshots in
// tooling/fixtures/layout/components/snapshots, captured from a REAL browser
// by tooling/capture-component-fixtures.js through the sweep's own capture()
// adapter. None is hand-written: a snapshot invented here would encode this
// suite's model of what a browser returns, and every assertion over it would
// pass by construction.
//
//   header-mess       a signed-in app header assembled from four mismatched
//                     controls: every relevant rule must fire on it
//   header-fixed      the same header from one control size: zero findings
//   components-clean  shapes that look like defects and are not: zero
//                     findings, with every exemption exercised
//   plant-<rule>      the clean page with exactly one defect planted: its
//                     rule fires and no other rule does
//   false-positives   three classes a real sweep reported falsely, each
//                     beside its true positive: only the true ones fire
//   ragged-group      a wrapping action row as it shipped, one positive per
//                     RAGGED-GROUP trigger, and six shapes that must not fire
//   bar-<case>        one page bar each in a 2200px window: four cut off at a
//                     1440px container, ten that must stay quiet
//
// The browser half of the sweep is driven with a fake Playwright module, so
// the route loop, redirects, sign-in, axe and pixel-diff bookkeeping run here
// without a browser.
//
// Run: node tooling/test-unslop.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'plugins', 'autodev-core', 'scripts');
const CHECKS = require(path.join(SCRIPTS, 'layout-checks.js'));
const PROBE = require(path.join(SCRIPTS, 'layout-probe.js'));
const SWEEP = require(path.join(SCRIPTS, 'unslop-sweep.js'));
const GATE = path.join(SCRIPTS, 'rendered-layout-gate.js');
const SWEEP_CLI = path.join(SCRIPTS, 'unslop-sweep.js');
const SNAPS = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'components', 'snapshots');
const OLD_SNAPS = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'snapshots');

let passed = 0;
const failures = [];
function check(name, cond, detail) {
    if (cond) { passed++; return; }
    failures.push(name + (detail !== undefined ? '\n      -> ' + JSON.stringify(detail).slice(0, 600) : ''));
}
const load = (n) => JSON.parse(fs.readFileSync(path.join(SNAPS, n + '.json'), 'utf8'));
const codesOf = (r) => r.findings.map((f) => f.code);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unslop-test-'));

const WIDTHS = [390, 414, 1280, 2200];
const CODES = CHECKS.CODES;
// What the header defect must trip. The touch-only two apply below 768.
const HEADER_RULES = [
    CODES.ROW_HEIGHT, CODES.ROW_CENTER, CODES.ROW_BORDER, CODES.ROW_RADIUS, CODES.ROW_PADDING,
    CODES.GLUED_CONTROLS, CODES.DOUBLE_BORDER, CODES.SHORT_BAR,
];
const TOUCH_RULES = [CODES.NO_GUTTER, CODES.TAP_TARGET];

// ------------------------------------------------------------ fixtures are real

const files = fs.existsSync(SNAPS) ? fs.readdirSync(SNAPS).filter((f) => f.endsWith('.json')) : [];
check('73 component snapshots are committed (3 pages x 4 widths + 14 plants + false-positives + honeypot + ragged-group + 44 page bars)', files.length === 73, files.length);
const shas = new Set();
const probeShas = new Set();
for (const f of files) {
    const s = JSON.parse(fs.readFileSync(path.join(SNAPS, f), 'utf8'));
    shas.add(s.components && s.components.sha);
    probeShas.add(s.probeSha);
    check(`${f}: carries a component harvest`, s.components && Array.isArray(s.components.elements) && s.components.elements.length > (/^bar-/.test(f) ? 5 : 10), s.components && s.components.recorded);
    check(`${f}: was served from loopback, so it records no local path`, /^http:\/\/127\.0\.0\.1:\d+\//.test(s.viewport.url), s.viewport.url);
}
check('every component snapshot was taken by the CURRENT harvestComponents (re-run tooling/capture-component-fixtures.js after editing it)',
    shas.size === 1 && shas.has(PROBE.componentSha()), { inFixtures: [...shas], current: PROBE.componentSha() });
check('and by the current harvest()', probeShas.size === 1 && probeShas.has(PROBE.probeSha()), [...probeShas]);
check('harvest() itself is unchanged, so the 20 overflow fixtures stay valid',
    JSON.parse(fs.readFileSync(path.join(OLD_SNAPS, 'clean-390.json'), 'utf8')).probeSha === PROBE.probeSha());

// The harvester is self-contained: it is stringified into a page.
const src = PROBE.probeSource({ requestedWidth: 390 });
check('probeSource parses as one expression', (() => { try { new Function('return ' + src); return true; } catch { return false; } })());
check('probeSource carries both harvesters and both hashes',
    src.includes('autodev.components/1') && src.includes(PROBE.componentSha()) && src.includes(PROBE.probeSha()));

// ------------------------------------------------------------ the header

for (const w of WIDTHS) {
    const r = CHECKS.analyse(load(`header-mess-${w}`));
    const got = new Set(codesOf(r));
    for (const code of HEADER_RULES) check(`header-mess @${w}: ${code} fires`, got.has(code), [...got]);
    for (const code of TOUCH_RULES) {
        if (w < 768) check(`header-mess @${w}: ${code} fires`, got.has(code), [...got]);
        else check(`header-mess @${w}: ${code} is n/a at a desktop width, not 0`, r.counts.components[CHECKS.COUNT_KEY[code]] === null, r.counts.components);
    }
    const glued = r.findings.find((f) => f.code === CODES.GLUED_CONTROLS);
    check(`header-mess @${w}: the glued pair is the counter and the upgrade button`,
        glued && /a\.counter/.test(glued.sel) && /a\.pro/.test(glued.sel), glued && glued.sel);
    const dbl = r.findings.find((f) => f.code === CODES.DOUBLE_BORDER);
    check(`header-mess @${w}: the double border is the avatar inside its ring`,
        dbl && /span\.avatar/.test(dbl.sel) && dbl.detail.kind === 'nested', dbl && dbl.sel);
    const row = r.findings.find((f) => f.code === CODES.ROW_HEIGHT);
    check(`header-mess @${w}: the row finding names all four controls with their measured heights`,
        row && row.detail.items.length === 4 && row.detail.items.every((i) => typeof i.h === 'number'), row && row.detail);
    check(`header-mess @${w}: every finding carries its threshold`, r.findings.every((f) => typeof f.threshold === 'string' && f.threshold.length > 4));

    const fixed = CHECKS.analyse(load(`header-fixed-${w}`));
    check(`header-fixed @${w}: zero findings`, fixed.status === 'MEASURED' && fixed.findings.length === 0, codesOf(fixed));
    check(`header-fixed @${w}: and it judged the same row`, fixed.componentPopulation.rowLines >= 1 && fixed.componentPopulation.rowItems >= 4, fixed.componentPopulation);
}

// ------------------------------------------------------------ the clean control

const EXEMPTIONS = ['consistentGroup', 'selectedSegment', 'pillRadius', 'narrowAccent', 'barTrack', 'rail', 'fullBleed', 'inlineLink', 'wrappedByTarget'];
for (const w of WIDTHS) {
    const r = CHECKS.analyse(load(`components-clean-${w}`));
    check(`components-clean @${w}: zero findings`, r.status === 'MEASURED' && r.findings.length === 0, r.findings.map((f) => `${f.code} ${f.sel}`));
}
{
    const r = CHECKS.analyse(load('components-clean-390'));
    // An exemption that never fires on the control is not shown to be needed.
    for (const k of EXEMPTIONS) check(`components-clean @390: the ${k} exemption is exercised`, r.counts.components.exempt[k] > 0, r.counts.components.exempt);
    // The inline-run case is really there: three nowrap phrases of one
    // paragraph, inline, stacked on different lines, spaced unevenly. Without
    // this the "inline is not a rhythm" guard could pass on an empty case.
    const nw = load('components-clean-390').components.elements.filter((e) => /span\.nw/.test(e.sel));
    const gaps = nw.slice(1).map((e, k) => e.box.t - nw[k].box.b);
    check('components-clean @390: its inline phrases wrap onto separate lines, unevenly spaced',
        nw.length === 3 && nw.every((e) => e.d === 'inline') && gaps.every((g) => g >= -1) && Math.max(...gaps) - Math.min(...gaps) > CHECKS.DEFAULTS.rhythmTolPx,
        nw.map((e) => [e.d, e.box.t, e.box.b]));
    const pop = r.componentPopulation;
    check('components-clean @390: every rule had something to judge',
        pop.rowLines > 0 && pop.framedPairs > 0 && pop.barCandidates > 0 && pop.gutterCandidates > 0 &&
        pop.tapCandidates > 0 && pop.truncCandidates > 0 && pop.rhythmRuns > 0 && pop.controlGroups > 0, pop);
}

// ------------------------------------------------------------ one plant per rule

for (const code of CHECKS.COMPONENT_CODES) {
    // CUT-BAR is asked only in a window wide enough for a bar to fall short.
    const w = code === CODES.CUT_BAR ? 2200 : 390;
    const name = `plant-${code.toLowerCase()}-${w}`;
    const r = CHECKS.analyse(load(name));
    const got = new Set(codesOf(r));
    check(`${name}: RED, ${code} fires`, got.has(code), [...got]);
    check(`${name}: and no other rule fires`, [...got].every((c) => c === code), [...got]);
    const clean = CHECKS.analyse(load(`components-clean-${w}`));
    check(`${name}: GREEN, the unplanted page reports 0 ${code}`, clean.counts.components[CHECKS.COUNT_KEY[code]] === 0);
}

// ------------------------------------------------------------ bars on the screen
const PIXELS = require(path.join(SCRIPTS, 'bar-pixels.js'));
const zlib = require('zlib');
/** A PNG of `colour(x, y)`, each row written with the next of the five filters. */
function png(width, height, channels, colour) {
    const raw = [];
    let prev = new Array(width * channels).fill(0);
    for (let y = 0; y < height; y++) {
        const row = [];
        for (let x = 0; x < width; x++) row.push(...colour(x, y).concat(channels === 4 ? [255] : []));
        const filter = y % 5;
        raw.push(filter);
        row.forEach((v, i) => {
            const a = i >= channels ? row[i - channels] : 0;
            const b = prev[i];
            const c = i >= channels ? prev[i - channels] : 0;
            const near = [a, b, c].map((n) => Math.abs(a + b - c - n));
            const paeth = near[0] <= near[1] && near[0] <= near[2] ? a : near[1] <= near[2] ? b : c;
            raw.push((v - [0, a, b, (a + b) >> 1, paeth][filter]) & 255);
        });
        prev = row;
    }
    const chunk = (type, data) => { const n = Buffer.alloc(4); n.writeUInt32BE(data.length); return Buffer.concat([n, Buffer.from(type), data, Buffer.alloc(4)]); };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(width, 0);
    head.writeUInt32BE(height, 4);
    head.set([8, channels === 4 ? 6 : 2, 0, 0, 0], 8);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.from(raw))), chunk('IEND', Buffer.alloc(0))]);
}
{
    const colour = (x, y) => [(x * 37 + y * 11) % 256, (x * y * 5) % 256, (200 + x - y * 3) & 255];
    for (const channels of [3, 4]) {
        const d = PIXELS.decodePng(png(13, 11, channels, colour));
        let wrong = 0;
        for (let y = 0; y < 11; y++) for (let x = 0; x < 13; x++) if (d.at(x, y).join() !== colour(x, y).join()) wrong++;
        check(`bar-pixels: a PNG with ${channels} channels and every row filter reads back`, d.width === 13 && d.height === 11 && wrong === 0, wrong);
    }
    let threw = null;
    try { PIXELS.decodePng(Buffer.from('png')); } catch (e) { threw = e; }
    check('bar-pixels: anything else is refused', !!threw);
}

// ------------------------------------------------------------ cut-off page bars
//
// cut-bar.html, one page bar per capture. The outcome of each is written out
// by hand, with the reason a quiet one is quiet: a page whose bar was never
// found would be quiet too.
{
    const EXPECT = {
        'cut-2200': 'sticky fires bottom border',
        'cut-footer-2200': 'footer fires background',
        'cut-inner-2200': 'header fires background+bottom border',
        'cut-shadow-2200': 'fixed fires shadow',
        'cut-1440': 'sticky fullWidth bottom border',
        'full-2200': 'sticky fullWidth bottom border',
        'full-1440': 'sticky fullWidth bottom border',
        'full-inner-2200': 'header fullWidth background',
        'bleed-2200': 'header bleeds background+bottom border',
        'card-2200': 'header card top border+bottom border',
        'floating-2200': 'fixed card bottom border',
        'column-2200': 'sticky panel background+bottom border',
        'panel-2200': 'sticky card bottom border',
        'article-2200': '',
        'same-colour-2200': '',
        // bar-shapes.html. Its colour goes on past the container, in the bar's own colour or another.
        'pseudo-translate-2200': '',
        'pseudo-other-colour-2200': 'header bleeds background',
        'child-layer-2200': 'header bleeds background | header fullWidth background',
        // What lies past its ends is not white: nobody can say, the same dark, or a dark hero under a white bar.
        'body-gradient-2200': 'sticky unseen',
        'fixed-layer-2200': '',
        'scheme-dark-2200': '',
        'over-hero-2200': 'fixed fires background',
        'body-capped-2200': 'header fires background',
        'foot-at-end-2200': 'footer fires background',
        // It belongs to a dialog, a list, a table, a form or a column of the page.
        'dialog-head-2200': 'header card background',
        'list-heading-2200': '',
        'table-head-2200': '',
        'save-bar-2200': '',
        'middle-column-2200': 'sticky column background',
        'float-head-2200': 'header card background+shadow',
        'float-foot-2200': 'footer card background',
        'title-rule-2200': 'header line bottom border',
        'sticky-rule-2200': 'sticky fires bottom border',
        'wide-wrapper-2200': 'header fires background',
        'body-margin-2200': 'header fires background',
        'side-nav-2200': 'sticky fires background',
        // Only the screen shows that the colour goes on.
        'click-through-2200': 'header bleeds background',
        'border-image-2200': 'footer bleeds background',
        'picture-layer-2200': 'sticky unseen',
        'boxed-picture-2200': 'header unseen background',
        'list-in-div-2200': 'sticky column background',
        'fixed-sides-2200': 'sticky column bottom border',
        'many-headings-2200': 'footer fires background',
    };
    const barsOf = (s) => CHECKS.pageBars(s.components.elements, CHECKS.DEFAULTS, s.viewport.clientWidth, s.viewport.clientHeight)
        .map((b) => `${b.kind} ${b.fires ? 'fires' : b.exempt} ${b.paint.join('+')}`.trim()).join(' | ');
    for (const [name, want] of Object.entries(EXPECT)) {
        const s = load('bar-' + name);
        check(`bar-${name}: ${want || 'no page bar with anything to see'}`, barsOf(s) === want, barsOf(s));
        const got = codesOf(CHECKS.analyse(s));
        check(`bar-${name}: the page reports ${/ fires /.test(want) ? 'CUT-BAR once' : 'nothing'}`, got.join() === (/ fires /.test(want) ? CODES.CUT_BAR : ''), got);
    }
    const marked = CHECKS.analyse(load('bar-marked-2200'));
    check('bar-marked: a reviewed exemption silences it and is counted', marked.findings.length === 0 && marked.counts.components.exempt.markedOk === 1, marked.counts.components.exempt);
    const f = CHECKS.analyse(load('bar-cut-2200')).findings[0];
    check('bar-cut: the finding says how far the page goes on past each end', f && f.detail.leftGapPx === 380 && f.detail.rightGapPx === 380 && /cut off at 1440px/.test(f.note), f);

    // The two that find no bar hold one: an article's own header, and a bar
    // whose colour at 92% computes to oklab() and looks like the page.
    const art = load('bar-article-2200').components.elements.filter((e) => e.tag === 'header');
    check('bar-article: its header is there, bordered and 1440px wide', art.length === 1 && art[0].bw[2] === 1 && art[0].box.w === 1440, art.length);
    const same = load('bar-same-colour-2200');
    const hdr = same.components.elements.find((e) => e.tag === 'header');
    check('bar-same-colour: the browser computed oklab() and the harvest resolved it', /^oklab/.test(hdr.bgc) && hdr.vis.bg.join() === '8,8,10,0.92' && hdr.vis.behind.join() === '8,8,10', hdr.vis);
    hdr.vis.ends.out = [[60, 60, 60], [60, 60, 60]];
    check('bar-same-colour: over a lighter page the same bar fires', barsOf(same) === 'sticky fires background', barsOf(same));

    // One fact changed at a time on a real capture, one per part of the rule.
    const edited = (name, edit) => {
        const s = load('bar-' + name);
        const els = s.components.elements;
        edit(els.find((e) => e.tag === 'header'), els, (tag) => els.find((e) => e.tag === tag));
        return barsOf(s);
    };
    const wordsAbove = (h, els) => Object.assign(JSON.parse(JSON.stringify(h)), { i: els.length, tag: 'p', role: null, pos: 'static', txt: 'Words', vis: null, bw: [0, 0, 0, 0], box: { l: 400, r: 600, t: -20, b: 0, w: 200, h: 20 } });
    const EDITS = [
        ['round corners make it a card', 'cut-2200', (h) => { h.br = [12, 12, 12, 12]; }, 'sticky card bottom border'],
        ['side borders make it a card', 'cut-2200', (h) => { h.bw = [0, 1, 1, 1]; }, 'sticky card bottom border'],
        ['a spread shadow that reaches the edges carries it', 'cut-2200', (h) => { h.ring = 400; }, 'sticky bleeds bottom border'],
        ['role=banner on a plain div is a page bar', 'cut-2200', (h) => { h.tag = 'div'; h.pos = 'static'; h.role = 'banner'; h.vis.bg = [60, 60, 60, 1]; }, 'banner fires background+bottom border'],
        ['a dialog is a page of its own, wherever it is mounted', 'cut-2200', (h, els, by) => { h.pos = 'static'; by('dialog').p = els.length; els.push(Object.assign({}, h, { i: els.length, p: null, tag: 'main' })); }, 'header line bottom border'],
        ['a sticky table head is not a page bar', 'cut-2200', (h) => { h.tag = 'thead'; }, ''],
        ['a bar narrower than 900px is a column heading', 'cut-2200', (h) => { h.box.l = 660; h.box.r = 1540; h.box.w = 880; }, ''],
        ['a tall sticky box is not a bar', 'cut-2200', (h) => { h.box.h = 400; h.box.b = 400; }, ''],
        ['a background picture is paint', 'cut-2200', (h) => { h.img = true; h.bw = [0, 0, 0, 0]; }, 'sticky fires background image'],
        ['inside a wrapper narrower than the window', 'cut-2200', (h, els, by) => { const d = by('dialog').box; d.l = 100; d.r = 2100; }, 'sticky fires bottom border'],
        ['a wrapper with side borders between it and the page', 'cut-2200', (h, els) => { els[h.p].bw = [0, 1, 0, 1]; }, 'sticky panel bottom border'],
        ['a wrapper with a shadow between it and the page', 'cut-2200', (h, els) => { els[h.p].vis.shadow = [0, 0, 0, 0.5]; }, 'sticky panel bottom border'],
        // Each limit, one step on both sides of it. 5% of 2200 is 110.
        ['the page goes on 109px: a gutter', 'cut-2200', (h) => { h.box.l = 109; h.box.r = 2091; h.box.w = 1982; }, 'sticky fullWidth bottom border'],
        ['the page goes on 111px', 'cut-2200', (h) => { h.box.l = 111; h.box.r = 2089; h.box.w = 1978; }, 'sticky fires bottom border'],
        ['it reaches one side of the window', 'cut-2200', (h) => { h.box.l = 0; h.box.w = h.box.r; }, 'sticky fullWidth bottom border'],
        ['900px is wide enough', 'cut-2200', (h) => { h.box.l = 650; h.box.r = 1550; h.box.w = 900; }, 'sticky fires bottom border'],
        ['200px is still a bar', 'cut-2200', (h) => { h.box.h = 200; h.box.b = 200; }, 'sticky fires bottom border'],
        ['201px is not', 'cut-2200', (h) => { h.box.h = 201; h.box.b = 201; }, ''],
        ['corners of 4px are square', 'cut-2200', (h) => { h.br = [4, 4, 4, 4]; }, 'sticky fires bottom border'],
        ['corners of 5px are not', 'cut-2200', (h) => { h.br = [0, 0, 5, 5]; }, 'sticky card bottom border'],
        ['8 steps of colour are seen', 'same-colour-2200', (h) => { h.vis.bg = [16, 8, 10, 1]; }, 'sticky fires background'],
        ['7 are not', 'same-colour-2200', (h) => { h.vis.bg = [15, 8, 10, 1]; }, ''],
        ['its colour goes on at the right', 'same-colour-2200', (h) => { h.vis.ends.out[0] = [60, 60, 60]; }, ''],
        ['a picture past one end', 'cut-2200', (h) => { h.vis.ends.out[1] = null; }, 'sticky unseen'],
        ['a bar that something covered', 'cut-2200', (h) => { h.vis.ends = null; }, 'sticky unseen bottom border'],
        ['the same edge goes on below at both ends', 'cut-2200', (h) => { h.vis.ends.below.c = [[0, 0, 0], [30, 30, 30], [30, 30, 30], [0, 0, 0]]; }, 'sticky panel bottom border'],
        ['and below at one end only', 'cut-2200', (h) => { h.vis.ends.below.c = [[0, 0, 0], [30, 30, 30], [30, 30, 30], [30, 30, 30]]; }, 'sticky fires bottom border'],
        ['a sticky bar at the foot of the window is read from above', 'cut-2200', (h) => { const e = h.vis.ends; e.low = true; e.above = { c: [[0, 0, 0], [30, 30, 30], [30, 30, 30], [0, 0, 0]], gap: false }; }, 'sticky panel bottom border'],
        ['a gap above a bar at the top: it floats', 'cut-2200', (h) => { h.vis.ends.above = { c: [null, null, null, null], gap: true }; }, 'sticky card bottom border'],
        ['the screen shows no change across its right end', 'cut-2200', (h) => { h.vis.px.box[1] = 7; }, 'sticky bleeds bottom border'],
        ['the screen shows a change of 8', 'cut-2200', (h) => { h.vis.px.box = [8, 8]; }, 'sticky fires bottom border'],
        ['it could not be looked at on the screen', 'cut-2200', (h) => { h.vis.px = null; }, 'sticky unseen bottom border'],
        ['a capture from before the screen was read', 'cut-2200', (h) => { delete h.vis.px; }, 'sticky fires bottom border'],
        ['a picture past the bar at one end, and no edge there at the other', 'cut-2200', (h) => { h.vis.ends.below.c = [null, [8, 8, 10], [8, 8, 10], [8, 8, 10]]; }, 'sticky fires bottom border'],
        ['a picture past the bar on both sides of each end', 'cut-2200', (h) => { h.vis.ends.below.c = [null, null, null, null]; }, 'sticky fires bottom border'],
        ['a shadow shows just outside the bar, not in its own rows', 'cut-shadow-2200', (h, els) => { els.find((e) => e.pos === 'fixed').vis.px = { box: [0, 0], near: [20, 20] }; }, 'fixed fires shadow'],
        ['words above a sticky bar in its column make it a heading', 'cut-2200', (h, els) => { els.push(wordsAbove(h, els)); }, 'sticky column bottom border'],
        ['words above a fixed bar do not', 'cut-2200', (h, els) => { h.pos = 'fixed'; els.push(wordsAbove(h, els)); }, 'fixed fires bottom border'],
        ['a tall footer is still a band across the page', 'cut-footer-2200', (h, els, by) => { const b = by('footer').box; b.t = b.b - 600; b.h = 600; }, 'footer fires background'],
        ['a heading row of a table built from roles', 'cut-2200', (h) => { h.role = 'row'; }, ''],
        ['a sticky box inside a table built from roles', 'cut-2200', (h, els) => { els[h.p].role = 'table'; }, ''],
        ['a gap above a footer is only the space before it', 'cut-footer-2200', (h, els, by) => { by('footer').vis.ends.above.gap = true; }, 'footer fires background'],
        ['a sticky bar inside main belongs to main', 'cut-2200', (h, els, by) => { by('dialog').tag = 'main'; }, ''],
        ['the row is most of the sticky box around it', 'cut-inner-2200', (h, els) => { const row = els.find((e) => e.p === h.i && e.vis); h.box.h = row.box.h / 0.9; h.vis.bg = [0, 0, 0, 0]; }, 'header fires background+bottom border'],
        ['the row is one of several in its header', 'cut-inner-2200', (h, els) => { const row = els.find((e) => e.p === h.i && e.vis); h.box.h = row.box.h / 0.89; }, ''],
        ['a capped line inside a painted bar that goes on is a detail', 'cut-inner-2200', (h, els) => {
            h.tag = 'div';
            h.vis.bg = [60, 60, 60, 1];
            els.find((e) => e.p === h.i).pos = 'sticky';
        }, 'sticky panel background+bottom border'],
    ];
    for (const [what, name, edit, want] of EDITS) check(`CUT-BAR: ${what}`, edited(name, edit) === want, edited(name, edit));

    // Too narrow a window to ask in: null, never 0.
    check('CUT-BAR at 390 is n/a, not 0', CHECKS.analyse(load('components-clean-390')).counts.components.cutBar === null);
    check('CUT-BAR at 1280 is asked', CHECKS.analyse(load('components-clean-1280')).counts.components.cutBar === 0);
    // A capture from before the rule has no colours in it: nobody asked, so null again.
    const old = load('bar-cut-2200');
    for (const e of old.components.elements) delete e.vis;
    check('CUT-BAR on a capture without colours is n/a, not 0', CHECKS.analyse(old).counts.components.cutBar === null);

    // Two scorecards, one from before the rule or from a width where one run moved no slider.
    const card = (rules, more) => ({ routes: [{ route: '/', state: 'signed-out', widths: { 2200: Object.assign({ status: 'MEASURED', rules, menuPanels: 1 }, more) } }] });
    const asked = { barsAsked: true, slid: true, opened: true };
    const first = SWEEP.compareScorecards(card({ RHYTHM: 1 }), card({ 'CUT-BAR': 2 }, asked));
    check('compare: a baseline from before CUT-BAR is not a regression, and is named unmeasured', first.verdict === 'COUNTS' && first.unmeasured.some((u) => / CUT-BAR$/.test(u.key)), first);
    const next = SWEEP.compareScorecards(card({ RHYTHM: 1 }, asked), card({ 'CUT-BAR': 2 }, asked));
    check('compare: a new cut bar is a regression once the baseline asked', next.verdict !== 'COUNTS', next.verdict);
    for (const code of ['SLIDER-DRIFT', 'OVERLAY-UNREACHABLE']) {
        const still = SWEEP.compareScorecards(card({ [code]: 2 }), card({}, { barsAsked: true, slid: code !== 'SLIDER-DRIFT', opened: code === 'SLIDER-DRIFT' }));
        check(`compare: ${code} that this run did not measure is not a fix`, still.verdict !== 'COUNTS' && still.unmeasured.some((u) => u.key.endsWith(code)), still);
        const gone = SWEEP.compareScorecards(card({ [code]: 2 }), card({}, asked));
        check(`compare: ${code} that this run measured as gone is a fix`, gone.verdict === 'COUNTS', gone);
    }
    const legs = (status) => SWEEP.scoreOf({ status: 'MEASURED', findings: [], counts: { sliders: { status }, overlays: { status } } });
    check('score: a slider or menu leg that failed did not run', legs('MEASURED').slid && legs('MEASURED').opened && !legs('UNMEASURED').slid && !legs('UNMEASURED').opened, [legs('MEASURED'), legs('UNMEASURED')]);
    const slides = SWEEP.compareScorecards(card({ RHYTHM: 1 }, { barsAsked: true, slid: false, opened: false }), card({ 'SLIDER-DRIFT': 1 }, asked));
    check('compare: a slider fault in the first run that moved the sliders is not a regression', slides.verdict === 'COUNTS' && slides.unmeasured.some((u) => u.key.endsWith('SLIDER-DRIFT')), slides);
    const lost = SWEEP.compareScorecards(card({ 'CUT-BAR': 1 }, asked), card({}, { ...asked, barsUnseen: 1 }));
    check('compare: a cut bar that can no longer be judged is not a fix', lost.verdict !== 'COUNTS' && lost.unmeasured.some((u) => u.key.endsWith('CUT-BAR')), lost);
    const report = (n) => SWEEP.printReport({ meta: { widths: [2200] }, captures: [{ route: '/', state: 'signed-out', width: 2200, result: { status: 'MEASURED', findings: [], counts: { components: { exempt: { barUnseen: n } } } } }] });
    check('report: bars that were not judged are said out loud', /^2 page bar\(s\) NOT JUDGED by CUT-BAR/m.test(report(2)) && !/NOT JUDGED by CUT-BAR/.test(report(0)), report(2));
    const score = SWEEP.scoreOf ? SWEEP.scoreOf(CHECKS.analyse(load('bar-cut-2200'))) : null;
    check('the scorecard says that page bars were asked for at 2200 and not at 390', score && score.barsAsked === true && SWEEP.scoreOf(CHECKS.analyse(load('components-clean-390'))).barsAsked === false, score);
    check('the sweep looks at a window of at least 2200px by default', SWEEP.parseViewports().some((v) => v.width >= 2200), SWEEP.parseViewports().map((v) => v.key));
}

// ------------------------------------------------------------ measured false positives
//
// false-positives.html holds three classes a real admin sweep reported falsely
// (2026-10-10), each beside a true positive of the same rule. Graded through
// the gate CLI, the way a sweep consumes it. On the probe and checks before
// this fix the same page reported FP1 twice, FP2 once and FP3 once.
{
    const FP = path.join(SNAPS, 'false-positives-390.json');
    const run = spawnSync(process.execPath, [GATE, '--json', FP], { encoding: 'utf8' });
    let page = null;
    try { page = JSON.parse(run.stdout).pages[0].results[0]; } catch { /* asserted below */ }
    check('false-positives: the gate CLI measured the page', run.status === 0 && page && page.status === 'MEASURED', run.stderr || run.stdout.slice(0, 300));
    const fs_ = page ? page.findings : [];
    const at = (code, id) => fs_.filter((f) => f.code === code && f.sel.includes('#' + id));
    // The exact set: true positives fire, nothing else does.
    check('false-positives: exactly CLIPPED-TEXT, TEXT-OCCLUDED and ROW-HEIGHT, each on its true positive',
        fs_.length > 0 && fs_.every((f) =>
            (f.code === CODES.CLIPPED_TEXT && f.sel.includes('#tp1')) ||
            (f.code === CODES.TEXT_OCCLUDED && f.sel.includes('#tp2')) ||
            (f.code === CODES.ROW_HEIGHT && f.sel.includes('#tp3'))),
        fs_.map((f) => `${f.code} ${f.sel}`));
    check('TP1: a visible paragraph cut off by a clipping panel is CLIPPED-TEXT', at(CODES.CLIPPED_TEXT, 'tp1').length === 1);
    check('FP1: text in a closed <details> is not CLIPPED-TEXT', at(CODES.CLIPPED_TEXT, 'fp1').length === 0);
    check('TP2: text under an opaque overlay that is not pinned is TEXT-OCCLUDED', at(CODES.TEXT_OCCLUDED, 'tp2').length >= 1);
    check('FP2: a form under a sticky bottom action bar at scroll 0 is not TEXT-OCCLUDED', at(CODES.TEXT_OCCLUDED, 'fp2').length === 0);
    check('OK2: data-unslop-ok="TEXT-OCCLUDED" exempts the same overlay', at(CODES.TEXT_OCCLUDED, 'ok2').length === 0);
    check('TP3: a 32px and a 44px button in one row are ROW-HEIGHT', at(CODES.ROW_HEIGHT, 'tp3').length === 1);
    check('FP3: a 22px status chip beside a 44px button is not ROW-*', fs_.filter((f) => /^ROW-/.test(f.code) && f.sel.includes('#fp3')).length === 0);

    // Each negative reached the code it denies: the probe recorded the fact
    // and the exemption fired, rather than the case never being sampled.
    const snap = JSON.parse(fs.readFileSync(FP, 'utf8'));
    const r = CHECKS.analyse(snap);
    const fp1 = snap.text.filter((t) => /#fp1 > details > p/.test(t.sel));
    check('FP1 reached the check: the probe sampled the details body and called it unrendered',
        fp1.length >= 2 && fp1.every((t) => t.unrendered === 'details-closed'), fp1.map((t) => [t.sel, t.unrendered]));
    const summary = snap.text.find((t) => /#fp1 > details > summary/.test(t.sel));
    check('and the summary of that closed details is rendered', summary && summary.unrendered === null, summary);
    check('FP1 counted as notRendered', r.counts.exempt.notRendered >= 2, r.counts.exempt);
    const fp2 = snap.text.filter((t) => /#fp2/.test(t.sel) && t.scrollY === 0 &&
        t.samples.some((s) => s.selfHit && s.occluder && s.occluder.pinnedBy === 'sticky'));
    check('FP2 reached the check: form text at scroll 0 has the sticky bar above it, with its box',
        fp2.length >= 1 && fp2.every((t) => t.samples.every((s) => !s.occluder || !s.occluder.pinnedBy || s.occluder.pinnedBox)), fp2.length);
    check('FP2 counted as bottomBar', r.counts.exempt.bottomBar >= 1, r.counts.exempt);
    check('OK2 counted as markedOk', r.counts.exempt.markedOk >= 1, r.counts.exempt);
    check('FP3 reached the check: the chip was in a row line and left out as not interactive',
        r.counts.components.exempt.notInteractive >= 1 && r.componentPopulation.rowLines >= 2, r.counts.components.exempt);

    // The bottom-bar exemption is bounded: a bar over a quarter of the
    // viewport, or on a page that cannot scroll, is still a defect.
    const tall = CHECKS.analyse(snap, { bottomBarMaxFraction: 0.05 });
    check('FP2 bound: a bar taller than bottomBarMaxFraction is reported again',
        tall.findings.some((f) => f.code === CODES.TEXT_OCCLUDED && f.sel.includes('#fp2')), codesOf(tall));
    const still = JSON.parse(JSON.stringify(snap));
    still.viewport.scrollHeight = still.viewport.clientHeight;
    check('FP2 bound: on a page that does not scroll the bar is reported again',
        CHECKS.analyse(still).findings.some((f) => f.code === CODES.TEXT_OCCLUDED && f.sel.includes('#fp2')));
}

// ------------------------------------------------------------ ragged groups
//
// ragged-group.html: the action row that shipped on 2026-12-16 (#tp-today),
// one positive per trigger with the other three held equal, and six shapes
// that must not fire. The expected outcome per group is written out here by
// hand, so it cannot shrink with the check it grades.
{
    const RG = path.join(SNAPS, 'ragged-group-390.json');
    const snap = JSON.parse(fs.readFileSync(RG, 'utf8'));
    const r = CHECKS.analyse(snap);
    const groups = CHECKS.controlGroups(snap.components.elements, Object.assign({}, CHECKS.DEFAULTS), snap.viewport.clientWidth);
    const idOf = (g) => (/#([\w-]+)/.exec(g.root.sel) || [null, g.root.sel])[1];
    const outcome = Object.fromEntries(groups.map((g) => [idOf(g), g.exempt ? 'exempt:' + g.exempt : 'fires:' + g.reasons.join(',')]));
    const EXPECTED = {
        'tp-today': 'fires:columns,treatment,height',
        'tp-counts': 'fires:counts',
        'tp-columns': 'fires:columns',
        'tp-treatment': 'fires:treatment',
        'tp-height': 'fires:height',
        'neg-oneline': 'exempt:singleLine',
        'neg-grid': 'exempt:aligned',
        'neg-stack': 'exempt:stack',
        'neg-nav': 'exempt:nav',
        'neg-prose-row': 'exempt:inline',
        'neg-links': 'exempt:noBoxed',
    };
    check('ragged-group: the population is the eleven groups on the page, each with its expected outcome',
        JSON.stringify(outcome) === JSON.stringify(EXPECTED), outcome);
    check('ragged-group: ten of the eleven wrap, and the analyser counted the same population',
        r.componentPopulation.controlGroups === 11 && r.componentPopulation.wrappedGroups === 10, r.componentPopulation);
    check('ragged-group: a paragraph is not a flex or grid container, so its links form no group',
        !groups.some((g) => /#neg-prose\b(?!-)/.test(g.root.sel)) && snap.components.elements.filter((e) => /#neg-prose > a$/.test(e.sel)).length === 3);

    // The exact finding set, read through the gate CLI the way a sweep reads it.
    const run = spawnSync(process.execPath, [GATE, '--json', RG], { encoding: 'utf8' });
    let page = null;
    try { page = JSON.parse(run.stdout).pages[0].results[0]; } catch { /* asserted below */ }
    const got = page ? page.findings : [];
    check('ragged-group: the gate CLI measured the page', run.status === 0 && page && page.status === 'MEASURED', run.stderr || String(run.stdout).slice(0, 300));
    check('ragged-group: exactly five findings, all RAGGED-GROUP, one on each true positive',
        got.length === 5 && got.every((f) => f.code === CODES.RAGGED_GROUP) &&
        ['tp-today', 'tp-counts', 'tp-columns', 'tp-treatment', 'tp-height'].every((id) => got.filter((f) => f.sel.endsWith('#' + id)).length === 1),
        got.map((f) => `${f.code} ${f.sel}`));
    const strict = spawnSync(process.execPath, [GATE, '--strict', RG], { encoding: 'utf8' });
    check('ragged-group: --strict exits 1 on it', strict.status === 1, strict.status);

    // The shipped row, measured: 2 + 2, Share starts off Spotify's x, a 66px
    // filled pill beside unframed links.
    const today = r.findings.find((f) => f.sel.endsWith('#tp-today'));
    const d = today ? today.detail : null;
    check('TP today: 2 + 2, the second column starts at two x positions more than groupAlignTolPx apart',
        d && d.perLine.join('+') === '2+2' && d.columns[1].leftSpreadPx > CHECKS.DEFAULTS.groupAlignTolPx, d && d.columns);
    check('TP today: the members read filled, unframed, unframed, unframed, in line order',
        d && d.items.flat().map((i) => i.treatment).join(',') === 'filled,unframed,unframed,unframed' && d.items[0][0].h === 66, d && d.items);

    // Why nothing caught it before: the row is not a ROW-* row and its
    // members are not controls. Loosening those two size knobs instead of
    // adding a rule still reports nothing, because three members are unboxed.
    const ROWISH = [CODES.ROW_HEIGHT, CODES.ROW_CENTER, CODES.ROW_BORDER, CODES.ROW_RADIUS, CODES.ROW_PADDING, CODES.GLUED_CONTROLS, CODES.TAP_TARGET];
    const root = snap.components.elements.find((e) => /#tp-today$/.test(e.sel));
    check('TP today: the row is taller than rowMaxHeightPx and Play is taller than controlMaxHeightPx',
        root.box.h > CHECKS.DEFAULTS.rowMaxHeightPx && d && d.items[0][0].h > CHECKS.DEFAULTS.controlMaxHeightPx, root.box);
    for (const opts of [{}, { rowMaxHeightPx: 200, controlMaxHeightPx: 80 }]) {
        const loose = CHECKS.analyse(snap, Object.assign({}, opts, { groupAlignTolPx: 1e9, rowHeightTolPx: 1e9 }));
        check(`TP today: no older rule fires on it with ${JSON.stringify(opts)}`,
            !loose.findings.some((f) => ROWISH.includes(f.code) && /#tp-today/.test(f.sel)), loose.findings.map((f) => `${f.code} ${f.sel}`));
    }

    // Every negative reached the branch that excuses it, counted.
    const ex = r.counts.components.exempt;
    for (const k of ['groupNav', 'groupInline', 'groupSingleLine', 'groupNoBoxed', 'groupStack', 'groupAligned']) {
        check(`ragged-group: the ${k} exemption fired exactly once`, ex[k] === 1, ex);
    }
    // The stack mixes a filled primary with outlined secondaries: the stack
    // exemption must run before the treatment trigger, and filled beside
    // outlined alone is not a treatment mix.
    const stack = groups.find((g) => idOf(g) === 'neg-stack');
    check('N3 stack: one per line, one width, filled over outlined, and exempt as a stack',
        stack && stack.lines.every((ln) => ln.length === 1) && stack.items.some((e) => e.bg >= 0.1 && e.bgc !== e.behind) &&
        stack.items.some((e) => !(e.bg >= 0.1 && e.bgc !== e.behind)) && stack.exempt === 'stack', stack && stack.items.map((e) => e.sel));
    // The shape each exemption stands between: what the group would be
    // without it. The mutations below take away the one fact the exemption
    // reads and expect the group to fire.
    const nav = groups.find((g) => idOf(g) === 'neg-nav');
    check('N4 nav: the list wraps unevenly with boxed links, so only the nav exemption keeps it quiet',
        nav && nav.lines.length >= 2 && new Set(nav.lines.map((ln) => ln.length)).size > 1 && nav.items.every((e) => e.bg >= 0.1), nav && nav.lines.map((ln) => ln.length));
    const links = groups.find((g) => idOf(g) === 'neg-links');
    check('N6 links: plain text links wrapping unevenly, none boxed',
        links && new Set(links.lines.map((ln) => ln.length)).size > 1 && links.items.every((e) => !(e.bg >= 0.1) && Math.max(...e.bw) === 0), links && links.lines.map((ln) => ln.length));
    const prose = groups.find((g) => idOf(g) === 'neg-prose-row');
    check('N5 prose row: each member is an inline link in a sentence, and one is highlighted',
        prose && prose.items.every((e) => e.inl) && prose.items.some((e) => e.bg >= 0.1), prose && prose.items.map((e) => [e.sel, e.inl, e.bg]));

    const outcomeAfter = (mutate, id) => {
        const m = JSON.parse(JSON.stringify(snap));
        mutate(m.components.elements);
        const g = CHECKS.controlGroups(m.components.elements, Object.assign({}, CHECKS.DEFAULTS), m.viewport.clientWidth)
            .find((x) => idOf(x) === id);
        return g ? (g.exempt ? 'exempt:' + g.exempt : 'fires:' + g.reasons.join(',')) : 'no group';
    };
    const unNav = outcomeAfter((els) => { for (const e of els) { if (e.tag === 'nav') e.tag = 'div'; if (/^nav/.test(e.lm || '')) e.lm = 'main'; } }, 'neg-nav');
    check('N4 mutated: the same list outside a nav fires on its counts', unNav === 'fires:counts,columns', unNav);
    const boxedLink = outcomeAfter((els) => { const a = els.find((e) => /#neg-links > a$/.test(e.sel)); a.bg = 1; a.bgc = 'rgb(17,17,17)'; }, 'neg-links');
    check('N6 mutated: one link filled makes the list a group that fires', /^fires:counts/.test(boxedLink) && /treatment/.test(boxedLink), boxedLink);
    const notInline = outcomeAfter((els) => { for (const e of els) if (/#neg-prose-row > p > a(\.|$)/.test(e.sel)) e.inl = false; }, 'neg-prose-row');
    check('N5 mutated: the same links outside a sentence fire', /^fires:/.test(notInline), notInline);
    const widerStack = outcomeAfter((els) => { const b = els.find((e) => /#neg-stack > button\.sbtn$/.test(e.sel)); b.box = Object.assign({}, b.box, { r: b.box.r - 40, w: b.box.w - 40 }); }, 'neg-stack');
    check('N3 mutated: a stack whose widths differ fires on its column', /^fires:.*columns/.test(widerStack), widerStack);
    // A decision the owner can reverse: filled beside outlined is hierarchy
    // (as ROW-BORDER says), while boxed beside unframed is the defect.
    const filledInGrid = outcomeAfter((els) => { const b = els.find((e) => /#neg-grid > button/.test(e.sel)); b.bg = 1; b.bgc = 'rgb(17,17,17)'; }, 'neg-grid');
    check('N2 mutated: one FILLED button in the aligned grid is still exempt:aligned', filledInGrid === 'exempt:aligned', filledInGrid);
    const unframedInGrid = outcomeAfter((els) => { const b = els.find((e) => /#neg-grid > button/.test(e.sel)); b.bw = [0, 0, 0, 0]; }, 'neg-grid');
    check('N2 mutated: one UNFRAMED button in the aligned grid fires on treatment', unframedInGrid === 'fires:treatment', unframedInGrid);
    check('control: the mutation helper with no mutation returns the unmutated outcome', outcomeAfter(() => {}, 'neg-grid') === 'exempt:aligned');

    // A data-unslop-ok on the root silences it, counted.
    const marked = JSON.parse(JSON.stringify(snap));
    marked.components.elements.find((e) => /#tp-today$/.test(e.sel)).ok = ['RAGGED-GROUP'];
    const mr = CHECKS.analyse(marked);
    check('data-unslop-ok="RAGGED-GROUP" on the row exempts only that row, counted',
        mr.findings.filter((f) => f.code === CODES.RAGGED_GROUP).length === 4 && mr.counts.components.exempt.markedOk === 1, mr.counts.components.exempt);
    check('groupAlignTolPx travels: 100 silences the columns-only positive, whose edges sit 60px apart',
        !CHECKS.analyse(snap, { groupAlignTolPx: 100 }).findings.some((f) => f.sel.endsWith('#tp-columns')));
}

// ------------------------------------------------------------ knobs and exemptions

{
    const s = load('header-mess-390');
    const loose = CHECKS.analyse(s, { rowHeightTolPx: 20 });
    check('a threshold override travels: rowHeightTolPx 20 silences ROW-HEIGHT', !codesOf(loose).includes(CODES.ROW_HEIGHT) && codesOf(loose).includes(CODES.ROW_CENTER));
    check('and the threshold is echoed in the result', loose.thresholds.rowHeightTolPx === 20);
    const t = CHECKS.analyse(s, { tapMinPx: 30 });
    check('tapMinPx 30 passes the 36px menu button and the 40px upgrade link', !codesOf(t).includes(CODES.TAP_TARGET), codesOf(t));
    const g = CHECKS.analyse(s, { gutterMinPx: 4 });
    check('gutterMinPx 4 passes controls sitting exactly 4px from the edge', !codesOf(g).includes(CODES.NO_GUTTER), codesOf(g));

    // data-unslop-ok on the element is the one exemption, and it is counted.
    const marked = JSON.parse(JSON.stringify(s));
    const counter = marked.components.elements.find((e) => /a\.counter$/.test(e.sel));
    counter.ok = ['GLUED-CONTROLS'];
    const m = CHECKS.analyse(marked);
    check('data-unslop-ok="GLUED-CONTROLS" on the counter suppresses that finding', !codesOf(m).includes(CODES.GLUED_CONTROLS), codesOf(m));
    check('and is counted as markedOk, never silent', m.counts.components.exempt.markedOk === 1, m.counts.components.exempt);
    check('and suppresses nothing else', codesOf(m).includes(CODES.ROW_HEIGHT) && codesOf(m).includes(CODES.DOUBLE_BORDER));

    // A self double border: border and outer ring on one element.
    const self = JSON.parse(JSON.stringify(load('components-clean-390')));
    const search = self.components.elements.find((e) => /form\.search$/.test(e.sel));
    search.ring = 2; search.ringInset = false;
    const sr = CHECKS.analyse(self);
    const sd = sr.findings.find((f) => f.code === CODES.DOUBLE_BORDER);
    check('a border plus an outer ring on one element is a self double border', sd && sd.detail.kind === 'self', codesOf(sr));
    search.ringInset = true;
    check('an INSET ring inside a border is not', !codesOf(CHECKS.analyse(self)).includes(CODES.DOUBLE_BORDER));
}

// ------------------------------------------------------------ refusing to guess

{
    const old = JSON.parse(fs.readFileSync(path.join(OLD_SNAPS, 'clean-390.json'), 'utf8'));
    const r = CHECKS.analyse(old);
    check('a snapshot with no component harvest reports components as null (n/a), not zero', r.status === 'MEASURED' && r.counts.components === null);
    const broken = load('header-mess-390');
    broken.components = { schema: 'autodev.components/1', error: 'boom' };
    check('a component harvest that threw is null too, and the overflow half still measures',
        CHECKS.analyse(broken).counts.components === null && CHECKS.analyse(broken).status === 'MEASURED');
    check('analyseComponents alone returns null on no input', CHECKS.analyseComponents({ viewport: { clientWidth: 390 } }, CHECKS.DEFAULTS) === null);
}

// ------------------------------------------------------------ before / after

const card = (entries) => SWEEP.scorecardOf(entries.map(([route, name, w, extra]) => Object.assign({
    route, state: 'signed-out', width: w, result: CHECKS.analyse(load(name)), shot: `shots/${route}-${w}.png`,
}, extra || {})), { sweepId: 't' });

{
    const mess = card(WIDTHS.map((w) => ['/', `header-mess-${w}`, w]));
    const fixed = card(WIDTHS.map((w) => ['/', `header-fixed-${w}`, w]));
    const fwd = SWEEP.compareScorecards(mess, fixed);
    check('scorecard: the mess scores worse than the fix', fwd.targetBefore > fwd.targetAfter && fwd.targetAfter === 0, fwd);
    check('compare mess -> fixed: the fix COUNTS', fwd.verdict === 'COUNTS' && fwd.counts === true, fwd.verdict);
    const back = SWEEP.compareScorecards(fixed, mess);
    check('planting the mess back flips it: NO-DROP, and every rule that rose is named', back.verdict === 'NO-DROP' && back.rises.length === WIDTHS.length, back);
    check('the rises name the header rules', back.rises.every((x) => /GLUED-CONTROLS \+1/.test(x)), back.rises);

    // A fix that improves its route while another route gets worse does not count.
    const before = card([['/', 'header-mess-390', 390], ['/other', 'components-clean-390', 390]]);
    const after = card([['/', 'header-fixed-390', 390], ['/other', 'plant-rhythm-390', 390]]);
    const cross = SWEEP.compareScorecards(before, after, { routes: ['/'] });
    check('a fix whose target dropped while another route rose is REGRESSED-ELSEWHERE', cross.verdict === 'REGRESSED-ELSEWHERE' && !cross.counts, cross.verdict);
    check('and the rise is named on the other route', cross.rises.length === 1 && /\/other .*RHYTHM \+1/.test(cross.rises[0]), cross.rises);
    const codesOnly = SWEEP.compareScorecards(before, card([['/', 'plant-glued-controls-390', 390], ['/other', 'components-clean-390', 390]]), { codes: ['GLUED-CONTROLS'] });
    check('a target narrowed to one rule counts only that rule', codesOnly.targetBefore === 1 && codesOnly.targetAfter === 1 && codesOnly.verdict === 'NO-DROP', codesOnly);
    const ax = SWEEP.compareScorecards(
        card([['/', 'header-mess-390', 390, { axe: 2 }]]),
        card([['/', 'header-fixed-390', 390, { axe: 5 }]]));
    check('an axe count that rose stops a fix counting', ax.verdict === 'REGRESSED-ELSEWHERE' && /axe \+3/.test(ax.rises[0]), ax);
    const un = SWEEP.compareScorecards(mess, { routes: [] });
    check('a capture missing on one side is listed as unmeasured, not compared', un.unmeasured.length === WIDTHS.length && un.rows.length === 0, un.unmeasured);
    const sc = SWEEP.scoreOf(CHECKS.analyse(load('header-mess-390')), { axe: 4, pixelDiffPct: 1.5 });
    check('a score row carries rule hits by id, axe, the overflow family and the pixel diff',
        sc.rules['GLUED-CONTROLS'] === 1 && sc.axe === 4 && sc.ooc === 0 && sc.pixelDiffPct === 1.5 && sc.ruleHits === 14, sc);
    check('an unmeasured capture scores null hits, never 0', SWEEP.scoreOf({ status: 'UNMEASURED', reason: 'x', findings: [] }).ruleHits === null);
    check('the compare table prints the verdict', /verdict: COUNTS/.test(SWEEP.printCompare(fwd)) && /NO-DROP/.test(SWEEP.printCompare(back)));
}

// ------------------------------------------------------------ blind pairs

{
    const before = { a: 'b1.png', b: 'b2.png', c: 'b3.png', d: 'b4.png' };
    const after = { a: 'a1.png', b: 'a2.png', c: 'a3.png', d: 'a4.png' };
    const p1 = SWEEP.makePairs(before, after, 42);
    const p2 = SWEEP.makePairs(before, after, 42);
    check('pairs: the same seed gives the same order', JSON.stringify(p1) === JSON.stringify(p2));
    check('pairs: the manifest the judge reads never says which side is after', p1.manifest.every((m) => !('after' in m) && !('capture' in m)));
    const sides = new Set(Object.values(SWEEP.makePairs(Object.fromEntries([...Array(20)].map((_, i) => ['k' + i, 'b'])), Object.fromEntries([...Array(20)].map((_, i) => ['k' + i, 'a'])), 3).key).map((k) => k.after));
    check('pairs: the after image lands on both sides across a set', sides.size === 2, [...sides]);
    const perfect = Object.fromEntries(Object.entries(p1.key).map(([id, k]) => [id, k.after]));
    check('pair-score: a judge that always picks after scores 1', SWEEP.scorePairs(p1.key, perfect).winRate === 1);
    const inverted = Object.fromEntries(Object.entries(p1.key).map(([id, k]) => [id, k.after === 'a' ? 'b' : 'a']));
    check('pair-score: one that always picks before scores 0', SWEEP.scorePairs(p1.key, inverted).winRate === 0);
    check('pairs: every capture is shown twice, once with the after image on each side', p1.manifest.length === 8 && Object.keys(before).every((c) => { const s = Object.values(p1.key).filter((k) => k.capture === c).map((k) => k.after).sort().join(''); return s === 'ab'; }), p1.key);
    const byCap = (c) => Object.entries(p1.key).filter(([, k]) => k.capture === c);
    const tieA = Object.fromEntries(byCap('a').map(([id]) => [id, 'tie']));
    const halfB = { [byCap('b')[0][0]]: byCap('b')[0][1].after };
    const partial = SWEEP.scorePairs(p1.key, { ...tieA, ...halfB });
    check('pair-score: ties and unanswered captures are counted apart', partial.ties === 1 && partial.missing === 3 && partial.judged === 1 && partial.winRate === 0, partial);
    const allA = SWEEP.scorePairs(p1.key, Object.fromEntries(Object.keys(p1.key).map((id) => [id, 'a'])));
    check('pair-score: a judge that always answers "a" wins nothing and is caught as inconsistent', allA.wins === 0 && allA.losses === 0 && allA.inconsistent === 4 && allA.winRate === 0 && allA.positionBias.a === 8 && allA.positionBias.b === 0, allA);
    const swapped = SWEEP.scorePairs(p1.key, Object.fromEntries(Object.entries(p1.key).map(([id, k]) => [id, (k.capture === 'a' && k.after === 'a') ? 'b' : k.after])));
    check('pair-score: one swapped label makes that capture inconsistent, not a win', swapped.wins === 3 && swapped.inconsistent === 1 && swapped.winRate === 0.75, swapped);
}

// ------------------------------------------------------------ routes

{
    const app = path.join(tmp, 'prod', 'src', 'app');
    const mk = (rel) => { fs.mkdirSync(path.join(app, rel), { recursive: true }); fs.writeFileSync(path.join(app, rel, 'page.tsx'), 'export default 1'); };
    mk('.');
    mk('(marketing)/pricing');
    mk('(en)/blog/[category]/[slug]');
    mk('ro/(ro)/preturi');
    mk('app/codes/[id]');
    mk('docs/[[...rest]]');
    mk('[locale]/about');
    mk('@modal/login');
    mk('_components/thing');
    mk('feed/(.)photo/[id]');
    fs.mkdirSync(path.join(app, 'api', 'x'), { recursive: true });
    fs.writeFileSync(path.join(app, 'api', 'x', 'route.ts'), '');
    const routes = SWEEP.discoverAppRoutes(SWEEP.findAppDir(path.join(tmp, 'prod')), { locales: ['en', 'ro'] });
    const want = ['/', '/app/codes/[id]', '/blog/[category]/[slug]', '/docs', '/docs/[[...rest]]', '/en/about', '/pricing', '/ro/about', '/ro/preturi'];
    check('app router: groups vanish, slots, private and intercepting folders are skipped, locales expand', JSON.stringify(routes) === JSON.stringify(want), routes);
    const sm = SWEEP.parseSitemap('<urlset><url><loc>https://example.com/blog/news/hello</loc></url><url><loc>https://example.com/app/codes/7</loc></url></urlset>');
    const idx = SWEEP.parseSitemap('<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap></sitemapindex>');
    check('sitemap: a urlset gives urls and an index gives child sitemaps', sm.urls.length === 2 && idx.sitemaps.length === 1 && idx.urls.length === 0);
    const plan = SWEEP.planRoutes(routes, sm.urls.map((u) => new URL(u).pathname), { samples: 1 });
    check('plan: dynamic routes are sampled from the sitemap', plan.routes.some((r) => r.path === '/blog/news/hello') && plan.routes.some((r) => r.path === '/app/codes/7'));
    check('plan: a dynamic route with no sample is reported, not silently dropped', plan.unsampled.includes('/docs/[[...rest]]'), plan.unsampled);
    check('plan: --max-routes caps and says so', SWEEP.planRoutes(routes, [], { maxRoutes: 2 }).capped === true);
    check('route list: comments and blanks skipped, full URLs reduced to paths',
        JSON.stringify(SWEEP.readRouteList('# x\n/a\n\nhttps://example.com/b/c\n')) === JSON.stringify(['/a', '/b/c']));
    check('only local hosts', SWEEP.isLocalBase('http://localhost:3000') && SWEEP.isLocalBase('http://[::1]:3000') && SWEEP.isLocalBase('http://shop.localhost') &&
        !SWEEP.isLocalBase('https://example.com') && !SWEEP.isLocalBase('http://localhost.example.com') && !SWEEP.isLocalBase('not a url'));

    // Login sources: names only. The value must not appear anywhere in the output.
    fs.writeFileSync(path.join(tmp, 'prod', '.env.example'), 'QA_FREE_EMAIL=planted-value-one\nQA_FREE_PASSWORD=planted-value-two\nOTHER=x\n');
    fs.mkdirSync(path.join(tmp, 'prod', 'supabase'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'prod', 'supabase', 'seed.sql'), "insert into users values ('a@b.co', crypt('password', ...));");
    const ls = SWEEP.findLoginSources(path.join(tmp, 'prod'));
    check('login sources: the email/password pair is found by name', ls.pairs.length === 1 && ls.pairs[0].emailEnv === 'QA_FREE_EMAIL' && ls.pairs[0].passwordEnv === 'QA_FREE_PASSWORD', ls);
    check('login sources: the seed file is listed by path', ls.seedFiles.includes('supabase/seed.sql'), ls.seedFiles);
    check('login sources: no value is captured', !JSON.stringify(ls).includes('planted-value'));
    const cli = spawnSync(process.execPath, [SWEEP_CLI, 'routes', '--root', path.join(tmp, 'prod'), '--locales', 'en,ro'], { encoding: 'utf8' });
    check('routes CLI: lists routes and login variable names', cli.status === 0 && /\/pricing/.test(cli.stdout) && /QA_FREE_EMAIL\+QA_FREE_PASSWORD/.test(cli.stdout), cli.stdout + cli.stderr);
    check('routes CLI: never prints a value', !/planted-value/.test(cli.stdout + cli.stderr));
}

// ------------------------------------------------------------ the sweep, with a fake browser

const FAKE = path.join(tmp, 'fake-playwright.js');
fs.writeFileSync(FAKE, `
const fs = require('fs');
const snaps = ${JSON.stringify(SNAPS)};
const load = (n) => JSON.parse(fs.readFileSync(snaps + '/' + n + '.json', 'utf8'));
const log = [];
function page(ctx) {
  let url = 'about:blank';
  const p = {
    goto: async (u) => {
      const path = new URL(u).pathname;
      url = path.startsWith('/app') && !ctx.signedIn ? new URL('/login?next=' + path, u).href : u;
      log.push('goto ' + url);
      return { status: () => 200 };
    },
    waitForLoadState: async () => { throw new Error('never idle'); },
    waitForTimeout: async () => {},
    url: () => url,
    evaluate: async (fn, arg) => {
      if (typeof fn === 'function') return 1.25;
      if (fn.startsWith('(function (o)')) {
        const o = JSON.parse(fn.slice(fn.lastIndexOf(')(') + 2, -1));
        const w = o.requestedWidth;
        const path = new URL(url).pathname;
        const name = path === '/' ? 'header-mess' : path.startsWith('/login') ? 'components-clean' : 'header-fixed';
        log.push('probe ' + path + ' ' + w);
        return load(name + '-' + w);
      }
      if (fn.startsWith('axe.run')) return [{ id: 'color-contrast', n: 2 }, { id: 'label', n: 1 }];
      return undefined;
    },
    screenshot: async (o) => { log.push('shot ' + o.clip.height); fs.writeFileSync(o.path, Buffer.from('png')); return Buffer.from('png'); },
    setContent: async () => {},
    close: async () => {},
    locator: () => ({ first: () => ({ fill: async () => { log.push('fill'); }, press: async () => { ctx.signedIn = true; } }) }),
    waitForURL: async () => { if (!ctx.signedIn) throw new Error('no'); },
  };
  return p;
}
module.exports = {
  log,
  chromium: { launch: async () => ({
    newContext: async (opt) => { log.push('ctx ' + opt.viewport.width + ' ' + opt.isMobile); const ctx = { signedIn: false }; return { addInitScript: async () => { log.push('init'); }, addCookies: async (c) => { log.push('cookies ' + c.map((x) => x.name + '=' + x.value + '@' + x.url).join(';')); }, newPage: async () => page(ctx), close: async () => {} }; },
    close: async () => {},
  }) },
};
`);
const AXE = path.join(tmp, 'axe.js');
fs.writeFileSync(AXE, '/* stands in for axe-core */');
const STORAGE = path.join(tmp, 'storage.json');
fs.writeFileSync(STORAGE, JSON.stringify({ consent: 'declined' }));

async function pixelTests() {
    // A bar from 380 to 1820 at the top of the window. Its line, on row 63, ends at the left only.
    const BOX = { l: 380, t: 0, r: 1820, b: 64, w: 1440 };
    const win = { innerHeight: 844, scrollX: 0, scrollY: 0, scrollTo: ({ top }) => { win.scrollY = top; } };
    // Run what the tool sends to the page against this page.
    const inPage = (run, doc) => {
        Object.assign(global, { window: win, document: doc });
        try { return run(); } finally { delete global.window; delete global.document; }
    };
    let shots = [];
    let moves = 0;
    let scrolledBack = 0;
    let broken = false;
    const page = {
        evaluate: async (fn, arg) => { if (arg) scrolledBack++; return inPage(() => fn(arg)); },
        evaluateHandle: async (fn, arg) => {
            // Two headers on the page with the same label: another one first, then the bar.
            const at = (l) => ({ getBoundingClientRect: () => ({ left: l, top: BOX.t - win.scrollY, right: 1820, bottom: BOX.b - win.scrollY, width: 1820 - l, height: 64 }) });
            const el = inPage(() => fn(arg), { querySelectorAll: (tag) => (tag === 'header' ? [at(0), at(380)] : []) });
            return { evaluate: async (ask) => inPage(() => {
                const is = ask(el);
                if (ask.name !== 'whereIsBar' || !(moves > 0)) return is;
                moves--;
                return { ...is, t: is.t + 90, b: is.b + 90 };
            }) };
        },
        screenshot: async ({ clip }) => { if (broken) throw new Error('no picture'); shots.push(clip); return png(12, clip.height, 4, (x, y) => (clip.x < 500 && x >= 6 && y === 63 ? [60, 60, 60] : y >= 64 ? [x < 6 ? 0 : 40, 0, 0] : [0, 0, 0])); },
    };
    const look = async (tag, more) => { const e = { tag, sel: 'header.lg:px-8.md:flex', box: BOX, vis: {}, ...more }; shots = []; await PIXELS.lookAtBars(page, () => (e.vis.px === undefined ? [{ el: e }] : [])); return e.vis.px; };
    const seen = await look('header');
    check('bar-pixels: the change across each end, in the bar and just outside it', JSON.stringify(seen) === '{"box":[60,0],"near":[40,40]}', seen);
    check('bar-pixels: it looks at 12px around each end', shots.map((c) => [c.x, c.y, c.width, c.height].join()).join(' ') === '374,0,12,70 1814,0,12,70', shots);
    check('bar-pixels: a bar that is not there any more was not seen', await look('gone') === null);
    check('bar-pixels: a bar of another width was not seen', await look('header', { box: { ...BOX, w: 1300 } }) === null);
    moves = 1;
    check('bar-pixels: a bar that moved while it was looked at is looked at again', (await look('header') || {}).box && shots.length === 4, shots.length);
    moves = 9;
    check('bar-pixels: one that keeps moving was not seen', await look('header') === null && shots.length === 4, shots.length);
    moves = 0;
    broken = true;
    scrolledBack = 0;
    check('bar-pixels: the page is scrolled back after a failed picture', await look('header') === null && scrolledBack === 1, scrolledBack);
    broken = false;
    BOX.t = 2000;
    BOX.b = 2064;
    check('bar-pixels: a footer further down is brought to the middle and the page put back', (await look('header') || {}).box && shots[0].y === 384 && win.scrollY === 0, [shots[0], win.scrollY]);
    BOX.t = 0;
    BOX.b = 64;
    // The second bar is only judged once the first is known to go on. Bars past the limit count as unseen.
    const row = Array.from({ length: PIXELS.MAX_BARS + 2 }, () => ({ tag: 'header', box: BOX, vis: {} }));
    await PIXELS.lookAtBars(page, () => { const next = row.find((e) => e.vis.px === undefined); return next ? [{ el: next }] : []; });
    check('bar-pixels: what fires after a look is looked at too, up to the limit', row.filter((e) => e.vis.px).length === PIXELS.MAX_BARS && row.every((e) => e.vis.px !== undefined), row.map((e) => e.vis.px));
}

async function sweepTests() {
    const listFile = path.join(tmp, 'routes.txt');
    fs.writeFileSync(listFile, '/\n/pricing\n/app/codes\n/app/settings\n');
    const out1 = path.join(tmp, 'sweep1');
    const fake = require(FAKE);
    const r1 = await SWEEP.sweep({ base: 'http://localhost:3999', out: out1, 'routes-file': listFile, playwright: FAKE, axe: AXE, 'init-storage': STORAGE, cookies: 'consent=v1.0.0', quiet: true, widths: '390,1280' });
    check('sweep: every route at every width was captured', r1.captures.length === 8, r1.captures.map((c) => c.label));
    check('sweep: a touch width gets a mobile context, a desktop one does not', fake.log.includes('ctx 390 true') && fake.log.includes('ctx 1280 false'));
    check('sweep: the stored consent choice is set before every page', fake.log.filter((l) => l === 'init').length === 2);
    check('sweep: a consent cookie is set for the base host in every context', fake.log.filter((l) => l === 'cookies consent=v1.0.0@http://localhost:3999').length === 2, fake.log.filter((l) => l.startsWith('cookies')));
    const redirected = r1.captures.filter((c) => c.redirectedTo);
    check('sweep: a protected route that redirects to login is recorded as redirected', redirected.length === 4 && redirected.every((c) => c.redirectedTo === '/login'), redirected.map((c) => c.redirectedTo));
    const dup = r1.captures.filter((c) => c.result.status === 'REDIRECT');
    check('sweep: a second route redirecting to the same page is not measured twice', dup.length === 2 && dup.every((c) => c.sameAs === '/app/codes'), dup.map((c) => c.sameAs));
    check('sweep: axe counts every violating node', r1.captures.find((c) => c.route === '/').axe === 3);
    check('sweep: snapshots are saved compressed', fs.existsSync(path.join(out1, 'snapshots', 'root-signed-out-390.json.gz')));
    check('sweep: screenshots are saved', fs.existsSync(path.join(out1, 'shots', 'root-signed-out-390.png')));
    const sc1 = JSON.parse(fs.readFileSync(path.join(out1, 'scorecard.json'), 'utf8'));
    check('sweep: the scorecard holds rule hits by id, axe and the overflow family per width',
        sc1.routes.find((r) => r.route === '/').widths['390'].rules['GLUED-CONTROLS'] === 1 && sc1.routes.find((r) => r.route === '/').widths['390'].axe === 3);
    check('sweep: no baseline, so no pixel diff (null, not 0)', sc1.routes[0].widths['390'].pixelDiffPct === null);
    check('sweep: signed in was not requested and says so', r1.meta.login.requested === false);

    // Signed in, with a baseline: the pixel diff is measured against it.
    process.env.UNSLOP_TEST_EMAIL = 'qa@example.test';
    process.env.UNSLOP_TEST_PASSWORD = 'not-a-real-password';
    const out2 = path.join(tmp, 'sweep2');
    const r2 = await SWEEP.sweep({ base: 'http://localhost:3999', out: out2, 'routes-file': listFile, playwright: FAKE, 'no-axe': true, baseline: out1, quiet: true, widths: '390', 'email-env': 'UNSLOP_TEST_EMAIL', 'password-env': 'UNSLOP_TEST_PASSWORD' });
    const signedIn = r2.captures.filter((c) => c.state === 'signed-in');
    check('sweep: the signed-in leg re-measures the protected routes and the home page', signedIn.map((c) => c.route).sort().join(',') === '/,/app/codes,/app/settings', signedIn.map((c) => c.route));
    check('sweep: signed in, the protected route is no longer a redirect', signedIn.every((c) => !c.redirectedTo && c.result.status === 'MEASURED'));
    check('sweep: the pixel diff against the baseline is recorded', r2.captures.find((c) => c.route === '/' && c.state === 'signed-out').pixelDiffPct === 1.25);
    check('sweep: axe off reads null, not 0', r2.captures[0].axe === null);
    const findings2 = fs.readFileSync(path.join(out2, 'findings.json'), 'utf8');
    check('sweep: the login values are written nowhere', !findings2.includes('not-a-real-password') && !findings2.includes('qa@example.test'));
    check('sweep: the login is reported by presence', r2.meta.login.emailPresent === true && r2.meta.login.passwordPresent === true);

    // A requested login whose variables are absent leaves the leg UNMEASURED.
    delete process.env.UNSLOP_TEST_PASSWORD;
    const r3 = await SWEEP.sweep({ base: 'http://localhost:3999', out: path.join(tmp, 'sweep3'), 'routes-file': listFile, playwright: FAKE, 'no-axe': true, quiet: true, widths: '390', 'email-env': 'UNSLOP_TEST_EMAIL', 'password-env': 'UNSLOP_TEST_PASSWORD' });
    const un = r3.captures.filter((c) => c.state === 'signed-in');
    check('sweep: missing login variables make the signed-in leg UNMEASURED with the reason', un.length > 0 && un.every((c) => c.result.status === 'UNMEASURED' && /absent/.test(c.result.reason)), un.map((c) => c.result.reason));
    delete process.env.UNSLOP_TEST_EMAIL;

    let refused = null;
    try { await SWEEP.sweep({ base: 'https://example.com', playwright: FAKE }); } catch (e) { refused = e; }
    check('sweep: a non-local base is refused with exit 2 before a browser starts', refused && refused.exitCode === 2 && /local/.test(refused.message));

    // A product that installs only playwright-core still gets a browser. Each
    // project is a real directory resolved through the CLI, the way a sweep
    // runs, so the check reads the exit code and what the operator sees.
    const project = (name, pkgs) => {
        const dir = path.join(tmp, name);
        fs.mkdirSync(dir, { recursive: true });
        for (const [pkg, body] of Object.entries(pkgs)) {
            fs.mkdirSync(path.join(dir, 'node_modules', pkg), { recursive: true });
            fs.writeFileSync(path.join(dir, 'node_modules', pkg, 'index.js'), body);
        }
        return dir;
    };
    const sweepCli = (dir, out) => spawnSync(process.execPath, [SWEEP_CLI, 'sweep', '--base', 'http://localhost:3999', '--root', dir,
        '--routes-file', listFile, '--out', out, '--no-axe', '--quiet', '--widths', '390'], { encoding: 'utf8', cwd: dir });
    const coreOnly = project('core-only', { 'playwright-core': fs.readFileSync(FAKE, 'utf8') });
    const coreOut = path.join(tmp, 'core-only-out');
    const coreRun = sweepCli(coreOnly, coreOut);
    const coreSnaps = fs.existsSync(path.join(coreOut, 'snapshots')) ? fs.readdirSync(path.join(coreOut, 'snapshots')).length : 0;
    check('driver: a project with only playwright-core completes a sweep and writes its before state', coreRun.status === 0 && coreSnaps > 0, { status: coreRun.status, coreSnaps, stderr: coreRun.stderr.slice(0, 400) });

    const both = project('both-drivers', { playwright: "module.exports = { which: 'playwright' };", 'playwright-core': "module.exports = { which: 'core' };" });
    check('driver: playwright still wins when both are installed',
        typeof SWEEP.loadBrowserDriver === 'function' && SWEEP.loadBrowserDriver(both).which === 'playwright');
    // A broken install must say so, not fall through to the other driver.
    const broken = project('broken-driver', { playwright: "require('a-dependency-that-is-missing');", 'playwright-core': "module.exports = { which: 'core' };" });
    let brokenErr = null;
    try { if (typeof SWEEP.loadBrowserDriver === 'function') SWEEP.loadBrowserDriver(broken); } catch (e) { brokenErr = e; }
    check('driver: a playwright that fails to load is reported, not masked by playwright-core', brokenErr && /a-dependency-that-is-missing/.test(brokenErr.message), brokenErr && brokenErr.message);

    const none = project('no-driver', {});
    const noneRun = sweepCli(none, path.join(tmp, 'no-driver-out'));
    check('driver: with neither installed the sweep exits 2', noneRun.status === 2, noneRun.status);
    check('driver: and the message names the install command and --playwright', /npm i(nstall)? -D playwright-core/.test(noneRun.stderr) && /--playwright/.test(noneRun.stderr), noneRun.stderr.slice(0, 400));
    check('driver: and it is not a stack trace', !/\n\s+at /.test(noneRun.stderr) && !/MODULE_NOT_FOUND|Require stack/.test(noneRun.stderr), noneRun.stderr.slice(0, 400));

    // The honeypot page, through the gate CLI. Each near miss lacks one half
    // of the exemption, so the expected set is written out by hand here.
    {
        const hpRun = spawnSync(process.execPath, [GATE, '--json', path.join(SNAPS, 'honeypot-390.json')], { encoding: 'utf8' });
        let hp = null;
        try { hp = JSON.parse(hpRun.stdout).pages[0].results[0]; } catch { /* asserted below */ }
        check('honeypot: the gate CLI measured the page', hpRun.status === 0 && hp && hp.status === 'MEASURED', hpRun.stderr || hpRun.stdout.slice(0, 300));
        const found = hp ? hp.findings : [];
        const tapIds = found.filter((f) => f.code === CODES.TAP_TARGET).map((f) => (/#([\w-]+)$/.exec(f.sel) || [])[1]).sort();
        check('honeypot: no form-field honeypot fires TAP-TARGET', ['hp-self', 'hp-wrap', 'hp-area', 'hp-select'].every((id) => !tapIds.includes(id)), tapIds);
        check('honeypot: all seven near misses still fire TAP-TARGET', ['aria-false', 'bad-tab', 'hp-button', 'hp-link', 'no-attr', 'only-aria', 'only-tab'].every((id) => tapIds.includes(id)), tapIds);
        check('honeypot: nothing else fires on the page', found.length === tapIds.length && tapIds.length === 7, found.map((f) => `${f.code} ${f.sel}`));
        const noAttr = load('honeypot-390').components.elements.find((e) => /#no-attr$/.test(e.sel));
        check('honeypot: an element with no tabindex attribute records none', noAttr && noAttr.ah === true && noAttr.ti === null, noAttr && { ah: noAttr.ah, ti: noAttr.ti });
        const hpResult = CHECKS.analyse(load('honeypot-390'));
        check('honeypot: the exemption is counted for exactly the four honeypots', hpResult.counts.components.exempt.honeypot === 4, hpResult.counts.components.exempt);
        // A snapshot from before the probe recorded these fields stays judged.
        const old = JSON.parse(JSON.stringify(load('honeypot-390')));
        for (const e of old.components.elements) { delete e.ah; delete e.ti; }
        check('honeypot: a snapshot without the fields exempts nothing', CHECKS.analyse(old).findings.filter((f) => f.code === CODES.TAP_TARGET).length === 11, CHECKS.analyse(old).findings.map((f) => f.sel));
    }

    // Report, stories, compare, pairs, vision, through the CLI.
    const run = (args) => spawnSync(process.execPath, [SWEEP_CLI].concat(args), { encoding: 'utf8', cwd: tmp });
    const rep = run(['report', out1]);
    check('report: ranks findings and prints the per-rule population', rep.status === 0 && /GLUED-CONTROLS/.test(rep.stdout) && /judged/.test(rep.stdout) && /top \d+ of \d+/.test(rep.stdout), rep.stdout + rep.stderr);
    const rows = SWEEP.rankFindings(r1.captures);
    check('rank: a defect on one selector across widths is one row', rows.filter((r) => r.code === 'GLUED-CONTROLS').length === 1);
    check('rank: rows carry their routes and widths', rows[0].routes.length >= 1 && rows[0].widths.length >= 1);

    const prdPath = path.join(tmp, 'prd.json');
    fs.writeFileSync(prdPath, JSON.stringify({ project: 'x', sprint: 4, stories: { 'S4-001': { id: 'S4-001', title: 'old', passes: true, notes: '' } } }));
    const dry = run(['stories', out1, '--prd', prdPath]);
    check('stories: a dry run writes nothing', dry.status === 0 && /dry run/.test(dry.stdout) && Object.keys(JSON.parse(fs.readFileSync(prdPath, 'utf8')).stories).length === 1, dry.stdout + dry.stderr);
    const wr = run(['stories', out1, '--prd', prdPath, '--write']);
    const prd = JSON.parse(fs.readFileSync(prdPath, 'utf8'));
    const added = Object.values(prd.stories).filter((s) => s.id !== 'S4-001');
    check('stories: the shared header defects become ONE story for the header component', added.filter((s) => /header/.test(s.title)).length === 1, added.map((s) => s.title));
    check('stories: ids continue the sprint and stories are pending fixes', added.every((s) => /^S4-\d{3}$/.test(s.id) && s.passes === null && s.type === 'fix'), added.map((s) => s.id));
    check('stories: each carries its measured evidence and acceptance', added.every((s) => /threshold/.test(s.notes) && /compare/.test(s.acceptance)));
    const again = run(['stories', out1, '--prd', prdPath, '--write']);
    check('stories: re-running adds nothing while the stories are open', /0 new/.test(again.stdout) && Object.keys(JSON.parse(fs.readFileSync(prdPath, 'utf8')).stories).length === Object.keys(prd.stories).length, again.stdout);
    fs.writeFileSync(path.join(tmp, 'broken.json'), '{ not json');
    check('stories: an unreadable prd.json is refused, never overwritten', run(['stories', out1, '--prd', path.join(tmp, 'broken.json'), '--write']).status === 2 && fs.readFileSync(path.join(tmp, 'broken.json'), 'utf8') === '{ not json');

    check('compare CLI: exit 1 when nothing dropped', run(['compare', out1, out1]).status === 1);
    const pairsDir = path.join(tmp, 'pairs');
    const pr = run(['pairs', out1, out2, '--pairs', pairsDir, '--seed', '5']);
    const manifest = JSON.parse(fs.readFileSync(path.join(pairsDir, 'pairs.json'), 'utf8'));
    check('pairs CLI: writes the judge manifest without the key', pr.status === 0 && manifest.pairs.length > 0 && !JSON.stringify(manifest).includes('"after"'), pr.stdout + pr.stderr);
    const key = JSON.parse(fs.readFileSync(path.join(pairsDir, '.key.json'), 'utf8'));
    fs.writeFileSync(path.join(tmp, 'verdicts.json'), JSON.stringify(Object.fromEntries(Object.entries(key).map(([id, k]) => [id, k.after]))));
    const ps = run(['pair-score', pairsDir, '--verdicts', path.join(tmp, 'verdicts.json')]);
    check('pair-score CLI: reports the win rate', /win rate 1/.test(ps.stdout), ps.stdout + ps.stderr);

    const vp = run(['vision-pack', out1, '--max', '3']);
    const pack = JSON.parse(fs.readFileSync(path.join(out1, 'vision-pack.json'), 'utf8'));
    check('vision-pack: packs at most --max screenshots, worst first, with the rubric', vp.status === 0 && pack.shots.length === 3 && pack.shots[0].route === '/' && pack.rubric.includes('unfinished') && pack.instructions.length > 200, vp.stderr);
    const vision = [
        { route: '/', width: 390, rubric: 'control-consistency', confidence: 0.9, observation: 'counter and upgrade button differ in height', sel: 'a.pro' },
        { route: '/', width: 390, rubric: 'copy', confidence: 0.6, observation: 'the empty state does not say what a code is' },
        { route: '/', width: 390, rubric: 'nonsense', confidence: 2, observation: 'x' },
    ];
    fs.writeFileSync(path.join(tmp, 'vision.json'), JSON.stringify(vision));
    const vm = run(['vision-merge', out1, '--vision', path.join(tmp, 'vision.json')]);
    const merged = JSON.parse(fs.readFileSync(path.join(out1, 'vision.json'), 'utf8'));
    check('vision-merge: a vision finding the rules already measured is dropped as a duplicate', merged.duplicates.length === 1 && merged.duplicates[0].rule === 'GLUED-CONTROLS', merged.duplicates);
    check('vision-merge: a new one is kept as ADVISORY with its confidence', merged.advisory.length === 1 && merged.advisory[0].confidence === 0.6 && /ADVISORY/.test(vm.stdout));
    check('vision-merge: a malformed one is rejected with the reasons', merged.rejected.length === 1 && merged.rejected[0].why.length >= 2);
    const rep2 = run(['report', out1]);
    check('report: the advisory section prints apart from the measured findings', /ADVISORY \(vision pass, never gates\)/.test(rep2.stdout));
    const strict = run(['report', out1, '--json']);
    check('report --json: the ranked rows', strict.status === 0 && Array.isArray(JSON.parse(strict.stdout)));
}

// ------------------------------------------------------------ prd merge, pure

{
    const stories = SWEEP.groupStories(SWEEP.rankFindings([
        { route: '/a', state: 'signed-out', width: 390, result: CHECKS.analyse(load('header-mess-390')) },
        { route: '/b', state: 'signed-out', width: 390, result: CHECKS.analyse(load('header-mess-390')) },
    ]), { sweepId: 's', sha: 'abc' });
    const header = stories.filter((s) => /^unslop:header/.test(s.dedupeKey));
    check('stories: one header defect seen on two routes is one story naming both', header.length === 1 && header[0].routes.length === 2, stories.map((s) => s.dedupeKey));
    const sprints = { sprints: [{ stories: { 'S2-001': { id: 'S2-001', notes: header[0].dedupeKey + ' | old', passes: true } } }, { stories: {} }] };
    const m1 = SWEEP.mergeIntoPrd(sprints, header, {});
    check('merge: a sprints[] backlog gets the story in its newest sprint', Object.keys(m1.prd.sprints[1].stories).length === 1 && m1.added[0] === 'S2-002', m1.added);
    check('merge: a defect that came back after a DONE story is added again', m1.added.length === 1);
    const m2 = SWEEP.mergeIntoPrd(m1.prd, header, {});
    check('merge: while it is open it is not added twice', m2.added.length === 0 && m2.skipped.length === 1);
    check('merge: the input is not mutated', Object.keys(sprints.sprints[1].stories).length === 0);
    check('merge: no backlog starts a flat one at S1', SWEEP.mergeIntoPrd(null, header, {}).added[0] === 'S1-001');
    check('component: anything in a header landmark is the header', SWEEP.componentOf({ lm: 'header', sel: 'div.x' }) === 'header' && SWEEP.componentOf({ lm: null, sel: 'main > p' }) === 'main > p');
    check('brief: names the skill, the local base and the compare step', /unslop/.test(SWEEP.briefText('/r', 'http://localhost:3000', {})) && /compare/.test(SWEEP.briefText('/r', 'http://localhost:3000', {})));
}

// ------------------------------------------------------------ the capture adapter

async function adapterTests() {
    const calls = [];
    const page = {
        goto: async (u) => { calls.push(['goto', u]); return null; },
        waitForLoadState: async () => {},
        waitForTimeout: async () => {},
        url: () => 'http://localhost:1/x',
        evaluate: async (s) => { calls.push(['eval', String(s).slice(0, 20)]); return { viewport: { scrollHeight: 90000 } }; },
        screenshot: async (o) => { calls.push(['shot', o.clip.height, o.fullPage]); return Buffer.from(''); },
    };
    const r = await SWEEP.capture(page, 'http://localhost:1/x', 390, { shotPath: path.join(tmp, 'x.png'), axeSource: 'var axe' });
    check('capture: the probe is evaluated with the requested width', calls.some((c) => c[0] === 'eval' && c[1].startsWith('(function (o)')));
    check('capture: a screenshot is capped at 6000px tall', calls.some((c) => c[0] === 'shot' && c[1] === 6000 && c[2] === true), calls);
    check('capture: an axe run that returns nothing usable reads null, not 0', r.axe === null);
    check('capture: no response reads a null status', r.status === null);

    // signIn: Playwright hands waitForURL's predicate a URL object. A redirect
    // off the login path is signed in; a page that stays on it times out.
    const loginPage = (landing) => {
        const seen = [];
        return {
            seen,
            goto: async (u) => { seen.push(['goto', u]); return null; },
            waitForLoadState: async () => {},
            waitForTimeout: async () => {},
            locator: (sel) => ({ first: () => ({
                fill: async (v) => { seen.push(['fill', /password/.test(sel) ? 'secret box' : 'user box', v]); },
                press: async (k) => { seen.push(['press', k]); },
            }) }),
            waitForURL: async (pred, o) => {
                seen.push(['wait', o && o.timeout]);
                if (pred(new URL(landing))) return;
                const e = new Error('waitForURL: Timeout exceeded');
                e.name = 'TimeoutError';
                throw e;
            },
        };
    };
    const away = loginPage('http://localhost:1/dashboard');
    const signedIn = await SWEEP.signIn(away, 'http://localhost:1', '/login', 'qa@example.test', 'fixture-value');
    check('signIn: a redirect off the login path reads signed in, after filling both boxes and pressing Enter',
        signedIn === true && away.seen.some((c) => c[0] === 'goto' && c[1] === 'http://localhost:1/login')
        && away.seen.some((c) => c[0] === 'fill' && c[1] === 'user box') && away.seen.some((c) => c[0] === 'fill' && c[1] === 'secret box')
        && away.seen.some((c) => c[0] === 'press' && c[1] === 'Enter'), away.seen);
    const stay = loginPage('http://localhost:1/login?error=1');
    const refused = await SWEEP.signIn(stay, 'http://localhost:1', '/login', 'qa@example.test', 'fixture-value');
    check('signIn: a page that stays on the login path reads not signed in', refused === false, stay.seen);
}

// ------------------------------------------------------------ the CLI

{
    const help = spawnSync(process.execPath, [SWEEP_CLI, '--help'], { encoding: 'utf8' });
    check('--help exits 0 and names every subcommand', help.status === 0 && ['routes', 'sweep', 'stories', 'compare', 'pairs', 'vision-merge', 'brief'].every((c) => help.stdout.includes(c)));
    const self = spawnSync(process.execPath, [SWEEP_CLI, '--selftest'], { encoding: 'utf8' });
    check('--selftest passes', self.status === 0 && /selftest passed/.test(self.stdout), self.stdout);
    const bare = spawnSync(process.execPath, [SWEEP_CLI], { encoding: 'utf8' });
    check('no subcommand exits 2', bare.status === 2);
    const ref = spawnSync(process.execPath, [SWEEP_CLI, 'sweep', '--base', 'https://example.com'], { encoding: 'utf8' });
    check('sweep against a non-local base exits 2 and says why', ref.status === 2 && /refused/.test(ref.stderr), ref.stderr);
    const br = spawnSync(process.execPath, [SWEEP_CLI, 'brief', '--repo', '.', '--base', 'https://example.com'], { encoding: 'utf8' });
    check('brief against a non-local base exits 2', br.status === 2);
    const ok = spawnSync(process.execPath, [SWEEP_CLI, 'brief', '--repo', '.', '--base', 'http://localhost:3000', '--return', 'brain'], { encoding: 'utf8' });
    check('brief prints a dispatchable brief', ok.status === 0 && /Return to: brain/.test(ok.stdout));
    const nofind = spawnSync(process.execPath, [SWEEP_CLI, 'report', tmp], { encoding: 'utf8' });
    check('report on a directory with no sweep exits 2', nofind.status === 2);
    const probeHelp = spawnSync(process.execPath, [path.join(SCRIPTS, 'layout-probe.js'), '--component-sha'], { encoding: 'utf8' });
    check('layout-probe --component-sha prints the hash', probeHelp.stdout.trim() === PROBE.componentSha());
    const optsOf = (out) => { const m = /\)\((\{[^()]*\})\)\s*$/.exec(out || ''); try { return m ? JSON.parse(m[1]) : null; } catch { return null; } };
    const flagged = spawnSync(process.execPath, [path.join(SCRIPTS, 'layout-probe.js'), '--width', '390', '--scroll-steps', '5', '--label', 'probe-x'], { encoding: 'utf8' });
    const fo = optsOf(flagged.stdout);
    check('layout-probe carries --width, --scroll-steps and --label into the printed expression',
        flagged.status === 0 && Boolean(fo) && fo.requestedWidth === 390 && fo.scrollSteps === 5 && fo.label === 'probe-x', String(flagged.stdout).slice(-300));
    const plain = spawnSync(process.execPath, [path.join(SCRIPTS, 'layout-probe.js')], { encoding: 'utf8' });
    const po = optsOf(plain.stdout);
    check('and without them it asks for no width, three scroll passes and no label',
        plain.status === 0 && Boolean(po) && po.requestedWidth === null && po.scrollSteps === 3 && po.label === null, String(plain.stdout).slice(-300));
    const gate = spawnSync(process.execPath, [GATE, path.join(SNAPS, 'header-mess-390.json')], { encoding: 'utf8' });
    check('rendered-layout-gate reports the component rules on a component snapshot', gate.status === 0 && /GLUED-CONTROLS/.test(gate.stdout) && /component rules/.test(gate.stdout), gate.stdout.slice(0, 1500));
    const gateOld = spawnSync(process.execPath, [GATE, path.join(OLD_SNAPS, 'clean-390.json')], { encoding: 'utf8' });
    check('and says n/a for them on a snapshot without a component harvest', /component rules: n\/a/.test(gateOld.stdout), gateOld.stdout.slice(0, 1500));
    const strictGate = spawnSync(process.execPath, [GATE, '--strict', path.join(SNAPS, 'header-mess-390.json')], { encoding: 'utf8' });
    check('rendered-layout-gate --strict fails on a component finding', strictGate.status === 1);
}

(async () => {
    try {
        await pixelTests();
        await sweepTests();
        await adapterTests();
    } catch (e) {
        failures.push('threw: ' + (e && e.stack ? e.stack : e));
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    if (failures.length) {
        console.error(`FAIL  ${failures.length} of ${passed + failures.length} assertions`);
        for (const f of failures) console.error('  - ' + f);
        process.exitCode = 1;
        return;
    }
    console.log(`PASS  ${passed} assertions over ${files.length} real-browser component snapshots (header mess/fixed, a clean control, ${CHECKS.COMPONENT_CODES.length} plants) and a fake-browser sweep.`);
})();
