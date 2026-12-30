#!/usr/bin/env node
'use strict';
/**
 * qa-playtest.js - Continuous interactive Playwright + Canvas + Friction + Chaos QA engine.
 *
 * Complements `unslop-sweep.js` (static DOM layout geometry) by driving user journeys from
 * realistic cold-start states, detecting dead clicks (including full-canvas Playwright buffers),
 * measuring click-fatigue budgets, catching timer stalls, orphan overlays, overlay collisions,
 * narrow-screen overflow, and running a seeded monkey/chaos fuzzer while checking invariants.
 *
 * Subcommands:
 *   run          Execute a playtest plan against a local server (`--base`, `--plan`, `--out`).
 *   vision-pack  Emit a compact screenshot + Owner-Eyes vision rubric pack from a run directory.
 *   vision-merge Validate multimodal vision findings JSON and merge into the run report.
 *   compare      Compare before/after run directories (`IMPROVED`, `UNCHANGED`, `REGRESSED`).
 *   rubric-list  List all active Owner-Eyes QA rules with counts and provenance.
 *   rubric-add   Append a newly-discovered owner QA rule to the living rubric file.
 *   --selftest   Run deterministic self-checks proving detectors fire on planted defects and
 *                pass on clean controls.
 *
 * LOCAL ONLY. `run` refuses any non-local `--base` or resolved route URL (exits 2).
 * Exit codes: 0 pass/done, 1 finding under `--strict` or `REGRESSED` or failed selftest,
 *             2 refused, invalid args, missing population, or Playwright unavailable.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_RUBRIC = path.join(__dirname, 'qa-playtest-rubric.json');
const DEFAULT_VIEWPORTS = ['360x800', '390x844', '1920x1080'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const SEVERITY_RANK = { P0: 3, P1: 2, P2: 1 };
const VALID_ACTIONS = new Set([
    'click', 'canvasClick', 'press', 'wait', 'assertVisible', 'assertHidden',
    'assertText', 'checkTimer', 'probeDom', 'screenshot',
]);
const CHECK_ACTIONS = new Set([
    'click', 'canvasClick', 'assertVisible', 'assertHidden', 'assertText', 'checkTimer', 'probeDom',
]);

class Bail extends Error {
    constructor(code, message) {
        super(message);
        this.exitCode = code;
    }
}

function writeAtomic(fp, text) {
    const tmp = `${fp}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(tmp, text, 'utf8');
        fs.renameSync(tmp, fp);
    } catch (e) {
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* ignore cleanup */ }
        throw e;
    }
}

function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '-h') { out.h = true; continue; }
        if (!a.startsWith('--')) { out._.push(a); continue; }
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--') || next === '-h') out[key] = true;
        else { out[key] = next; i++; }
    }
    return out;
}

function isLocalBase(rawUrl) {
    let u;
    try { u = new URL(String(rawUrl || '')); } catch (e) { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return LOCAL_HOSTS.has(h) || h.endsWith('.localhost') || h.endsWith('.test');
}

function parseViewports(spec) {
    const list = spec ? String(spec).split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_VIEWPORTS;
    if (!list.length) throw new Bail(2, 'No viewports specified.');
    return list.map((v) => {
        const m = /^(\d+)x(\d+)$/.exec(v);
        if (!m || !Number(m[1]) || !Number(m[2])) throw new Bail(2, `Invalid viewport "${v}" (expected WxH like 390x844).`);
        return { key: `${Number(m[1])}x${Number(m[2])}`, width: Number(m[1]), height: Number(m[2]) };
    });
}

function mulberry32(seed) {
    let a = (Number(seed) || 1) >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function sha12(bufOrStr) {
    return crypto.createHash('sha256').update(bufOrStr).digest('hex').slice(0, 12);
}

// ================================================================ Rubric I/O

function loadRubric(rubricPath) {
    const fp = rubricPath ? path.resolve(rubricPath) : DEFAULT_RUBRIC;
    if (!fs.existsSync(fp)) throw new Bail(2, `Rubric file not found: ${fp}`);
    let data;
    try { data = JSON.parse(fs.readFileSync(fp, 'utf8')); }
    catch (e) { throw new Bail(2, `Invalid rubric JSON (${fp}): ${e.message}`); }
    if (!data || !Array.isArray(data.rules) || !data.rules.length) {
        throw new Bail(2, `Rubric has 0 rules (${fp}); refusing empty rubric.`);
    }
    return { path: fp, data };
}

function addRubricRule(rubricPath, entry) {
    const { path: fp, data } = loadRubric(rubricPath);
    if (typeof entry.id !== 'string' || typeof entry.kind !== 'string' || typeof entry.severity !== 'string' || typeof entry.description !== 'string') {
        throw new Bail(2, 'rubric-add requires string values for --id, --kind, --severity, and --description.');
    }
    const id = entry.id.trim().toUpperCase();
    const kind = entry.kind.trim().toLowerCase();
    const severity = entry.severity.trim().toUpperCase();
    const description = entry.description.trim();
    if (!/^[A-Z][A-Z0-9-]{2,32}$/.test(id)) throw new Bail(2, `Invalid rule id "${id}" (use UPPER-KEBAB, 3-33 chars).`);
    if (!['mechanical', 'vision', 'friction'].includes(kind)) throw new Bail(2, `Invalid kind "${kind}" (mechanical|vision|friction).`);
    if (!['P0', 'P1', 'P2'].includes(severity)) throw new Bail(2, `Invalid severity "${severity}" (P0|P1|P2).`);
    if (description.length < 10) throw new Bail(2, 'Description must be at least 10 characters.');
    if (data.rules.some((r) => r.id === id)) throw new Bail(2, `Rule "${id}" already exists in ${fp}.`);
    const rule = {
        id,
        kind,
        severity,
        threshold: entry.threshold && typeof entry.threshold === 'object' ? entry.threshold : {},
        description,
        addedDate: typeof entry.addedDate === 'string' && entry.addedDate ? entry.addedDate : new Date().toISOString().slice(0, 10),
        source: typeof entry.source === 'string' && entry.source.trim() ? entry.source.trim() : 'owner-caught',
    };
    data.rules.push(rule);
    writeAtomic(fp, JSON.stringify(data, null, 2) + '\n');
    return { rule, total: data.rules.length, path: fp };
}

// ================================================================ Pure detectors (unit-testable & selftested)

function detectDeadClick(before, after) {
    if (!before || !after) return { dead: false, reason: 'missing-snapshot' };
    const domChanged = before.domHash !== after.domHash;
    const storeChanged = before.storageHash !== after.storageHash;
    const urlChanged = before.url !== after.url;
    const canvasChanged = Boolean(before.canvasHash && after.canvasHash && before.canvasHash !== after.canvasHash);
    const dialogChanged = before.dialogOpen !== after.dialogOpen;
    const changed = domChanged || storeChanged || urlChanged || canvasChanged || dialogChanged;
    return {
        dead: !changed,
        deltas: { domChanged, storeChanged, urlChanged, canvasChanged, dialogChanged },
    };
}

function detectOverlayCollisions(rects, minClearancePx = 2) {
    const hits = [];
    const list = Array.isArray(rects) ? rects.filter((r) => r && r.w > 0 && r.h > 0) : [];
    for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
            const a = list[i];
            const b = list[j];
            const overlapX = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
            const overlapY = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
            if (overlapX > -minClearancePx && overlapY > -minClearancePx) {
                const touching = overlapX > 0 && overlapY > 0;
                hits.push({
                    pair: [a.label || a.sel, b.label || b.sel],
                    overlapX: Math.round(overlapX),
                    overlapY: Math.round(overlapY),
                    severity: touching ? 'P1' : 'P2',
                });
            }
        }
    }
    return hits;
}

function detectOrphanWraps(samples, maxOrphanChars = 2) {
    const hits = [];
    for (const s of Array.isArray(samples) ? samples : []) {
        if (!s || !Array.isArray(s.lines) || s.lines.length < 2) continue;
        const last = String(s.lines[s.lines.length - 1] || '').trim();
        if (last.length > 0 && last.length <= maxOrphanChars) {
            hits.push({ sel: s.sel, text: s.text, lastLine: last, lineCount: s.lines.length });
        }
    }
    return hits;
}

function detectClickFatigue(journeyTelemetry, defaultMax = 3) {
    const hits = [];
    for (const j of Array.isArray(journeyTelemetry) ? journeyTelemetry : []) {
        const limit = Number.isFinite(j.budgetMaxClicks) ? j.budgetMaxClicks : defaultMax;
        if (j.manualClicks > limit) {
            hits.push({
                journey: j.name,
                manualClicks: j.manualClicks,
                budgetMaxClicks: limit,
                detail: `${j.manualClicks} manual clicks exceeded loop budget (${limit})`,
            });
        }
    }
    return hits;
}

function parsePlan(planPath) {
    const fp = path.resolve(planPath);
    if (!fs.existsSync(fp)) throw new Bail(2, `Playtest plan not found: ${fp}`);
    let plan;
    try { plan = JSON.parse(fs.readFileSync(fp, 'utf8')); }
    catch (e) { throw new Bail(2, `Invalid plan JSON (${fp}): ${e.message}`); }
    if (!plan || typeof plan !== 'object' || typeof plan.route !== 'string' || !Array.isArray(plan.journeys) || !plan.journeys.length) {
        throw new Bail(2, `Plan must define string "route" and a non-empty "journeys" array (${fp}).`);
    }
    if (!plan.route.startsWith('/') || plan.route.startsWith('//')) {
        throw new Bail(2, `Plan route "${plan.route}" must be a relative path starting with "/" (never an absolute or protocol-relative URL).`);
    }
    for (const j of plan.journeys) {
        if (!j || typeof j.name !== 'string' || !Array.isArray(j.steps)) {
            throw new Bail(2, `Invalid journey entry in plan (${fp}): requires string "name" and "steps" array.`);
        }
        for (const step of j.steps) {
            if (!step || !VALID_ACTIONS.has(step.action)) {
                throw new Bail(2, `Unknown step.action "${step && step.action}" in journey "${j.name}". Allowed: ${[...VALID_ACTIONS].join(', ')}`);
            }
        }
    }
    return plan;
}

function summarizeFindings(findings) {
    const byRule = {};
    const bySeverity = { P0: 0, P1: 0, P2: 0 };
    let mechanical = 0;
    let friction = 0;
    let advisory = 0;
    for (const f of findings) {
        byRule[f.rule] = (byRule[f.rule] || 0) + 1;
        if (f.severity in bySeverity) bySeverity[f.severity]++;
        if (f.kind === 'vision') advisory++;
        else if (f.kind === 'friction') friction++;
        else mechanical++;
    }
    return { total: findings.length, mechanical, friction, advisory, bySeverity, byRule };
}

function compareReports(beforeReport, afterReport) {
    if (!beforeReport || !afterReport || !beforeReport.population || !afterReport.population) {
        throw new Bail(2, 'Cannot compare reports missing population metadata.');
    }
    const bp = beforeReport.population;
    const ap = afterReport.population;
    if (!(bp.checksRun > 0) || !(ap.checksRun > 0)) {
        throw new Bail(2, `Refusing empty compare: before.checksRun=${bp.checksRun || 0}, after.checksRun=${ap.checksRun || 0}.`);
    }
    const bSum = summarizeFindings(beforeReport.findings || []);
    const aSum = summarizeFindings(afterReport.findings || []);
    const countMap = (list) => {
        const m = new Map();
        for (const f of (list || []).filter((x) => x.kind !== 'vision')) {
            const k = `${f.viewport}|${f.journey || ''}|${f.rule}|${f.target || ''}|${f.detail || ''}`;
            m.set(k, (m.get(k) || 0) + 1);
        }
        return m;
    };
    const bMap = countMap(beforeReport.findings);
    const aMap = countMap(afterReport.findings);
    const resolved = [];
    const introduced = [];
    for (const [k, bn] of bMap) {
        const an = aMap.get(k) || 0;
        for (let i = 0; i < bn - an; i++) resolved.push(k);
    }
    for (const [k, an] of aMap) {
        const bn = bMap.get(k) || 0;
        for (let i = 0; i < an - bn; i++) introduced.push(k);
    }
    const popKeys = ['checksRun', 'viewports', 'deadClicksTested', 'timersChecked', 'invariantsChecked', 'chaosActions'];
    const coverageDropped = popKeys.filter((k) => (ap[k] || 0) < (bp[k] || 0));
    let verdict = 'UNCHANGED';
    if (coverageDropped.length > 0 || introduced.length > 0) verdict = 'REGRESSED';
    else if (resolved.length > 0) verdict = 'IMPROVED';
    return {
        verdict,
        beforeMechanical: bSum.mechanical + bSum.friction,
        afterMechanical: aSum.mechanical + aSum.friction,
        beforeChecks: bp.checksRun,
        afterChecks: ap.checksRun,
        coverageDropped,
        resolved,
        introduced,
    };
}

function mergeVisionFindings(report, visionList, rubricRules) {
    if (!Array.isArray(visionList)) throw new Bail(2, 'Vision findings must be a JSON array.');
    const ruleMap = new Map((rubricRules || []).map((r) => [r.id, r]));
    const existing = new Set(
        (report.findings || [])
            .filter((f) => f.kind !== 'vision')
            .map((f) => `${f.viewport}|${f.rule}|${(f.target || '').toLowerCase()}`)
    );
    const kept = [];
    let droppedDupes = 0;
    let droppedLowConf = 0;
    for (const v of visionList) {
        if (!v || typeof v !== 'object') continue;
        const rule = String(v.rule || v.rubric || 'VISION').toUpperCase();
        const rDef = ruleMap.get(rule);
        const minConf = (rDef && rDef.threshold && typeof rDef.threshold.minConfidence === 'number') ? rDef.threshold.minConfidence : 0.4;
        const conf = v.confidence;
        if (typeof conf !== 'number' || !Number.isFinite(conf) || conf < minConf || conf > 1) {
            droppedLowConf++;
            continue;
        }
        const vp = String(v.viewport || v.width || 'unknown');
        const target = String(v.sel || v.region || '').trim();
        const key = `${vp}|${rule}|${target.toLowerCase()}`;
        if (existing.has(key)) { droppedDupes++; continue; }
        existing.add(key);
        kept.push({
            rule: rDef ? rule : `VISION-${rule}`,
            kind: 'vision',
            severity: ['P0', 'P1', 'P2'].includes(String(v.severity || '').toUpperCase()) ? String(v.severity).toUpperCase() : (rDef ? rDef.severity : 'P2'),
            viewport: vp,
            journey: String(v.journey || 'vision'),
            target,
            detail: String(v.observation || v.detail || '').trim(),
            confidence: Math.round(conf * 100) / 100,
            screenshot: v.screenshot || '',
        });
    }
    report.findings = (report.findings || []).filter((f) => f.kind !== 'vision').concat(kept);
    report.summary = summarizeFindings(report.findings);
    report.visionMeta = { merged: kept.length, droppedDupes, droppedLowConf };
    return report;
}

// ================================================================ Playwright Execution

function resolvePlaywright(explicitPath, cwd) {
    if (explicitPath) {
        const resolved = path.resolve(explicitPath);
        try { return require(resolved); }
        catch (e) { throw new Bail(2, `Explicit --playwright path could not be loaded: ${resolved} (${e.message})`); }
    }
    const base = cwd || process.cwd();
    const tried = [];
    for (const mod of ['playwright', 'playwright-core']) {
        try {
            const p = require.resolve(mod, { paths: [base] });
            return require(p);
        } catch (e) { tried.push(`${mod} (from ${base})`); }
    }
    throw new Bail(2, `Playwright module not found (tried: ${tried.join(', ')}). Pass --playwright <path>.`);
}

async function captureStateSnapshot(page, canvasSelector) {
    const domInfo = await page.evaluate(() => {
        const dlg = document.querySelector('dialog[open]');
        const ls = {};
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                ls[k] = localStorage.getItem(k);
            }
        } catch (e) { /* ignored */ }
        const text = (document.body ? document.body.innerText : '').slice(0, 6000);
        const vis = [...document.querySelectorAll('button, dialog[open], [role="status"], [role="alert"], [aria-pressed]')]
            .filter((el) => !el.hidden && !el.closest('[inert]') && el.offsetParent !== null)
            .map((el) => `${el.tagName}:${el.id || (typeof el.className === 'string' ? el.className : '')}:${el.getAttribute('aria-pressed') || ''}`)
            .join('|');
        return { url: location.href, dialogOpen: Boolean(dlg), domSig: `${text}::${vis}`, storageSig: JSON.stringify(ls) };
    });
    let canvasHash = '';
    if (typeof page.locator === 'function') {
        try {
            const cv = page.locator(canvasSelector || 'canvas:visible').first();
            if (await cv.count()) {
                const buf = await cv.screenshot({ timeout: 2000 });
                if (buf && buf.length) canvasHash = sha12(buf);
            }
        } catch (e) { /* canvas absent or detached */ }
    }
    return {
        url: domInfo.url,
        dialogOpen: domInfo.dialogOpen,
        domHash: sha12(domInfo.domSig),
        storageHash: sha12(domInfo.storageSig),
        canvasHash,
    };
}

async function runDomQualityProbes(page, vp, probeCfg) {
    return page.evaluate(({ vw, overlaySelectors, headingSelectors, minTapPx }) => {
        const activeDialog = document.querySelector('dialog[open]');
        const root = activeDialog || document;
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const smallTaps = [];
        let buttonsScanned = 0;
        if (vw <= 767) {
            const interactive = [...root.querySelectorAll('button, a[href], [role="button"], input, select')];
            for (const el of interactive) {
                if (el.hidden || el.disabled || el.closest('[inert]') || (!activeDialog && el.closest('dialog:not([open])'))) continue;
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden' || st.pointerEvents === 'none') continue;
                const r = el.getBoundingClientRect();
                if (r.width === 0 || r.height === 0) continue;
                if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;
                buttonsScanned++;
                if (r.width < minTapPx || r.height < minTapPx) {
                    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.') : '';
                    smallTaps.push({
                        sel: el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ''}`,
                        text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 40),
                        w: Math.round(r.width),
                        h: Math.round(r.height),
                    });
                }
            }
        }
        const overlays = [];
        let overlaysScanned = 0;
        for (const sel of overlaySelectors) {
            for (const el of root.querySelectorAll(sel)) {
                if (el.hidden || el.closest('[inert]') || (!activeDialog && el.closest('dialog:not([open])'))) continue;
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
                const r = el.getBoundingClientRect();
                if (r.width > 4 && r.height > 4) {
                    overlaysScanned++;
                    overlays.push({ sel, label: `${sel}:${(el.innerText || '').trim().slice(0, 24)}`, x: r.left, y: r.top, w: r.width, h: r.height });
                }
            }
        }
        const wrapSamples = [];
        let headingsScanned = 0;
        for (const sel of headingSelectors) {
            for (const el of root.querySelectorAll(sel)) {
                if (el.hidden || el.closest('[inert]') || (!activeDialog && el.closest('dialog:not([open])'))) continue;
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const txt = (el.innerText || '').trim();
                if (!txt || txt.includes('\n')) continue;
                headingsScanned++;
                const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                const range = document.createRange();
                const lines = [];
                let curTop = null;
                let curLine = '';
                let node;
                while ((node = walker.nextNode())) {
                    const s = node.textContent || '';
                    let m;
                    const re = /\S+/g;
                    while ((m = re.exec(s))) {
                        range.setStart(node, m.index);
                        range.setEnd(node, m.index + m[0].length);
                        const rect = range.getBoundingClientRect();
                        if (curTop === null || Math.abs(rect.top - curTop) <= 4) {
                            curTop = curTop === null ? rect.top : curTop;
                            curLine = curLine ? `${curLine} ${m[0]}` : m[0];
                        } else {
                            lines.push(curLine);
                            curTop = rect.top;
                            curLine = m[0];
                        }
                    }
                }
                if (curLine) lines.push(curLine);
                if (lines.length >= 2) wrapSamples.push({ sel, text: txt.slice(0, 60), lines });
            }
        }
        return { overflow, smallTaps, overlays, wrapSamples, buttonsScanned, overlaysScanned, headingsScanned };
    }, {
        vw: vp.width,
        overlaySelectors: probeCfg.overlaySelectors || ['[role="status"]', '[role="alert"]', '[role="banner"]', '[aria-live]'],
        headingSelectors: probeCfg.headingSelectors || ['h1', 'h2', 'h3', 'dialog[open] h1', 'dialog[open] h2', 'nav button'],
        minTapPx: 44,
    });
}

async function runChaosPass(page, vp, chaosCfg, findings, ignoreErrorPatterns) {
    const seed = Number(chaosCfg.seed || 20261231);
    const steps = Math.max(1, Math.min(80, Number(chaosCfg.steps || 18)));
    const rng = mulberry32(seed);
    const keys = chaosCfg.keys || ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Escape', 'Space'];
    let actions = 0;
    for (let i = 0; i < steps; i++) {
        const roll = rng();
        try {
            if (roll < 0.45) {
                const cv = page.locator(chaosCfg.canvasSelector || 'canvas:visible').first();
                if (await cv.count()) {
                    const box = await cv.boundingBox();
                    if (box && box.width > 20 && box.height > 20) {
                        const x = box.x + Math.round((0.15 + rng() * 0.7) * box.width);
                        const y = box.y + Math.round((0.2 + rng() * 0.6) * box.height);
                        await page.mouse.click(x, y);
                        actions++;
                    }
                }
            } else if (roll < 0.8) {
                const k = keys[Math.floor(rng() * keys.length)];
                await page.keyboard.press(k);
                actions++;
            } else {
                await page.waitForTimeout(80);
                actions++;
            }
        } catch (e) {
            const msg = String((e && e.message) || e);
            if (!ignoreErrorPatterns.some((re) => re.test(msg))) {
                findings.push({
                    rule: 'CHAOS-CRASH',
                    kind: 'mechanical',
                    severity: 'P0',
                    viewport: vp.key,
                    journey: 'chaos',
                    target: `seed:${seed}#${i}`,
                    detail: `Chaos step ${i} threw: ${msg.slice(0, 140)}`,
                });
            }
        }
    }
    return { seed, actions };
}

async function evalInvariant(page, inv, vpKey, journeyName, population, findings) {
    population.invariantsChecked++;
    population.checksRun++;
    try {
        const ok = await page.evaluate(`Boolean(${inv.expr})`);
        if (!ok) {
            findings.push({ rule: 'INVARIANT-VIOLATION', kind: 'mechanical', severity: 'P0', viewport: vpKey, journey: journeyName, target: inv.name, detail: inv.message || `Invariant returned false: ${inv.expr}` });
        }
    } catch (e) {
        findings.push({ rule: 'INVARIANT-VIOLATION', kind: 'mechanical', severity: 'P0', viewport: vpKey, journey: journeyName, target: inv.name, detail: `Invariant evaluation threw: ${String((e && e.message) || e).slice(0, 140)}` });
    }
}

async function runPlaytest(args) {
    if (!args.base) throw new Bail(2, 'Missing required --base <http://127.0.0.1:PORT>.');
    if (!isLocalBase(args.base)) throw new Bail(2, `Refused non-local --base "${args.base}". Only localhost/127.0.0.1/[::1]/*.localhost/*.test are allowed.`);
    if (!args.plan) throw new Bail(2, 'Missing required --plan <plan.json>.');
    if (!args.out) throw new Bail(2, 'Missing required --out <output-dir>.');
    if (args.chaos !== undefined && args.chaos !== true) {
        if (!/^\d+$/.test(String(args.chaos))) throw new Bail(2, `Invalid --chaos value "${args.chaos}" (expected non-negative integer).`);
    }

    const plan = parsePlan(args.plan);
    const targetUrl = new URL(plan.route, args.base).toString();
    if (!isLocalBase(targetUrl)) throw new Bail(2, `Refused non-local resolved route "${targetUrl}".`);
    const { data: rubric } = loadRubric(args.rubric);
    const viewports = parseViewports(args.widths || (Array.isArray(plan.viewports) ? plan.viewports.join(',') : ''));
    const outDir = path.resolve(args.out);
    fs.mkdirSync(outDir, { recursive: true });

    const pw = resolvePlaywright(args.playwright, process.cwd());
    const ignoreErrorPatterns = (plan.ignoreConsoleErrors || []).map((p) => new RegExp(p, 'i'));
    const findings = [];
    const screenshots = [];
    const journeyTelemetry = [];
    const population = {
        viewports: viewports.length,
        journeys: 0,
        checksRun: 0,
        deadClicksTested: 0,
        timersChecked: 0,
        invariantsChecked: 0,
        buttonsScanned: 0,
        overlaysScanned: 0,
        headingsScanned: 0,
        chaosActions: 0,
        screenshotsCaptured: 0,
    };

    const browser = await pw.chromium.launch({ headless: true });
    try {
        for (const vp of viewports) {
            const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 1 });
            const page = await ctx.newPage();
            const runtimeErrors = [];
            page.on('pageerror', (e) => runtimeErrors.push(`pageerror: ${e.message}`));
            page.on('console', (m) => {
                if (m.type() === 'error') {
                    const txt = m.text();
                    const locUrl = (m.location && m.location() && m.location().url) || '';
                    const combined = locUrl ? `${txt} (${locUrl})` : txt;
                    if (!ignoreErrorPatterns.some((re) => re.test(combined))) runtimeErrors.push(`console: ${combined}`);
                }
            });

            if (plan.seedStorage && typeof plan.seedStorage === 'object') {
                await page.addInitScript((entries) => {
                    for (const [k, v] of Object.entries(entries)) {
                        localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
                    }
                }, plan.seedStorage);
            }

            await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
            if (plan.readySelector) await page.waitForSelector(plan.readySelector, { timeout: 10000 });
            await page.waitForTimeout(350);

            for (const j of plan.journeys) {
                population.journeys++;
                let manualClicks = 0;
                for (const step of j.steps || []) {
                    if (CHECK_ACTIONS.has(step.action)) population.checksRun++;
                    if (step.action === 'click') {
                        manualClicks++;
                        const target = step.selector + (step.hasText ? `[${step.hasText}]` : '');
                        const loc = step.hasText ? page.locator(step.selector, { hasText: new RegExp(step.hasText, 'i') }).first() : page.locator(step.selector).first();
                        try {
                            if (step.checkDeadClick) {
                                population.deadClicksTested++;
                                const before = await captureStateSnapshot(page, plan.canvasSelector);
                                await loc.click({ timeout: 5000 });
                                await page.waitForTimeout(step.waitMs || 350);
                                const after = await captureStateSnapshot(page, plan.canvasSelector);
                                if (detectDeadClick(before, after).dead) {
                                    findings.push({ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0', viewport: vp.key, journey: j.name, target, detail: 'Click produced zero DOM, storage, dialog, URL, or canvas change.' });
                                }
                            } else {
                                await loc.click({ timeout: 5000 });
                                if (step.waitMs) await page.waitForTimeout(step.waitMs);
                            }
                        } catch (e) {
                            findings.push({ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0', viewport: vp.key, journey: j.name, target, detail: `Click failed or was intercepted: ${String((e && e.message) || e).split('\n')[0].slice(0, 140)}` });
                        }
                    } else if (step.action === 'canvasClick') {
                        manualClicks++;
                        const cv = page.locator(step.selector || plan.canvasSelector || 'canvas:visible').first();
                        const box = await cv.boundingBox();
                        if (!box) {
                            findings.push({ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0', viewport: vp.key, journey: j.name, target: step.selector || 'canvas', detail: 'Canvas missing or 0-sized.' });
                            continue;
                        }
                        const rx = box.x + Math.round((step.rx != null ? step.rx : 0.5) * box.width);
                        const ry = box.y + Math.round((step.ry != null ? step.ry : 0.5) * box.height);
                        const before = step.checkDeadClick ? await captureStateSnapshot(page, step.selector || plan.canvasSelector) : null;
                        await page.mouse.click(rx, ry);
                        await page.waitForTimeout(step.waitMs || 350);
                        if (step.checkDeadClick) {
                            population.deadClicksTested++;
                            const after = await captureStateSnapshot(page, step.selector || plan.canvasSelector);
                            if (detectDeadClick(before, after).dead) {
                                findings.push({ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0', viewport: vp.key, journey: j.name, target: `canvas(${step.rx},${step.ry})`, detail: 'Canvas click produced zero observable state or pixel change.' });
                            }
                        }
                    } else if (step.action === 'press') {
                        await page.keyboard.press(step.key || 'Escape');
                        await page.waitForTimeout(step.waitMs || 250);
                    } else if (step.action === 'wait') {
                        await page.waitForTimeout(step.ms || 300);
                    } else if (step.action === 'assertVisible') {
                        const ok = await page.locator(step.selector).first().isVisible().catch(() => false);
                        if (!ok) {
                            findings.push({ rule: step.rule || 'COLD-START-WALL', kind: 'mechanical', severity: 'P1', viewport: vp.key, journey: j.name, target: step.selector, detail: step.message || `Expected visible element: ${step.selector}` });
                        }
                    } else if (step.action === 'assertHidden') {
                        const vis = await page.locator(step.selector).first().isVisible().catch(() => false);
                        if (vis) {
                            findings.push({ rule: step.rule || 'ORPHAN-OVERLAY', kind: 'mechanical', severity: 'P1', viewport: vp.key, journey: j.name, target: step.selector, detail: step.message || `Element remained visible when it should be hidden: ${step.selector}` });
                        }
                    } else if (step.action === 'assertText') {
                        const txt = await page.locator(step.selector).first().innerText({ timeout: 3000 }).catch(() => '');
                        if (!new RegExp(step.pattern, 'i').test(txt)) {
                            findings.push({ rule: step.rule || 'COLD-START-WALL', kind: 'mechanical', severity: 'P1', viewport: vp.key, journey: j.name, target: step.selector, detail: `Expected /${step.pattern}/i, got "${txt.replace(/\s+/g, ' ').trim().slice(0, 80)}"` });
                        }
                    } else if (step.action === 'checkTimer') {
                        population.timersChecked++;
                        const loc = page.locator(step.selector).first();
                        const t0 = (await loc.innerText({ timeout: 3000 }).catch(() => '')).trim();
                        await page.waitForTimeout(step.waitMs || 1300);
                        const t1 = (await loc.innerText({ timeout: 3000 }).catch(() => '')).trim();
                        if (!t0 || t0 === t1) {
                            findings.push({ rule: 'TIMER-STALL', kind: 'mechanical', severity: 'P0', viewport: vp.key, journey: j.name, target: step.selector, detail: `Timer did not tick over ${step.waitMs || 1300}ms (stayed "${t0}").` });
                        }
                    } else if (step.action === 'probeDom') {
                        const dom = await runDomQualityProbes(page, vp, plan.probes || {});
                        population.buttonsScanned += dom.buttonsScanned || 0;
                        population.overlaysScanned += dom.overlaysScanned || 0;
                        population.headingsScanned += dom.headingsScanned || 0;
                        if (dom.overflow) {
                            findings.push({ rule: 'OVERFLOW', kind: 'mechanical', severity: 'P1', viewport: vp.key, journey: j.name, target: 'document', detail: `Horizontal overflow detected at ${vp.key}.` });
                        }
                        for (const st of dom.smallTaps) {
                            findings.push({ rule: 'TAP-TARGET', kind: 'mechanical', severity: 'P1', viewport: vp.key, journey: j.name, target: st.sel, detail: `Control "${st.text}" is ${st.w}x${st.h}px (<44px).` });
                        }
                        for (const col of detectOverlayCollisions(dom.overlays, 2)) {
                            findings.push({ rule: 'OVERLAY-COLLISION', kind: 'mechanical', severity: col.severity, viewport: vp.key, journey: j.name, target: col.pair.join(' vs '), detail: `Floating elements overlap (${col.overlapX}x${col.overlapY}px).` });
                        }
                        for (const wr of detectOrphanWraps(dom.wrapSamples, 2)) {
                            findings.push({ rule: 'ORPHAN-WRAP', kind: 'mechanical', severity: 'P2', viewport: vp.key, journey: j.name, target: wr.sel, detail: `"${wr.text}" strands "${wr.lastLine}" on line ${wr.lineCount}.` });
                        }
                    } else if (step.action === 'screenshot') {
                        const fname = `${vp.key}-${step.name || `${j.name}-${population.screenshotsCaptured}`}.png`.replace(/[^a-zA-Z0-9._-]/g, '-');
                        const fpath = path.join(outDir, fname);
                        await page.screenshot({ path: fpath });
                        population.screenshotsCaptured++;
                        screenshots.push({ viewport: vp.key, journey: j.name, name: step.name || fname, file: fname, path: fpath });
                    }
                }
                journeyTelemetry.push({ name: `${vp.key}:${j.name}`, manualClicks, budgetMaxClicks: j.budgetMaxClicks });
            }

            for (const inv of plan.invariants || []) await evalInvariant(page, inv, vp.key, 'invariants', population, findings);

            const chaosSteps = args.chaos !== undefined && args.chaos !== true ? Number(args.chaos) : (plan.chaos && plan.chaos.steps ? Number(plan.chaos.steps) : 0);
            if (chaosSteps > 0) {
                const chaosRes = await runChaosPass(page, vp, Object.assign({ canvasSelector: plan.canvasSelector }, plan.chaos, { steps: chaosSteps }), findings, ignoreErrorPatterns);
                population.chaosActions += chaosRes.actions;
                for (const inv of plan.invariants || []) await evalInvariant(page, inv, vp.key, 'chaos-invariants', population, findings);
            }

            for (const err of runtimeErrors) {
                findings.push({ rule: 'CHAOS-CRASH', kind: 'mechanical', severity: 'P0', viewport: vp.key, journey: 'runtime', target: vp.key, detail: err });
            }
            await ctx.close();
        }
    } finally {
        await browser.close();
    }

    for (const fat of detectClickFatigue(journeyTelemetry, 3)) {
        findings.push({ rule: 'CLICK-FATIGUE', kind: 'friction', severity: 'P1', viewport: fat.journey.split(':')[0], journey: fat.journey, target: 'click-budget', detail: fat.detail });
    }

    if (population.checksRun === 0) throw new Bail(2, 'Zero checks executed; refusing empty pass.');

    findings.sort((a, b) => (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0));
    const report = {
        version: 1,
        ranAt: new Date().toISOString(),
        plan: plan.name || path.basename(args.plan),
        base: args.base,
        route: plan.route,
        rubricVersion: rubric.version,
        rubricRulesCount: rubric.rules.length,
        population,
        journeyTelemetry,
        screenshots,
        findings,
        summary: summarizeFindings(findings),
    };

    writeAtomic(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    writeAtomic(path.join(outDir, 'summary.md'), renderSummaryMd(report));
    writeVisionPack(outDir, report, rubric);

    console.log(`qa-playtest: ${report.plan} | viewports=${population.viewports} journeys=${population.journeys} checks=${population.checksRun} deadClicksTested=${population.deadClicksTested} timers=${population.timersChecked} invariants=${population.invariantsChecked} buttonsScanned=${population.buttonsScanned} overlaysScanned=${population.overlaysScanned} headingsScanned=${population.headingsScanned} chaosActions=${population.chaosActions} shots=${population.screenshotsCaptured}`);
    console.log(`findings: total=${report.summary.total} mechanical=${report.summary.mechanical} friction=${report.summary.friction} advisory=${report.summary.advisory} (P0=${report.summary.bySeverity.P0} P1=${report.summary.bySeverity.P1} P2=${report.summary.bySeverity.P2})`);
    for (const f of findings.slice(0, 15)) {
        console.log(`  [${f.severity}] ${f.rule} (${f.viewport} / ${f.journey}) ${f.target}: ${f.detail}`);
    }
    if (args.strict && (report.summary.mechanical + report.summary.friction > 0 || report.summary.bySeverity.P0 > 0)) {
        process.exitCode = 1;
    }
    return report;
}

function writeVisionPack(outDir, report, rubric) {
    const visionRules = (rubric.rules || []).filter((r) => r.kind === 'vision' || r.id === 'ORPHAN-WRAP' || r.id === 'OVERLAY-COLLISION');
    const pack = {
        plan: report.plan,
        outDir,
        rubricRules: visionRules,
        screenshots: (report.screenshots || []).map((s) => ({
            viewport: s.viewport,
            journey: s.journey,
            name: s.name,
            path: s.path,
            measuredFindings: (report.findings || []).filter((f) => f.viewport === s.viewport && f.journey === s.journey).map((f) => `${f.rule}: ${f.detail}`),
        })),
    };
    writeAtomic(path.join(outDir, 'vision-pack.json'), JSON.stringify(pack, null, 2) + '\n');
    return pack;
}

function renderSummaryMd(report) {
    const p = report.population;
    const s = report.summary;
    const lines = [
        `# QA Playtest Report: ${report.plan}`,
        '',
        `- **Ran at:** ${report.ranAt}`,
        `- **Route:** \`${report.route}\` on \`${report.base}\``,
        `- **Population:** ${p.viewports} viewport(s), ${p.journeys} journey(s), ${p.checksRun} check(s), ${p.deadClicksTested} dead-click probe(s), ${p.timersChecked} timer probe(s), ${p.invariantsChecked} invariant(s), ${p.chaosActions} chaos action(s), ${p.screenshotsCaptured} screenshot(s)`,
        `- **Findings:** ${s.total} total (${s.mechanical} mechanical, ${s.friction} friction, ${s.advisory} advisory; P0=${s.bySeverity.P0}, P1=${s.bySeverity.P1}, P2=${s.bySeverity.P2})`,
        '',
    ];
    if (!report.findings.length) {
        lines.push(`No defects detected across ${p.checksRun} executed checks.`);
    } else {
        lines.push('## Findings', '');
        for (const f of report.findings) {
            lines.push(`- **[${f.severity}] \`${f.rule}\`** (${f.viewport} / ${f.journey}) \`${f.target}\`: ${f.detail}`);
        }
    }
    return lines.join('\n') + '\n';
}

// ================================================================ Selftest (known-positive + clean controls)

function runSelftest() {
    const checks = [];
    const assert = (name, cond, detail) => {
        checks.push({ name, ok: Boolean(cond), detail: detail || '' });
        if (!cond) throw new Bail(1, `selftest failed: ${name}${detail ? ` (${detail})` : ''}`);
    };

    // 1. Local URL guard
    assert('local-url-allows-loopback', isLocalBase('http://127.0.0.1:4321'));
    assert('local-url-blocks-prod', !isLocalBase('https://example.com'));

    // 2. Dead-click detector (planted defect + clean control)
    const snapA = { url: 'http://127.0.0.1/', dialogOpen: false, domHash: 'aaa', storageHash: 'bbb', canvasHash: 'ccc' };
    const snapSame = Object.assign({}, snapA);
    const snapCanvasMoved = Object.assign({}, snapA, { canvasHash: 'ddd' });
    assert('dead-click-fires-on-inert', detectDeadClick(snapA, snapSame).dead === true);
    assert('dead-click-passes-on-canvas-delta', detectDeadClick(snapA, snapCanvasMoved).dead === false);

    // 3. Overlay collision detector (planted overlap + clean clearance)
    const overlap = detectOverlayCollisions([
        { sel: '[role="banner"]', x: 16, y: 66, w: 358, h: 72 },
        { sel: '[role="status"]', x: 16, y: 128, w: 358, h: 60 },
    ], 2);
    const cleanGap = detectOverlayCollisions([
        { sel: '[role="banner"]', x: 16, y: 66, w: 358, h: 58 },
        { sel: '[role="status"]', x: 16, y: 132, w: 358, h: 60 },
    ], 2);
    assert('overlay-collision-fires-on-overlap', overlap.length === 1 && overlap[0].severity === 'P1');
    assert('overlay-collision-passes-on-gap', cleanGap.length === 0);

    // 4. Orphan wrap detector (planted single-char trailing line + clean single line)
    const orphanHit = detectOrphanWraps([{ sel: 'h2', text: 'Section Title A', lines: ['Section Title', 'A'] }], 2);
    const orphanClean = detectOrphanWraps([{ sel: 'h2', text: 'Section A', lines: ['Section A'] }], 2);
    assert('orphan-wrap-fires-on-single-letter', orphanHit.length === 1 && orphanHit[0].lastLine === 'A');
    assert('orphan-wrap-passes-on-single-line', orphanClean.length === 0);

    // 5. Click-fatigue detector
    assert('click-fatigue-fires-over-budget', detectClickFatigue([{ name: 'loop', manualClicks: 8, budgetMaxClicks: 3 }]).length === 1);
    assert('click-fatigue-passes-within-budget', detectClickFatigue([{ name: 'loop', manualClicks: 1, budgetMaxClicks: 3 }]).length === 0);

    // 6. Compare ratchet (IMPROVED vs REGRESSED on new bug, multiplicity jump, or coverage drop)
    const beforeR = { population: { checksRun: 10, viewports: 2, chaosActions: 10 }, findings: [{ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0', viewport: '390x844', journey: 'j1', target: '#cta', detail: 'dead' }] };
    const afterGood = { population: { checksRun: 10, viewports: 2, chaosActions: 10 }, findings: [] };
    const afterBad = { population: { checksRun: 10, viewports: 2, chaosActions: 10 }, findings: [{ rule: 'OVERFLOW', kind: 'mechanical', severity: 'P1', viewport: '360x800', journey: 'j1', target: 'doc', detail: 'overflow' }] };
    const afterMoreCrashes = {
        population: { checksRun: 10, viewports: 2, chaosActions: 10 },
        findings: [beforeR.findings[0], beforeR.findings[0]],
    };
    const afterLessChaos = { population: { checksRun: 10, viewports: 2, chaosActions: 0 }, findings: [] };
    assert('compare-improved', compareReports(beforeR, afterGood).verdict === 'IMPROVED');
    assert('compare-regressed-on-new-bug', compareReports(beforeR, afterBad).verdict === 'REGRESSED');
    assert('compare-regressed-on-multiplicity', compareReports(beforeR, afterMoreCrashes).verdict === 'REGRESSED');
    assert('compare-regressed-on-coverage-drop', compareReports(beforeR, afterLessChaos).verdict === 'REGRESSED');

    // 7. Vision merge dedupes measured findings, respects per-rule minConfidence, and stays idempotent on re-run
    const rub = loadRubric().data;
    const baseReport = { findings: [{ rule: 'ORPHAN-WRAP', kind: 'mechanical', severity: 'P2', viewport: '390x844', target: 'h2', detail: 'wrap' }] };
    const vInput = [
        { viewport: '390x844', rule: 'ORPHAN-WRAP', sel: 'h2', confidence: 0.9, observation: 'dup' },
        { viewport: '390x844', rule: 'CANVAS-EDGE-CLIP', sel: '#canvas', confidence: 0.85, severity: 'P1', observation: 'Sprite clipped at y=0.' },
        { viewport: '390x844', rule: 'CANVAS-EDGE-CLIP', sel: '#canvas', confidence: 0.85, severity: 'P1', observation: 'Duplicate inside batch.' },
        { viewport: '390x844', rule: 'CANVAS-EDGE-CLIP', sel: '#canvas2', confidence: 0.5, observation: 'Below 0.55 rule threshold.' },
    ];
    const m1 = mergeVisionFindings(baseReport, vInput, rub.rules);
    assert('vision-merge-dedup-and-threshold', m1.visionMeta.merged === 1 && m1.visionMeta.droppedDupes === 2 && m1.visionMeta.droppedLowConf === 1);
    const m2 = mergeVisionFindings(m1, vInput, rub.rules);
    assert('vision-merge-idempotent', m2.visionMeta.merged === 1 && m2.findings.filter((f) => f.kind === 'vision').length === 1);

    // 8. Rubric loads real rules on disk including vision rules
    assert('rubric-populated', rub.rules.length >= 12);

    console.log(`qa-playtest selftest PASS (${checks.length} of ${checks.length} checks verified, ${rub.rules.length} rubric rules loaded)`);
    return { ok: true, count: checks.length, rubricRules: rub.rules.length };
}

function printHelp() {
    console.log([
        'Usage: node qa-playtest.js <command> [options]',
        '  run --base <local-url> --plan <plan.json> --out <dir> [--widths 360x800,390x844,1920x1080] [--playwright <path>] [--chaos N] [--strict]',
        '  vision-pack <out-dir> [--rubric <path>]',
        '  vision-merge <out-dir> --vision <findings.json> [--rubric <path>]',
        '  compare <before-dir> <after-dir>',
        '  rubric-list [--rubric <path>]',
        '  rubric-add --id <ID> --kind <mechanical|vision|friction> --severity <P0|P1|P2> --description <text> [--source <text>] [--rubric <path>]',
        '  --selftest',
    ].join('\n'));
}

async function main(argv = process.argv.slice(2)) {
    const args = parseArgs(argv);
    const cmd = args._[0];
    if (args.help || args.h || (!cmd && !args.selftest)) {
        printHelp();
        return;
    }
    if (args.selftest) {
        runSelftest();
        return;
    }
    if (cmd === 'run') {
        await runPlaytest(args);
        return;
    }
    if (cmd === 'rubric-list') {
        const { path: fp, data } = loadRubric(args.rubric);
        console.log(`Owner-Eyes Rubric (${data.rules.length} rules, ${fp}):`);
        for (const r of data.rules) console.log(`  [${r.severity}/${r.kind}] ${r.id}: ${r.description}`);
        return;
    }
    if (cmd === 'rubric-add') {
        const res = addRubricRule(args.rubric, args);
        console.log(`Added ${res.rule.id} (${res.rule.severity}/${res.rule.kind}) -> ${res.total} total rules in ${res.path}`);
        return;
    }
    if (cmd === 'vision-pack') {
        const dir = args._[1];
        if (!dir) throw new Bail(2, 'vision-pack requires <out-dir>.');
        const rep = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
        const { data: rub } = loadRubric(args.rubric);
        const pack = writeVisionPack(path.resolve(dir), rep, rub);
        console.log(`vision-pack: ${pack.screenshots.length} screenshot(s), ${pack.rubricRules.length} vision rule(s) -> ${path.join(path.resolve(dir), 'vision-pack.json')}`);
        return;
    }
    if (cmd === 'vision-merge') {
        const dir = args._[1];
        if (!dir || !args.vision) throw new Bail(2, 'vision-merge requires <out-dir> --vision <findings.json>.');
        const repPath = path.join(path.resolve(dir), 'report.json');
        const rep = JSON.parse(fs.readFileSync(repPath, 'utf8'));
        const vList = JSON.parse(fs.readFileSync(path.resolve(args.vision), 'utf8'));
        const { data: rub } = loadRubric(args.rubric);
        mergeVisionFindings(rep, vList, rub.rules);
        writeAtomic(repPath, JSON.stringify(rep, null, 2) + '\n');
        writeAtomic(path.join(path.resolve(dir), 'summary.md'), renderSummaryMd(rep));
        console.log(`vision-merge: merged=${rep.visionMeta.merged} droppedDupes=${rep.visionMeta.droppedDupes} droppedLowConf=${rep.visionMeta.droppedLowConf}`);
        return;
    }
    if (cmd === 'compare') {
        const bDir = args._[1];
        const aDir = args._[2];
        if (!bDir || !aDir) throw new Bail(2, 'compare requires <before-dir> <after-dir>.');
        const bRep = JSON.parse(fs.readFileSync(path.join(path.resolve(bDir), 'report.json'), 'utf8'));
        const aRep = JSON.parse(fs.readFileSync(path.join(path.resolve(aDir), 'report.json'), 'utf8'));
        const cmp = compareReports(bRep, aRep);
        console.log(`compare: ${cmp.verdict} | mechanical ${cmp.beforeMechanical} -> ${cmp.afterMechanical} | checks ${cmp.beforeChecks} -> ${cmp.afterChecks} | resolved=${cmp.resolved.length} introduced=${cmp.introduced.length}`);
        if (cmp.verdict === 'REGRESSED') process.exitCode = 1;
        return;
    }
    throw new Bail(2, `Unknown command "${cmd}". Run --help for usage.`);
}

if (require.main === module) {
    main().catch((e) => {
        const code = e && typeof e.exitCode === 'number' ? e.exitCode : 2;
        console.error(`qa-playtest error: ${e && e.message ? e.message : e}`);
        process.exitCode = code;
    });
}

module.exports = {
    DEFAULT_RUBRIC,
    VALID_ACTIONS,
    writeAtomic,
    parseArgs,
    isLocalBase,
    parseViewports,
    mulberry32,
    sha12,
    loadRubric,
    addRubricRule,
    detectDeadClick,
    detectOverlayCollisions,
    detectOrphanWraps,
    detectClickFatigue,
    parsePlan,
    summarizeFindings,
    compareReports,
    mergeVisionFindings,
    resolvePlaywright,
    captureStateSnapshot,
    runDomQualityProbes,
    runChaosPass,
    evalInvariant,
    renderSummaryMd,
    runSelftest,
    main,
};
