#!/usr/bin/env node
'use strict';
/**
 * capture-component-fixtures.js - re-capture the component-rule snapshots in
 * tooling/fixtures/layout/components/snapshots from a REAL browser.
 *
 * Run it after changing harvestComponents() in layout-probe.js (the suite
 * fails on a stale componentSha) or a fixture page. It drives the pages
 * through unslop-sweep.js's own capture(), the same adapter a product sweep
 * uses, so the fixtures exercise the real pipeline rather than a copy of it.
 *
 * This repository has no browser dependency, so Playwright is passed in:
 *
 *   node tooling/capture-component-fixtures.js --playwright <dir of a playwright package>
 *
 * Pages are served from 127.0.0.1 on a fixed port so the recorded URLs are
 * stable and carry no local path.
 *
 * --layout re-captures the OTHER fixture set instead: the four pages in
 * tooling/fixtures/layout at 360, 390, 414, 768 and 1280, which
 * test-rendered-layout-gate.js reads and which fail on a stale probeSha.
 * Their viewport heights and URL are the ones they were first captured at,
 * and the component half is left out, as it was then.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'components');
const OUT = path.join(DIR, 'snapshots');
const SWEEP = require(path.join(ROOT, 'plugins', 'autodev-core', 'scripts', 'unslop-sweep.js'));
const CHECKS = require(path.join(ROOT, 'plugins', 'autodev-core', 'scripts', 'layout-checks.js'));

const WIDTHS = [390, 414, 1280, 2200];
// --sliders: the slider pages, at the two widths the slider rule is asked at.
const SLIDER_DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'sliders');
const SLIDER_PAGES = ['drift-aria', 'drift-generic', 'fixed', 'none', 'single', 'unsafe'];
const SLIDER_WIDTHS = [390, 1280];
// --overlays: one menu page, its cases by ?case=, at a tall phone, both short ones and a desktop.
const OVERLAY_DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'overlays');
const OVERLAY_CASES = ['sticky-defect', 'fixed-defect', 'clipped', 'locked', 'closes', 'top-cut', 'sheet', 'tall-only', 'covered', 'sticky-release', 'offset-fits', 'app-shell', 'tooltip', 'rows', 'sticky-fixed', 'fixed-fixed', 'dropdown', 'flow', 'shell-flow', 'writes', 'dead', 'marked', 'none', 'unsafe', 'ticker', 'ticker-link', 'tooltip-dead'];
const OVERLAY_VIEWS = '390,390x664,414x736,1280';
const LAYOUT_DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout');
const LAYOUT_PAGES = ['clean', 'defect-clip', 'defect-occlusion', 'defect-overflow'];
// Width -> viewport height, as the layout fixtures were first captured.
const LAYOUT_HEIGHTS = { 360: 800, 390: 844, 414: 896, 768: 1024, 1280: 800 };
// Each plant is captured at 390, where every rule but CUT-BAR applies.
const PLANTS = CHECKS.COMPONENT_CODES.map((c) => c.toLowerCase());
const plantWidth = (p) => (p === 'cut-bar' ? 2200 : 390);
// The page bars of cut-bar.html, all at 2200, and the two that matter at 1440.
const BAR_CASES = ['cut', 'cut-footer', 'cut-inner', 'cut-shadow', 'full', 'full-inner', 'bleed', 'card', 'floating', 'article', 'column', 'panel', 'same-colour', 'marked'];
// bar-shapes.html: the ordinary ways to build one, all at 2200.
const BAR_SHAPES = ['pseudo-translate', 'pseudo-other-colour', 'child-layer', 'body-gradient', 'fixed-layer', 'scheme-dark', 'over-hero', 'body-capped',
    'foot-at-end', 'dialog-head', 'list-heading', 'table-head', 'save-bar', 'middle-column', 'float-head', 'float-foot', 'title-rule', 'sticky-rule',
    'wide-wrapper', 'body-margin', 'side-nav', 'click-through', 'border-image', 'picture-layer', 'boxed-picture', 'list-in-div', 'fixed-sides', 'many-headings'];

/** The capture list: [name, page path, width]. */
function plan(layout) {
    const list = [];
    if (layout) {
        for (const page of LAYOUT_PAGES) {
            for (const w of Object.keys(LAYOUT_HEIGHTS).map(Number)) list.push([`${page}-${w}`, `/${page}.html`, w]);
        }
        return list;
    }
    for (const page of ['header-mess', 'header-fixed', 'components-clean']) {
        for (const w of WIDTHS) list.push([`${page}-${w}`, `/${page}.html`, w]);
    }
    for (const p of PLANTS) list.push([`plant-${p}-${plantWidth(p)}`, `/components-clean.html?plant=${p}`, plantWidth(p)]);
    // Three measured false-positive classes, each beside its true positive.
    list.push(['false-positives-390', '/false-positives.html', 390]);
    // Four honeypots beside seven near misses of the TAP-TARGET exemption.
    list.push(['honeypot-390', '/honeypot.html', 390]);
    // A wrapping action row assembled from parts beside six shapes that are not.
    list.push(['ragged-group-390', '/ragged-group.html', 390]);
    for (const c of BAR_CASES) list.push([`bar-${c}-2200`, `/cut-bar.html?case=${c}`, 2200]);
    for (const c of BAR_SHAPES) list.push([`bar-${c}-2200`, `/bar-shapes.html?case=${c}`, 2200]);
    for (const c of ['cut', 'full']) list.push([`bar-${c}-1440`, `/cut-bar.html?case=${c}`, 1440]);
    return list;
}

function serve(port, dir) {
    const server = http.createServer((req, res) => {
        const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '');
        const file = path.join(dir, path.basename(name));
        if (!name.endsWith('.html') || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(file));
    });
    return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

/**
 * --sliders: drive each slider page through capture() (which runs the slider
 * leg) and keep only the slider record. The suite joins each record to a
 * committed component snapshot of the same width, so the harvest() fixtures
 * stay untouched.
 */
async function captureSliders(pw, port) {
    const out = path.join(SLIDER_DIR, 'records');
    const server = await serve(port, SLIDER_DIR);
    const browser = await pw.chromium.launch({ headless: true, args: ['--mute-audio'] });
    fs.mkdirSync(out, { recursive: true });
    let n = 0;
    try {
        for (const page of SLIDER_PAGES) {
            for (const w of SLIDER_WIDTHS) {
                const ctx = await browser.newContext(SWEEP.contextOptions(w));
                const pg = await ctx.newPage();
                const cap = await SWEEP.capture(pg, `http://127.0.0.1:${port}/${page}.html`, w, { label: `${page}-${w}` });
                const rec = { page, width: w, sliders: cap.snapshot.sliders };
                fs.writeFileSync(path.join(out, `${page}-${w}.json`), JSON.stringify(rec, null, 1) + '\n');
                const r = CHECKS.analyse(cap.snapshot);
                const c = r.counts && r.counts.sliders;
                const drift = r.findings.filter((f) => f.code === CHECKS.CODES.SLIDER_DRIFT).map((f) => f.note).join(' | ');
                console.log(`${(page + '-' + w).padEnd(20)} ${SWEEP.sliderLine(c)}${drift ? '  ' + drift : ''}`);
                await ctx.close();
                n++;
            }
        }
    } finally {
        await browser.close();
        server.close();
    }
    console.log(`${n} slider records written`);
    return 0;
}

/** --overlays: one opened-menu record per case and viewport, all in records.json. */
async function captureOverlays(pw, port) {
    const server = await serve(port, OVERLAY_DIR);
    const browser = await pw.chromium.launch({ headless: true, args: ['--mute-audio'] });
    const records = {};
    try {
        for (const name of OVERLAY_CASES) {
            for (const v of SWEEP.parseViewports(OVERLAY_VIEWS)) {
                const ctx = await browser.newContext(SWEEP.contextOptions(v.width, v.height));
                const pg = await ctx.newPage();
                const cap = await SWEEP.capture(pg, `http://127.0.0.1:${port}/menu.html?case=${name}`, v.width, {});
                records[`${name}@${v.key}`] = cap.snapshot.overlays;
                const r = CHECKS.analyse(cap.snapshot);
                console.log(`${(name + '@' + v.key).padEnd(24)} ${SWEEP.overlayLine(r.counts && r.counts.overlays)}`);
                await ctx.close();
            }
        }
    } finally {
        await browser.close();
        server.close();
    }
    const lines = Object.entries(records).map(([k, v]) => JSON.stringify(k) + ': ' + JSON.stringify(v));
    fs.writeFileSync(path.join(OVERLAY_DIR, 'records.json'), '{\n' + lines.join(',\n') + '\n}\n');
    console.log(`${lines.length} menu records written`);
    return 0;
}

async function main(argv) {
    const layout = argv.includes('--layout');
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('usage: node tooling/capture-component-fixtures.js --playwright <playwright package dir> [--layout] [--port 7392] [--list] [--only <name,...>]');
        console.log(`captures ${plan(false).length} snapshots into tooling/fixtures/layout/components/snapshots`);
        console.log(`--layout captures ${plan(true).length} into tooling/fixtures/layout/snapshots instead (port 7391)`);
        console.log(`--sliders captures ${SLIDER_PAGES.length * SLIDER_WIDTHS.length} slider records into tooling/fixtures/layout/sliders/records instead (port 7393)`);
        console.log(`--overlays captures ${OVERLAY_CASES.length} menu cases at ${OVERLAY_VIEWS} into tooling/fixtures/layout/overlays/records.json instead (port 7394)`);
        return 0;
    }
    if (argv.includes('--list')) { for (const [n, p, w] of plan(layout)) console.log(`${n}  ${p}  @${w}`); return 0; }
    const i = argv.indexOf('--playwright');
    if (i < 0 || !argv[i + 1]) { console.error('needs --playwright <dir of a playwright package>'); return 2; }
    const pw = require(path.resolve(argv[i + 1]));
    const pi = argv.indexOf('--port');
    if (argv.includes('--sliders')) return captureSliders(pw, pi >= 0 ? Number(argv[pi + 1]) : 7393);
    if (argv.includes('--overlays')) return captureOverlays(pw, pi >= 0 ? Number(argv[pi + 1]) : 7394);
    const port = pi >= 0 ? Number(argv[pi + 1]) : (layout ? 7391 : 7392);
    const out = layout ? path.join(LAYOUT_DIR, 'snapshots') : OUT;
    const server = await serve(port, layout ? LAYOUT_DIR : DIR);
    const browser = await pw.chromium.launch({ headless: true, args: ['--mute-audio'] });
    fs.mkdirSync(out, { recursive: true });
    let n = 0;
    try {
        // --only <name,...> re-captures just those, so a new page does not move
        // the bytes of every committed snapshot.
        const oi = argv.indexOf('--only');
        const only = oi >= 0 && argv[oi + 1] ? new Set(argv[oi + 1].split(',')) : null;
        for (const [name, p, w] of plan(layout)) {
            if (only && !only.has(name)) continue;
            const opt = SWEEP.contextOptions(w);
            if (layout) opt.viewport.height = LAYOUT_HEIGHTS[w];
            const ctx = await browser.newContext(opt);
            const page = await ctx.newPage();
            const host = layout ? 'localhost' : '127.0.0.1';
            // The slider and menu legs have fixture sets of their own (--sliders, --overlays).
            const cap = await SWEEP.capture(page, `http://${host}:${port}${p}`, w, { label: name, sliders: false, overlays: false });
            // capturedAt and the user agent are kept: the suite reads neither,
            // and a reader comparing captures wants them.
            const snap = cap.snapshot;
            if (layout) delete snap.components;
            fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify(snap) + (layout ? '' : '\n'));
            const r = CHECKS.analyse(cap.snapshot);
            console.log(`${name.padEnd(34)} ${r.status} ${r.findings.map((f) => f.code).join(' ') || '-'}`);
            await ctx.close();
            n++;
        }
    } finally {
        await browser.close();
        server.close();
    }
    console.log(`${n} snapshots written`);
    return 0;
}

main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e && e.stack ? e.stack : e); process.exitCode = 2; });
