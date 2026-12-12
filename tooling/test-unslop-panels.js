#!/usr/bin/env node
'use strict';
// Suite for the panel rules: panel-slop.js (the in-page harvest and the
// judge), its CRUSHED-TEXT, UNDERFILLED and NATIVE-SCROLLBAR verdicts inside
// layout-checks.js analyse(), and the panel population the sweep prints.
//
// WHAT IT RUNS AGAINST. Twelve panel records in
// tooling/fixtures/layout/panels/records, captured from a REAL browser by
// `node tooling/capture-component-fixtures.js --panels --playwright <dir>`,
// through the sweep's own capture(). Each is joined to a committed component
// snapshot of the same width, so analyse() judges real geometry end to end.
//
//   clean           a floating chat done right (full-width column, thin
//                   scrollbar), a menu with a badge, chips, icon buttons, a
//                   bounded 6-digit code input and a centred narrow form
//   defect-chat     the reported chat panel rebuilt from its own CSS: a
//                   two-track grid keyed to the viewport inside a 440px panel,
//                   the second track hidden, and a global 10px
//                   ::-webkit-scrollbar rule. From 1024px the column fills 56%
//                   and the reply box is squeezed; below it only the bar shows.
//   defect-crushed  a reply row whose textarea is squeezed by four buttons,
//                   and a label squeezed into a 44px column
//   scrollbars      five scrolling panels, one scrollbar style each
//   evasions        twelve shapes that once slipped past these rules: a bar in
//                   rem, one hidden only for old Chrome, page-wide @media print
//                   and @supports rules, calc(), var() and nested widths, a
//                   clipped overflow beside a narrow list, rich prose, crushed
//                   text beside a button or a block svg, a textarea bar in rem,
//                   a bar from an @import, and a false @container rule
//   none            no panel: a fixed header and squeezed page text
//
// The expected outcomes below are literals written from the pages, not
// derived from the judge, so weakening the judge cannot weaken them. Every
// exemption is watched firing on a record mutated from a real one.
//
// With UNSLOP_PLAYWRIGHT=<dir of a playwright package> the live leg
// re-captures every page and requires the same verdicts.
//
// Run: node tooling/test-unslop-panels.js

const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'plugins', 'autodev-core', 'scripts');
const CHECKS = require(path.join(SCRIPTS, 'layout-checks.js'));
const SWEEP = require(path.join(SCRIPTS, 'unslop-sweep.js'));
const SWEEP_CLI = path.join(SCRIPTS, 'unslop-sweep.js');
const PANEL_FILE = path.join(SCRIPTS, 'panel-slop.js');
const DIR = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'panels');
const RECORDS = path.join(DIR, 'records');
const SNAPS = path.join(ROOT, 'tooling', 'fixtures', 'layout', 'components', 'snapshots');

let passed = 0;
const failures = [];
function check(name, cond, detail) {
    if (cond) { passed++; return; }
    failures.push(name + (detail !== undefined ? '\n      -> ' + JSON.stringify(detail).slice(0, 700) : ''));
}
function section(name, fn) {
    try { fn(); } catch (e) { failures.push(`${name}: threw ${String((e && e.message) || e).split(/\r?\n/)[0]}`); }
}

// Loaded defensively: on a tree without the rules, every assertion fails by
// name instead of the suite dying on a require.
let PANELS = null;
try { PANELS = require(PANEL_FILE); } catch (e) { PANELS = null; }
check('panel-slop.js loads', !!PANELS);

const PAGES = ['clean', 'defect-chat', 'defect-crushed', 'scrollbars', 'evasions', 'none'];
const WIDTHS = [390, 1280];
// Each page's findings per width, as "CODE selector-tail". Written from the
// pages. The selector tail is the last step of the finding's selector.
const EXPECT = {
    clean: { 390: { found: 3, hits: [] }, 1280: { found: 3, hits: [] } },
    'defect-chat': {
        390: { found: 1, hits: ['NATIVE-SCROLLBAR div.log'] },
        1280: { found: 1, hits: ['CRUSHED-TEXT textarea[aria-label="Chat message"]', 'NATIVE-SCROLLBAR div.log', 'NATIVE-SCROLLBAR textarea[aria-label="Chat message"]', 'UNDERFILLED div.conv'] },
    },
    'defect-crushed': {
        390: { found: 1, hits: ['CRUSHED-TEXT b', 'CRUSHED-TEXT textarea[aria-label="Chat message"]'] },
        1280: { found: 1, hits: ['CRUSHED-TEXT b', 'CRUSHED-TEXT textarea[aria-label="Chat message"]'] },
    },
    scrollbars: {
        390: { found: 5, hits: ['NATIVE-SCROLLBAR section#a', 'NATIVE-SCROLLBAR section#c'] },
        1280: { found: 5, hits: ['NATIVE-SCROLLBAR section#a', 'NATIVE-SCROLLBAR section#c'] },
    },
    // From the page's own comments: rem 16px, both 15px, plain 15px, var
    // 12px, the textarea 16px and cq 15px are thick; calc and nest are 6px and
    // imp 4px; the list is underfilled; both mixed spans are crushed; the
    // prose and the thin log are fine.
    evasions: {
        390: { found: 12, hits: ['CRUSHED-TEXT span', 'CRUSHED-TEXT span', 'NATIVE-SCROLLBAR section#both', 'NATIVE-SCROLLBAR section#cq', 'NATIVE-SCROLLBAR section#plain', 'NATIVE-SCROLLBAR section#rem', 'NATIVE-SCROLLBAR section#var', 'NATIVE-SCROLLBAR textarea[aria-label="reply"]', 'UNDERFILLED ul.narrow'] },
        1280: { found: 12, hits: ['CRUSHED-TEXT span', 'CRUSHED-TEXT span', 'NATIVE-SCROLLBAR section#both', 'NATIVE-SCROLLBAR section#cq', 'NATIVE-SCROLLBAR section#plain', 'NATIVE-SCROLLBAR section#rem', 'NATIVE-SCROLLBAR section#var', 'NATIVE-SCROLLBAR textarea[aria-label="reply"]', 'UNDERFILLED ul.narrow'] },
    },
    none: { 390: { found: 0, hits: [] }, 1280: { found: 0, hits: [] } },
};
const PANEL_CODES = ['CRUSHED-TEXT', 'UNDERFILLED', 'NATIVE-SCROLLBAR'];

const clone = (x) => JSON.parse(JSON.stringify(x));
const snapAt = (w) => JSON.parse(fs.readFileSync(path.join(SNAPS, `components-clean-${w}.json`), 'utf8'));
const recordOf = (page, w) => JSON.parse(fs.readFileSync(path.join(RECORDS, `${page}-${w}.json`), 'utf8'));
function judged(panels, w, opt) {
    const s = clone(snapAt(w));
    s.panels = panels;
    return CHECKS.analyse(s, opt);
}
const panelHits = (r) => (r.findings || []).filter((f) => PANEL_CODES.includes(f.code));
const tail = (sel) => String(sel).split(' > ').pop();
const hitKeys = (r) => panelHits(r).map((f) => `${f.code} ${tail(f.sel)}`).sort();
const firstLineOf = (e) => String((e && e.message) || e).split(/\r?\n/)[0];

// ------------------------------------------------------------ fixtures are real

const files = fs.existsSync(RECORDS) ? fs.readdirSync(RECORDS).filter((f) => f.endsWith('.json')) : [];
check('12 panel records are committed (6 pages x 390, 1280)', files.length === 12, files);
for (const f of files) {
    const r = JSON.parse(fs.readFileSync(path.join(RECORDS, f), 'utf8'));
    check(`${f}: was taken by the CURRENT panelHarvest (re-run capture-component-fixtures.js --panels after editing it)`,
        !!PANELS && r.panels && r.panels.sha === PANELS.panelSha(), { inFixture: r.panels && r.panels.sha });
    check(`${f}: the harvest ran (status MEASURED)`, r.panels && r.panels.status === 'MEASURED', r.panels && r.panels.reason);
}

section('codes', () => {
    check('layout-checks carries the three panel codes', PANEL_CODES.every((c) => Object.values(CHECKS.CODES).includes(c) && CHECKS.PANEL_CODES.has(c)), [...(CHECKS.PANEL_CODES || [])]);
    check('the thresholds reach analyse() through DEFAULTS', CHECKS.DEFAULTS.inputMinPx === 160 && CHECKS.DEFAULTS.underfillRatio === 0.7 && CHECKS.DEFAULTS.scrollbarMaxPx === 8 && CHECKS.DEFAULTS.crushedCharsPerLine === 6);
});

// ------------------------------------------------------------ every page, both widths

for (const page of PAGES) {
    for (const w of WIDTHS) {
        section(`${page} @${w}`, () => {
            const e = EXPECT[page][w];
            const r = judged(recordOf(page, w).panels, w);
            const c = r.counts && r.counts.panels;
            check(`${page} @${w}: analyse() measured the page and the panels`, r.status === 'MEASURED' && !!c && c.status === 'MEASURED', c);
            check(`${page} @${w}: ${e.found} panel(s) found`, !!c && c.found === e.found, c);
            check(`${page} @${w}: panel findings are exactly ${JSON.stringify(e.hits)}`, JSON.stringify(hitKeys(r)) === JSON.stringify([...e.hits].sort()), hitKeys(r));
            for (const f of panelHits(r)) {
                check(`${page} @${w}: ${f.code} carries the width, the panel, a note and the threshold`,
                    f.width === w && typeof f.panel === 'string' && f.panel.length > 0 && typeof f.note === 'string' && f.note.length > 0 && typeof f.threshold === 'string', f);
            }
            if (e.found > 0) check(`${page} @${w}: a measured population, not an empty pass`, c.texts + c.inputs + c.scrollers > 0, c);
        });
    }
}

// ------------------------------------------------------------ each plant fired for its reason

section('reasons', () => {
    const chat = judged(recordOf('defect-chat', 1280).panels, 1280);
    const under = panelHits(chat).find((f) => f.code === 'UNDERFILLED');
    check('defect-chat @1280: UNDERFILLED reads the column at 56% of a 390px body with 172px empty on the right',
        !!under && under.detail.ratio > 0.5 && under.detail.ratio < 0.6 && under.detail.parentContentW === 390 && under.detail.rightGap === 172 && under.detail.bandHits === 0, under && under.detail);
    const crushIn = panelHits(chat).find((f) => f.code === 'CRUSHED-TEXT');
    check('defect-chat @1280: CRUSHED-TEXT reads the textarea under 160px with the placeholder wrapping 3+ lines',
        !!crushIn && crushIn.detail.contentW < 160 && crushIn.detail.contentW > 40 && !!crushIn.detail.placeholder && crushIn.detail.placeholder.lines >= 3, crushIn && crushIn.detail);
    const bar = panelHits(chat).find((f) => f.code === 'NATIVE-SCROLLBAR' && tail(f.sel) === 'div.log');
    check('defect-chat @1280: NATIVE-SCROLLBAR reads 10px from the ::-webkit-scrollbar rule (headless draws no gutter)',
        !!bar && bar.detail.px === 10 && /webkit/.test(bar.detail.how), bar && bar.detail);

    const crushed = judged(recordOf('defect-crushed', 1280).panels, 1280);
    const label = panelHits(crushed).find((f) => tail(f.sel) === 'b');
    check('defect-crushed @1280: the 44px label wraps "Describe a vibe" to 3 lines of 5 characters',
        !!label && label.detail.lines === 3 && label.detail.chars === 15 && label.detail.w === 44, label && label.detail);

    const sb = judged(recordOf('scrollbars', 390).panels, 390);
    const a = panelHits(sb).find((f) => tail(f.sel) === 'section#a');
    const c = panelHits(sb).find((f) => tail(f.sel) === 'section#c');
    check('scrollbars: the unstyled panel predicts a classic 15px bar', !!a && a.detail.px === 15 && /unstyled/.test(a.detail.how), a && a.detail);
    check('scrollbars: scrollbar-color set voids the 6px webkit rule, so the classic bar is predicted', !!c && c.detail.px === 15 && /scrollbar-color/.test(c.detail.how), c && c.detail);
});

// ------------------------------------------------------------ the evasions, each for its own reason

section('evasions', () => {
    for (const w of WIDTHS) {
        const r = judged(recordOf('evasions', w).panels, w);
        const byTail = (t) => panelHits(r).find((f) => tail(f.sel) === t);
        const rem = byTail('section#rem');
        check(`evasions @${w}: a 1rem webkit width resolves to 16px, not 1`, !!rem && rem.detail.px === 16, rem && rem.detail);
        const v = byTail('section#var');
        check(`evasions @${w}: a var() webkit width resolves to 12px, not a classic guess`, !!v && v.detail.px === 12 && /webkit/.test(v.detail.how), v && v.detail);
        const both = byTail('section#both');
        check(`evasions @${w}: scrollbar-color voids a webkit display:none, so the classic bar is predicted`, !!both && both.detail.px === 15 && /scrollbar-color/.test(both.detail.how), both && both.detail);
        const plain = byTail('section#plain');
        check(`evasions @${w}: @media print and a false @supports do not switch the bar off on screen`, !!plain && plain.detail.px === 15, plain && plain.detail);
        const rec = recordOf('evasions', w).panels;
        const sc = (id) => rec.panels.find((p) => p.sel === `section#${id}`).scrollers[0];
        check(`evasions @${w}: calc(3px + 3px) is read as 6px`, !!sc('calc').webkit && sc('calc').webkit.widthPx === 6, sc('calc').webkit);
        check(`evasions @${w}: a nested &::-webkit-scrollbar rule is read (6px)`, !!sc('nest').webkit && sc('nest').webkit.widthPx === 6, sc('nest').webkit);
        const list = rec.panels.find((p) => p.sel === 'section#clip').containers.find((c) => tail(c.sel) === 'ul.narrow');
        check(`evasions @${w}: overflow clipped by the log does not count as painting beside the list`, !!list && list.bandHits === 0, list);
        const prose = rec.panels.find((p) => p.sel === 'section#rich').texts.find((t) => tail(t.sel) === 'p');
        check(`evasions @${w}: prose with inline code is read whole (97 characters, not the 16 outside the code spans)`, !!prose && prose.chars === 97 && prose.lines <= 4, prose);
        const mixed = rec.panels.find((p) => p.sel === 'section#mixed').texts.filter((t) => tail(t.sel) === 'span');
        check(`evasions @${w}: text beside a button and beside a block svg is still read (2 spans, 19 characters, 3+ lines each)`, mixed.length === 2 && mixed.every((t) => t.chars === 19 && t.lines >= 3), mixed);
        const ta = byTail('textarea[aria-label="reply"]');
        check(`evasions @${w}: a textarea's 1rem webkit bar resolves to 16px, not a confident 0`, !!ta && ta.detail.px === 16 && /webkit/.test(ta.detail.how), ta && ta.detail);
        check(`evasions @${w}: an @import-ed 4px webkit rule is read`, !!sc('imp').webkit && sc('imp').webkit.widthPx === 4, sc('imp').webkit);
        check(`evasions @${w}: a false @container rule does not hide the bar, and is counted as unread`, !!byTail('section#cq') && byTail('section#cq').detail.px === 15 && recordOf('evasions', w).panels.unreadSheets === 1, recordOf('evasions', w).panels.unreadSheets);
    }
});

// ------------------------------------------------------------ each exemption watched firing

section('exemptions', () => {
    // 1. A bounded input (maxlength 6, inputmode numeric) under 160px is fine.
    const rec = recordOf('clean', 1280).panels;
    const code = rec.panels.find((p) => /Verify/.test(p.sel)).inputs.find((i) => /input\.code/.test(i.sel));
    check('clean: the code input really is under 160px (the exemption is doing the work)', !!code && code.contentW < 160, code);
    const unbounded = clone(rec);
    const ci = unbounded.panels.find((p) => /Verify/.test(p.sel)).inputs.find((i) => /input\.code/.test(i.sel));
    ci.maxlength = null; ci.inputmode = null; ci.size = null;
    check('exemption: without maxlength or inputmode the same input is CRUSHED-TEXT', JSON.stringify(hitKeys(judged(unbounded, 1280))) === JSON.stringify(['CRUSHED-TEXT input.code']), hitKeys(judged(unbounded, 1280)));

    // 2. A centred narrow form is a layout, not an underfill.
    const clean = judged(rec, 1280);
    check('clean @1280: the centred form counts as centred', clean.counts.panels.centred === 1, clean.counts.panels);
    const lop = clone(rec);
    const form = lop.panels.find((p) => /Verify/.test(p.sel)).containers.find((x) => tail(x.sel) === 'form');
    form.rightGap += form.leftGap; form.leftGap = 0;
    check('exemption: the same form pushed left is UNDERFILLED', JSON.stringify(hitKeys(judged(lop, 1280))) === JSON.stringify(['UNDERFILLED form']), hitKeys(judged(lop, 1280)));

    // 3. Something painted beside a narrow container is a second column.
    const chat = clone(recordOf('defect-chat', 1280).panels);
    chat.panels[0].containers.find((x) => tail(x.sel) === 'div.conv').bandHits = 2;
    check('exemption: a painted neighbour in the empty band silences UNDERFILLED', !hitKeys(judged(chat, 1280)).some((k) => k.startsWith('UNDERFILLED')), hitKeys(judged(chat, 1280)));

    // 4. scrollbar-width: thin is the fix; auto with no webkit rule is a classic bar.
    const thick = clone(rec);
    thick.panels.find((p) => /Vibe chat/.test(p.sel)).scrollers[0].scrollbarWidth = 'auto';
    check('exemption: the clean chat log with scrollbar-width auto is NATIVE-SCROLLBAR', JSON.stringify(hitKeys(judged(thick, 1280))) === JSON.stringify(['NATIVE-SCROLLBAR div.log']), hitKeys(judged(thick, 1280)));

    // 5. data-unslop-ok marks an accepted instance at the source.
    const marked = clone(recordOf('defect-crushed', 1280).panels);
    for (const t of marked.panels[0].texts) t.ok = ['CRUSHED-TEXT'];
    const m = judged(marked, 1280);
    check('exemption: data-unslop-ok="CRUSHED-TEXT" silences the label and counts it', JSON.stringify(hitKeys(m)) === JSON.stringify(['CRUSHED-TEXT textarea[aria-label="Chat message"]']) && m.counts.panels.markedOk === 1, [hitKeys(m), m.counts.panels]);
    check('exemption: a marked finding leaves the crushed total (1 printed finding, crushed 1)', m.counts.panels.crushed === 1, m.counts.panels);

    // 6. A drawn gutter is the measurement, whatever the style says.
    const drawn = clone(recordOf('scrollbars', 390).panels);
    for (const p of drawn.panels) p.scrollers[0].gutterY = 6;
    check('a drawn 6px gutter is thin on every panel', hitKeys(judged(drawn, 390)).length === 0, hitKeys(judged(drawn, 390)));
});

section('compare', () => {
    const before = judged(recordOf('defect-crushed', 1280).panels, 1280);
    const after = judged({ status: 'UNMEASURED', reason: 'panel leg failed: Execution context was destroyed', found: null, panels: [] }, 1280);
    const card = (res) => ({ routes: [{ route: '/', state: 'default', widths: { 1280: SWEEP.scoreOf(res) } }] });
    const cmp = SWEEP.compareScorecards(card(before), card(after), { codes: ['CRUSHED-TEXT'] });
    check('compare: an UNMEASURED panel leg after the fix is NOT a proven drop', cmp.verdict !== 'COUNTS' && cmp.targetBefore === 0 && cmp.targetAfter === 0, cmp);
    check('compare: the pair is reported as set aside for the panels leg', (cmp.legsAside || []).some((x) => x.leg === 'panels' && x.after === 'UNMEASURED'), cmp.legsAside);
    check('compare: the row total drops the set-aside panel codes, so it agrees with the target sum', cmp.rows.length === 1 && cmp.rows[0].ruleHits[0] === SWEEP.scoreOf(before).ruleHits - panelHits(before).length, cmp.rows);
    const none = judged({ status: 'MEASURED', reason: null, found: 0, controlGutter: 0, webkitRules: 0, unreadSheets: 0, panels: [] }, 1280);
    const shut = SWEEP.compareScorecards(card(before), card(none), { codes: ['CRUSHED-TEXT'] });
    check('compare: a panel that never opened after the fix (found 0) is NOT a proven drop', shut.verdict !== 'COUNTS' && shut.targetBefore === 0 && shut.targetAfter === 0, shut);
    check('compare: and the pair is set aside as NONE-OPEN', (shut.legsAside || []).some((x) => x.leg === 'panels' && x.after === 'NONE-OPEN'), shut.legsAside);
    const fixed = clone(recordOf('defect-crushed', 1280).panels);
    fixed.panels[0].texts = []; fixed.panels[0].inputs = [];
    const real = SWEEP.compareScorecards(card(before), card(judged(fixed, 1280)), { codes: ['CRUSHED-TEXT'] });
    check('compare: control, a measured fix on both sides still COUNTS', real.verdict === 'COUNTS' && real.targetBefore === 2 && real.targetAfter === 0, real);
    const old = card(before);
    delete old.routes[0].widths[1280].panelsStatus;
    const up = SWEEP.compareScorecards(old, card(before), {});
    check('compare: a baseline older than the panel leg sets the panel codes aside instead of reading a rise', up.rises.length === 0 && up.legsAside.some((x) => x.before === 'unrecorded'), up);
});

section('n/a', () => {
    const s = clone(snapAt(390));
    const r = CHECKS.analyse(s);
    check('a snapshot without a panel record reads panels n/a, not 0', r.counts.panels === null, r.counts.panels);
    const u = judged({ status: 'UNMEASURED', reason: 'panel leg failed: x', found: null, panels: [] }, 390);
    check('an UNMEASURED record reads UNMEASURED with its reason and no finding', u.counts.panels.status === 'UNMEASURED' && u.counts.panels.reason === 'panel leg failed: x' && panelHits(u).length === 0, u.counts.panels);
});

// ------------------------------------------------------------ the sweep prints the population

async function sweepTests() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unslop-panels-'));
    const fake = path.join(tmp, 'fake-playwright.js');
    // The probe returns the committed clean snapshot; the panel leg returns the
    // defect-chat record of the same width.
    fs.writeFileSync(fake, `
const fs = require('fs');
const snaps = ${JSON.stringify(SNAPS)};
const recs = ${JSON.stringify(RECORDS)};
module.exports = { chromium: { launch: async () => ({
  newContext: async (opt) => ({ addInitScript: async () => {}, addCookies: async () => {}, close: async () => {}, newPage: async () => {
    let url = 'about:blank';
    return {
      goto: async (u) => { url = u; return { status: () => 200 }; },
      waitForLoadState: async () => {}, waitForTimeout: async () => {}, url: () => url, close: async () => {},
      evaluate: async (src) => {
        if (src.startsWith('(function (o)')) return JSON.parse(fs.readFileSync(snaps + '/components-clean-' + opt.viewport.width + '.json', 'utf8'));
        if (src.startsWith('(function sliderHarvest')) return { sliders: [] };
        if (src.startsWith('(function panelHarvest')) return JSON.parse(fs.readFileSync(recs + '/defect-chat-' + opt.viewport.width + '.json', 'utf8')).panels;
        return undefined;
      },
      screenshot: async (o) => { fs.writeFileSync(o.path, Buffer.from('png')); return Buffer.from('png'); },
    };
  } }),
  close: async () => {},
}) } };
`);
    const list = path.join(tmp, 'routes.txt');
    fs.writeFileSync(list, '/\n');
    const out = path.join(tmp, 'sweep');
    const res = await SWEEP.sweep({ base: 'http://localhost:3999', out, 'routes-file': list, playwright: fake, 'no-axe': true, quiet: true, widths: '390,1280' });
    const c = res.captures.map((x) => x.result.counts && x.result.counts.panels);
    check('sweep: every capture carries a measured panel population', c.length === 2 && c.every((x) => x && x.status === 'MEASURED' && x.found === 1), c);
    const keys = res.captures.map((x) => hitKeys(x.result).join(','));
    check('sweep: the panel findings reach the capture result', keys[0] === 'NATIVE-SCROLLBAR div.log' && /UNDERFILLED div\.conv/.test(keys[1]), keys);
    const rep = spawnSync(process.execPath, [SWEEP_CLI, 'report', out], { encoding: 'utf8' });
    check('sweep report: panels per width are printed with the population',
        /390: 1 \/ 16 \/ 1 \/ \d+ \/ 1; 0 \/ 0 \/ 1 over 1 of 1 captures/.test(rep.stdout) && /1280: 1 \/ 16 \/ 1 \/ \d+ \/ 2; 1 \/ 1 \/ 2 over 1 of 1 captures/.test(rep.stdout), rep.stdout.slice(-1200) + rep.stderr.slice(0, 300));
    check('sweep report: each panel rule has its own row, judged on both captures',
        /CRUSHED-TEXT\s+1\s+1\s+2/.test(rep.stdout) && /UNDERFILLED\s+1\s+1\s+2/.test(rep.stdout) && /NATIVE-SCROLLBAR\s+3\s+2\s+2/.test(rep.stdout), rep.stdout.slice(0, 1800));
    const res2 = await SWEEP.sweep({ base: 'http://localhost:3999', out: path.join(tmp, 'sweep2'), 'routes-file': list, playwright: fake, 'no-axe': true, 'no-panels': true, quiet: true, widths: '390' });
    check('sweep --no-panels: the panel leg reads n/a, not 0', res2.captures[0].result.counts.panels === null, res2.captures[0].result.counts.panels);
    check('RULE_WEIGHT ranks the panel rules', SWEEP.RULE_WEIGHT['CRUSHED-TEXT'] === 4 && SWEEP.RULE_WEIGHT.UNDERFILLED === 3 && SWEEP.RULE_WEIGHT['NATIVE-SCROLLBAR'] === 2);
    check('panelLine prints the population and the n/a and UNMEASURED cases',
        SWEEP.panelLine(null) === 'panels not run' && /2 stylesheet\(s\) unreadable/.test(SWEEP.panelLine({ status: 'MEASURED', found: 1, texts: 0, inputs: 0, containers: 0, scrollers: 0, crushed: 0, underfilled: 0, scrollbar: 0, unreadSheets: 2, truncated: 0 })) && /UNMEASURED \(why\)/.test(SWEEP.panelLine({ status: 'UNMEASURED', reason: 'why' })) && /panels found 0: texts 0/.test(SWEEP.panelLine({ status: 'MEASURED', found: 0, texts: 0, inputs: 0, containers: 0, scrollers: 0, crushed: 0, underfilled: 0, scrollbar: 0 })));

    // capture(): a panel leg that throws, or returns nothing, costs only the
    // panel record, never the capture.
    const capPage = (panelReturn) => ({
        goto: async () => ({ status: () => 200 }),
        waitForLoadState: async () => {}, waitForTimeout: async () => {},
        url: () => 'http://localhost:3999/',
        evaluate: async (src) => {
            if (src.startsWith('(function panelHarvest')) {
                if (panelReturn === 'throw') throw new Error('Execution context was destroyed\nmore');
                return panelReturn;
            }
            if (src.startsWith('(function sliderHarvest')) return { sliders: [] };
            return JSON.parse(fs.readFileSync(path.join(SNAPS, 'components-clean-390.json'), 'utf8'));
        },
    });
    const cap = await SWEEP.capture(capPage('throw'), 'http://localhost:3999/', 390, {}).catch((e) => ({ threw: firstLineOf(e) }));
    check('capture: a panel leg that throws keeps the capture and reads UNMEASURED with the reason',
        !!cap.snapshot && cap.snapshot.panels.status === 'UNMEASURED' && cap.snapshot.panels.reason === 'panel leg failed: Execution context was destroyed', cap.threw || (cap.snapshot && cap.snapshot.panels));
    const cap2 = await SWEEP.capture(capPage(undefined), 'http://localhost:3999/', 390, {}).catch((e) => ({ threw: firstLineOf(e) }));
    check('capture: a panel leg that returns nothing reads UNMEASURED, not a clean zero',
        !!cap2.snapshot && cap2.snapshot.panels.status === 'UNMEASURED' && CHECKS.analyse(cap2.snapshot).counts.panels.status === 'UNMEASURED', cap2.threw || (cap2.snapshot && cap2.snapshot.panels));
    fs.rmSync(tmp, { recursive: true, force: true });
}

// ------------------------------------------------------------ live leg (optional)

async function liveTests() {
    const dir = process.env.UNSLOP_PLAYWRIGHT;
    if (!dir) { console.log('live leg: not run (set UNSLOP_PLAYWRIGHT=<dir of a playwright package> to re-capture every page in a headless browser)'); return; }
    const pw = require(path.resolve(dir));
    const server = http.createServer((req, res) => {
        const file = path.join(DIR, path.basename(new URL(req.url, 'http://x').pathname));
        if (!file.endsWith('.html') || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(file));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    let browser = null;
    try {
        browser = await pw.chromium.launch({ headless: true });
        for (const page of PAGES) {
            for (const w of WIDTHS) {
                const ctx = await browser.newContext(SWEEP.contextOptions(w));
                const pg = await ctx.newPage();
                const cap = await SWEEP.capture(pg, `http://127.0.0.1:${port}/${page}.html`, w, { sliders: false });
                const r = CHECKS.analyse(cap.snapshot);
                const e = EXPECT[page][w];
                console.log(`live ${page} @${w}: ${SWEEP.panelLine(r.counts && r.counts.panels)}`);
                check(`live ${page} @${w}: found ${e.found}, findings ${JSON.stringify(e.hits)}`,
                    !!r.counts.panels && r.counts.panels.found === e.found && JSON.stringify(hitKeys(r)) === JSON.stringify([...e.hits].sort()), [r.counts.panels, hitKeys(r)]);
                await ctx.close();
            }
        }
    } finally {
        if (browser) await browser.close();
        server.close();
    }
}

(async () => {
    try {
        await sweepTests();
        await liveTests();
    } catch (e) {
        failures.push('suite threw: ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e));
    }
    if (failures.length) {
        console.log(`FAIL  ${failures.length} of ${failures.length + passed} assertions`);
        for (const f of failures) console.log('  x ' + f);
        process.exitCode = 1;
    } else {
        console.log(`PASS  ${passed} assertions over ${files.length} real-browser panel records (3 plants, a clean panel set, 5 scrollbar styles, 12 evasions, no panel), 6 exemptions watched firing and a fake-browser sweep.`);
    }
})();
