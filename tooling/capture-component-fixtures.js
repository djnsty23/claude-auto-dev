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

const WIDTHS = [390, 414, 1280];
// --sliders: the slider pages, at the two widths the slider rule is asked at.
const SLIDER_DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'sliders');
const SLIDER_PAGES = ['drift-aria', 'drift-generic', 'fixed', 'none', 'single', 'unsafe'];
const SLIDER_WIDTHS = [390, 1280];
// --panels: the panel pages, at a phone width and a desktop width.
const PANEL_DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'panels');
const PANEL_PAGES = ['clean', 'defect-chat', 'defect-crushed', 'scrollbars', 'evasions', 'none'];
const PANEL_WIDTHS = [390, 1280];
const LAYOUT_DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout');
const LAYOUT_PAGES = ['clean', 'defect-clip', 'defect-occlusion', 'defect-overflow'];
// Width -> viewport height, as the layout fixtures were first captured.
const LAYOUT_HEIGHTS = { 360: 800, 390: 844, 414: 896, 768: 1024, 1280: 800 };
// Each plant is captured at 390, where every rule applies.
const PLANTS = CHECKS.COMPONENT_CODES.map((c) => c.toLowerCase());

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
    for (const p of PLANTS) list.push([`plant-${p}-390`, `/components-clean.html?plant=${p}`, 390]);
    // Three measured false-positive classes, each beside its true positive.
    list.push(['false-positives-390', '/false-positives.html', 390]);
    // Four honeypots beside seven near misses of the TAP-TARGET exemption.
    list.push(['honeypot-390', '/honeypot.html', 390]);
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
    const browser = await pw.chromium.launch({ headless: true });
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

/**
 * --panels: capture each panel page through capture() (which runs the panel
 * leg) and keep only the panel record, as --sliders does.
 */
async function capturePanels(pw, port) {
    const out = path.join(PANEL_DIR, 'records');
    const server = await serve(port, PANEL_DIR);
    const browser = await pw.chromium.launch({ headless: true });
    fs.mkdirSync(out, { recursive: true });
    let n = 0;
    try {
        for (const page of PANEL_PAGES) {
            for (const w of PANEL_WIDTHS) {
                const ctx = await browser.newContext(SWEEP.contextOptions(w));
                const pg = await ctx.newPage();
                const cap = await SWEEP.capture(pg, `http://127.0.0.1:${port}/${page}.html`, w, { label: `${page}-${w}`, sliders: false });
                const rec = { page, width: w, panels: cap.snapshot.panels };
                fs.writeFileSync(path.join(out, `${page}-${w}.json`), JSON.stringify(rec, null, 1) + '\n');
                const r = CHECKS.analyse(cap.snapshot);
                const hits = r.findings.filter((f) => CHECKS.PANEL_CODES.has(f.code)).map((f) => `    ${f.code} ${f.sel}: ${f.note}`);
                console.log(`${(page + '-' + w).padEnd(20)} ${SWEEP.panelLine(r.counts && r.counts.panels)}`);
                for (const h of hits) console.log(h);
                await ctx.close();
                n++;
            }
        }
    } finally {
        await browser.close();
        server.close();
    }
    console.log(`${n} panel records written`);
    return 0;
}

async function main(argv) {
    const layout = argv.includes('--layout');
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('usage: node tooling/capture-component-fixtures.js --playwright <playwright package dir> [--layout] [--port 7392] [--list]');
        console.log(`captures ${plan(false).length} snapshots into tooling/fixtures/layout/components/snapshots`);
        console.log(`--layout captures ${plan(true).length} into tooling/fixtures/layout/snapshots instead (port 7391)`);
        console.log(`--sliders captures ${SLIDER_PAGES.length * SLIDER_WIDTHS.length} slider records into tooling/fixtures/layout/sliders/records instead (port 7393)`);
        console.log(`--panels captures ${PANEL_PAGES.length * PANEL_WIDTHS.length} panel records into tooling/fixtures/layout/panels/records instead (port 7394)`);
        return 0;
    }
    if (argv.includes('--list')) { for (const [n, p, w] of plan(layout)) console.log(`${n}  ${p}  @${w}`); return 0; }
    const i = argv.indexOf('--playwright');
    if (i < 0 || !argv[i + 1]) { console.error('needs --playwright <dir of a playwright package>'); return 2; }
    const pw = require(path.resolve(argv[i + 1]));
    const pi = argv.indexOf('--port');
    if (argv.includes('--sliders')) return captureSliders(pw, pi >= 0 ? Number(argv[pi + 1]) : 7393);
    if (argv.includes('--panels')) return capturePanels(pw, pi >= 0 ? Number(argv[pi + 1]) : 7394);
    const port = pi >= 0 ? Number(argv[pi + 1]) : (layout ? 7391 : 7392);
    const out = layout ? path.join(LAYOUT_DIR, 'snapshots') : OUT;
    const server = await serve(port, layout ? LAYOUT_DIR : DIR);
    const browser = await pw.chromium.launch({ headless: true });
    fs.mkdirSync(out, { recursive: true });
    let n = 0;
    try {
        for (const [name, p, w] of plan(layout)) {
            const opt = SWEEP.contextOptions(w);
            if (layout) opt.viewport.height = LAYOUT_HEIGHTS[w];
            const ctx = await browser.newContext(opt);
            const page = await ctx.newPage();
            const host = layout ? 'localhost' : '127.0.0.1';
            const cap = await SWEEP.capture(page, `http://${host}:${port}${p}`, w, { label: name });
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
