'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '../plugins/autodev-core/scripts/qa-playtest.js');
const QA = require(SCRIPT);

function makeTmpDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('qa-playtest engine (unit + CLI subprocess)', () => {
    it('runs --selftest via CLI subprocess and exits 0 with population counts', () => {
        const out = execFileSync(process.execPath, [SCRIPT, '--selftest'], { encoding: 'utf8' });
        assert.match(out, /selftest PASS \(\d+ of \d+ checks verified, \d+ rubric rules loaded\)/);
    });

    it('prints help with exit 0 for both --help and -h', () => {
        const out1 = execFileSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
        const out2 = execFileSync(process.execPath, [SCRIPT, '-h'], { encoding: 'utf8' });
        assert.match(out1, /Usage: node qa-playtest\.js/);
        assert.match(out2, /Usage: node qa-playtest\.js/);
    });

    it('refuses non-local --base URLs and non-relative plan routes with exit code 2', () => {
        const res = spawnSync(process.execPath, [SCRIPT, 'run', '--base', 'https://example.com', '--plan', 'x.json', '--out', 'y'], { encoding: 'utf8' });
        assert.equal(res.status, 2, 'non-local base must exit 2');
        assert.match(res.stderr, /Refused non-local --base/);

        const tmp = makeTmpDir('qa-route-guard-');
        try {
            const badAbs = path.join(tmp, 'abs.json');
            fs.writeFileSync(badAbs, JSON.stringify({ route: 'https://example.com/app', journeys: [{ name: 'j', steps: [] }] }), 'utf8');
            assert.throws(() => QA.parsePlan(badAbs), /must be a relative path/);

            const badProto = path.join(tmp, 'proto.json');
            fs.writeFileSync(badProto, JSON.stringify({ route: '//example.com/app', journeys: [{ name: 'j', steps: [] }] }), 'utf8');
            assert.throws(() => QA.parsePlan(badProto), /must be a relative path/);

            const badAct = path.join(tmp, 'act.json');
            fs.writeFileSync(badAct, JSON.stringify({ route: '/app', journeys: [{ name: 'j', steps: [{ action: 'typoClick' }] }] }), 'utf8');
            assert.throws(() => QA.parsePlan(badAct), /Unknown step\.action/);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('parseArgs, parseViewports, isLocalBase, mulberry32, and writeAtomic behave deterministically', () => {
        const a = QA.parseArgs(['run', '--base', 'http://127.0.0.1:8080', '--strict', '-h']);
        assert.equal(a._[0], 'run');
        assert.equal(a.base, 'http://127.0.0.1:8080');
        assert.equal(a.strict, true);
        assert.equal(a.h, true);

        const vps = QA.parseViewports('360x800,1920x1080');
        assert.deepEqual(vps, [{ key: '360x800', width: 360, height: 800 }, { key: '1920x1080', width: 1920, height: 1080 }]);
        assert.throws(() => QA.parseViewports('bad'), /Invalid viewport/);

        assert.equal(QA.isLocalBase('http://localhost:3000'), true);
        assert.equal(QA.isLocalBase('http://app.test:5000'), true);
        assert.equal(QA.isLocalBase('https://example.com'), false);

        const r1 = QA.mulberry32(12345);
        const r2 = QA.mulberry32(12345);
        assert.equal(r1(), r2());
        assert.equal(r1(), r2());

        const tmp = makeTmpDir('qa-atomic-');
        try {
            const target = path.join(tmp, 'out.txt');
            QA.writeAtomic(target, 'atomic-ok');
            assert.equal(fs.readFileSync(target, 'utf8'), 'atomic-ok');
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('detects planted defects and passes clean controls across all mechanical detectors', () => {
        const s0 = { url: 'http://127.0.0.1/', dialogOpen: false, domHash: '1', storageHash: '2', canvasHash: '3' };
        assert.equal(QA.detectDeadClick(s0, { ...s0 }).dead, true);
        assert.equal(QA.detectDeadClick(s0, { ...s0, dialogOpen: true }).dead, false);

        const hit = QA.detectOverlayCollisions([
            { sel: '[role="banner"]', x: 10, y: 60, w: 300, h: 70 },
            { sel: '[role="status"]', x: 10, y: 120, w: 300, h: 50 },
        ], 2);
        assert.equal(hit.length, 1);
        assert.equal(hit[0].severity, 'P1');
        assert.equal(QA.detectOverlayCollisions([
            { sel: '[role="banner"]', x: 10, y: 60, w: 300, h: 50 },
            { sel: '[role="status"]', x: 10, y: 130, w: 300, h: 50 },
        ], 2).length, 0);

        // Two boxes that touch: reported when they float apart, by design when either is laid out in the page.
        const pair = (a, b, y = 110) => QA.detectOverlayCollisions([{ sel: 'a', x: 0, y: 60, w: 300, h: 50, layer: a }, { sel: 'b', x: 0, y, w: 300, h: 50, layer: b }], 2).map((h) => h.severity).join();
        assert.deepEqual([pair(1, 2), pair(0, 0), pair(0, 1), pair(1, 0), pair(1, 1), pair(0, 0, 100)], ['P2', '', '', '', '', 'P1']);

        const wHit = QA.detectOrphanWraps([{ sel: 'h2', text: 'Section Title A', lines: ['Section Title', 'A'] }], 2);
        assert.equal(wHit.length, 1);
        assert.equal(wHit[0].lastLine, 'A');
        assert.equal(QA.detectOrphanWraps([{ sel: 'h2', text: 'Section A', lines: ['Section A'] }], 2).length, 0);

        assert.equal(QA.detectClickFatigue([{ name: 'loop', manualClicks: 9, budgetMaxClicks: 2 }]).length, 1);
        assert.equal(QA.detectClickFatigue([{ name: 'loop', manualClicks: 1, budgetMaxClicks: 2 }]).length, 0);
    });

    it('rubric-list and rubric-add manage the Owner-Eyes rubric and reject missing string flags', () => {
        const tmp = makeTmpDir('qa-playtest-rubric-');
        try {
            const rubCopy = path.join(tmp, 'rubric.json');
            fs.copyFileSync(QA.DEFAULT_RUBRIC, rubCopy);

            const listOut = execFileSync(process.execPath, [SCRIPT, 'rubric-list', '--rubric', rubCopy], { encoding: 'utf8' });
            assert.match(listOut, /DEAD-CLICK/);
            assert.match(listOut, /CANVAS-EDGE-CLIP/);
            assert.match(listOut, /AFFORDANCE-MISMATCH/);

            const addOut = execFileSync(process.execPath, [
                SCRIPT, 'rubric-add',
                '--rubric', rubCopy,
                '--id', 'STALE-MODAL',
                '--kind', 'vision',
                '--severity', 'P1',
                '--description', 'Modal stays mounted after navigation completes.',
                '--source', 'test-control',
            ], { encoding: 'utf8' });
            assert.match(addOut, /Added STALE-MODAL/);

            // Duplicate id is refused with exit 2
            const dup = spawnSync(process.execPath, [
                SCRIPT, 'rubric-add',
                '--rubric', rubCopy,
                '--id', 'STALE-MODAL',
                '--kind', 'vision',
                '--severity', 'P1',
                '--description', 'Duplicate rule should be rejected cleanly.',
            ], { encoding: 'utf8' });
            assert.equal(dup.status, 2);
            assert.match(dup.stderr, /already exists/);

            // Nothing in the engine would run a mechanical rule added from outside
            const mech = spawnSync(process.execPath, [SCRIPT, 'rubric-add', '--rubric', rubCopy, '--id', 'NEW-MECH', '--kind', 'mechanical', '--severity', 'P1', '--description', 'A rule that no detector runs.'], { encoding: 'utf8' });
            assert.equal(mech.status, 2);
            assert.match(mech.stderr, /needs a detector/);

            // By default a rule goes to the project, never into the plugin
            const shipped = fs.readFileSync(QA.DEFAULT_RUBRIC, 'utf8');
            const rule = ['--id', 'OWN-RULE', '--kind', 'vision', '--severity', 'P2', '--description', 'A rule that belongs to this project.'];
            const inProject = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: tmp });
            assert.equal(inProject(['rubric-add', ...rule]).status, 0);
            assert.ok(fs.existsSync(path.join(tmp, '.claude', 'qa-playtest-rubric.json')));
            const both = inProject(['rubric-list']).stdout;
            assert.match(both, /OWN-RULE/);
            assert.match(both, /DEAD-CLICK/);
            assert.equal(inProject(['rubric-add', ...rule]).status, 2);
            assert.equal(inProject(['rubric-add', ...rule.with(1, 'DEAD-CLICK')]).status, 2);
            assert.equal(inProject(['rubric-add', '--rubric', QA.DEFAULT_RUBRIC, ...rule.with(1, 'OTHER-RULE')]).status, 2);
            assert.equal(fs.readFileSync(QA.DEFAULT_RUBRIC, 'utf8'), shipped);

            // Missing flag value (--id without value) must not coerce boolean true
            const bareId = spawnSync(process.execPath, [
                SCRIPT, 'rubric-add',
                '--rubric', rubCopy,
                '--id', '--kind', 'vision', '--severity', 'P2', '--description', 'Should reject bare boolean flag.',
            ], { encoding: 'utf8' });
            assert.equal(bareId.status, 2);
            assert.match(bareId.stderr, /requires string values/);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('parsePlan, vision-pack, idempotent vision-merge, renderSummaryMd, and compare CLI work end-to-end', () => {
        const tmp = makeTmpDir('qa-playtest-cmp-');
        try {
            const planPath = path.join(tmp, 'plan.json');
            fs.writeFileSync(planPath, JSON.stringify({ name: 'demo', route: '/app', journeys: [{ name: 'boot', steps: [{ action: 'probeDom' }] }] }), 'utf8');
            assert.equal(QA.parsePlan(planPath).route, '/app');

            const beforeDir = path.join(tmp, 'before');
            const afterDir = path.join(tmp, 'after');
            const regDir = path.join(tmp, 'regressed');
            const emptyDir = path.join(tmp, 'empty');
            fs.mkdirSync(beforeDir);
            fs.mkdirSync(afterDir);
            fs.mkdirSync(regDir);
            fs.mkdirSync(emptyDir);

            const basePop = { viewports: 1, journeys: 1, checksRun: 5, deadClicksTested: 1, timersChecked: 1, invariantsChecked: 1, chaosActions: 5, screenshotsCaptured: 1 };
            const beforeRep = {
                version: 1, ranAt: '2026-12-31T00:00:00Z', plan: 'demo', planHash: 'p', base: 'http://127.0.0.1:4000', route: '/app',
                population: basePop, screenshots: [{ viewport: '390x844', journey: 'boot', name: 's1', path: path.join(beforeDir, 's1.png') }],
                findings: [{ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0', viewport: '390x844', journey: 'boot', target: '#cta', detail: 'inert' }],
                summary: QA.summarizeFindings([{ rule: 'DEAD-CLICK', kind: 'mechanical', severity: 'P0' }]),
            };
            const afterRep = { ...beforeRep, findings: [], summary: QA.summarizeFindings([]) };
            const regRep = {
                ...beforeRep,
                findings: [{ rule: 'OVERFLOW', kind: 'mechanical', severity: 'P1', viewport: '360x800', journey: 'boot', target: 'document', detail: 'overflow' }],
                summary: QA.summarizeFindings([{ rule: 'OVERFLOW', kind: 'mechanical', severity: 'P1' }]),
            };
            const emptyRep = { ...beforeRep, population: { ...basePop, checksRun: 0 }, findings: [] };

            fs.writeFileSync(path.join(beforeDir, 'report.json'), JSON.stringify(beforeRep), 'utf8');
            fs.writeFileSync(path.join(afterDir, 'report.json'), JSON.stringify(afterRep), 'utf8');
            fs.writeFileSync(path.join(regDir, 'report.json'), JSON.stringify(regRep), 'utf8');
            fs.writeFileSync(path.join(emptyDir, 'report.json'), JSON.stringify(emptyRep), 'utf8');

            const md = QA.renderSummaryMd(beforeRep);
            assert.match(md, /5 check\(s\)/);
            assert.match(md, /DEAD-CLICK/);

            const vpOut = execFileSync(process.execPath, [SCRIPT, 'vision-pack', beforeDir], { encoding: 'utf8' });
            assert.match(vpOut, /1 screenshot\(s\)/);

            const vFile = path.join(tmp, 'vision.json');
            fs.writeFileSync(vFile, JSON.stringify([
                { viewport: '390x844', journey: 'boot', rule: 'CANVAS-EDGE-CLIP', severity: 'P1', confidence: 0.8, sel: '#scene', observation: 'Sprite clipped.' },
            ]), 'utf8');
            const vmOut1 = execFileSync(process.execPath, [SCRIPT, 'vision-merge', beforeDir, '--vision', vFile], { encoding: 'utf8' });
            assert.match(vmOut1, /merged=1/);
            // Re-running vision-merge with the same file stays idempotent
            const vmOut2 = execFileSync(process.execPath, [SCRIPT, 'vision-merge', beforeDir, '--vision', vFile], { encoding: 'utf8' });
            assert.match(vmOut2, /merged=1 droppedDupes=0/);

            const cmpGood = execFileSync(process.execPath, [SCRIPT, 'compare', beforeDir, afterDir], { encoding: 'utf8' });
            assert.match(cmpGood, /compare: IMPROVED/);

            // One merged run and one that was not: vision is left out, and the output says so
            assert.match(cmpGood, /vision not compared/);
            fs.writeFileSync(vFile, '[]', 'utf8');
            execFileSync(process.execPath, [SCRIPT, 'vision-merge', afterDir, '--vision', vFile], { encoding: 'utf8' });
            const cmpVision = spawnSync(process.execPath, [SCRIPT, 'compare', afterDir, beforeDir], { encoding: 'utf8' });
            assert.match(cmpVision.stdout, /introduced=2 [|] vision compared/);

            const cmpBad = spawnSync(process.execPath, [SCRIPT, 'compare', beforeDir, regDir], { encoding: 'utf8' });
            assert.equal(cmpBad.status, 1);
            assert.match(cmpBad.stdout, /compare: REGRESSED/);

            // Empty population compare exits 2
            const cmpEmpty = spawnSync(process.execPath, [SCRIPT, 'compare', emptyDir, afterDir], { encoding: 'utf8' });
            assert.equal(cmpEmpty.status, 2);
            assert.match(cmpEmpty.stderr, /Refusing empty compare/);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('exercises sha12, resolvePlaywright error path, captureStateSnapshot, runDomQualityProbes, and runChaosPass', async () => {
        assert.equal(QA.sha12('hello').length, 12);
        assert.equal(QA.sha12('hello'), QA.sha12('hello'));
        assert.notEqual(QA.sha12('hello'), QA.sha12('world'));

        const emptyTmp = makeTmpDir('qa-pw-empty-');
        try {
            assert.throws(
                () => QA.resolvePlaywright(path.join(emptyTmp, 'no-such-playwright'), emptyTmp),
                (e) => e && e.exitCode === 2 && /Explicit --playwright path/.test(e.message)
            );
        } finally {
            fs.rmSync(emptyTmp, { recursive: true, force: true });
        }

        const pngBuf = Buffer.from('full-canvas-png-bytes');
        const mockSnapPage = {
            evaluate: async (fn) => {
                assert.equal(typeof fn, 'function');
                return { url: 'http://127.0.0.1/app', parts: { HTML: 'abc' }, storage: 'a=1' };
            },
            viewportSize: () => ({ width: 390, height: 844 }),
            locator: () => ({ count: async () => 1, nth: () => ({ boundingBox: async () => ({ x: -10, y: 5, width: 100, height: 50 }) }) }),
            screenshot: async ({ clip }) => {
                assert.deepEqual(clip, { x: 0, y: 5, width: 90, height: 50 }, 'only the part in view');
                return pngBuf;
            },
        };
        const snap = await QA.captureStateSnapshot(mockSnapPage, 'canvas');
        assert.equal(snap.url, 'http://127.0.0.1/app');
        assert.deepEqual(snap.parts, { HTML: 'abc' });
        assert.equal(snap.storageHash, QA.sha12('a=1'));
        assert.equal(snap.canvasHash, QA.sha12(pngBuf));

        const mockDomPage = {
            evaluate: async (fn, cfg) => {
                if (!cfg) return undefined; // waits for a scroll to end
                assert.equal(typeof fn, 'function');
                assert.equal(cfg.vw, 390);
                assert.equal(cfg.minTapPx, 44);
                // Execute the browser callback against a minimal DOM stub so its body is exercised
                const origDoc = global.document;
                const origWin = global.window;
                const origGcs = global.getComputedStyle;
                const origNF = global.NodeFilter;
                global.window = { innerWidth: 390, innerHeight: 844, __qaPlaytestReach: { inReach: () => true, sidewaysLocked: () => false } };
                global.getComputedStyle = () => ({ display: 'block', visibility: 'visible', pointerEvents: 'auto', opacity: '1' });
                global.NodeFilter = { SHOW_TEXT: 4 };
                const btnEl = {
                    tagName: 'BUTTON', id: 'tiny', className: 'sm', hidden: false, disabled: false, innerText: 'Go',
                    closest: () => null, getAttribute: () => null,
                    getBoundingClientRect: () => ({ left: 10, top: 10, right: 40, bottom: 40, width: 30, height: 30 }),
                    getClientRects: () => [],
                    getRootNode: () => ({}),
                    scrollIntoView: () => {},
                    contains: (o) => o === btnEl,
                };
                global.document = {
                    documentElement: { scrollWidth: 390 },
                    querySelector: () => null,
                    querySelectorAll: (sel) => (sel.includes('button') ? [btnEl] : []),
                    elementsFromPoint: (x, y) => (x >= 10 && x < 40 && y >= 10 && y < 40 ? [btnEl] : []),
                    createTreeWalker: () => ({ nextNode: () => null }),
                    createRange: () => ({ setStart: () => {}, setEnd: () => {}, getBoundingClientRect: () => ({ top: 0 }) }),
                };
                try {
                    return fn(cfg);
                } finally {
                    global.document = origDoc;
                    global.window = origWin;
                    global.getComputedStyle = origGcs;
                    global.NodeFilter = origNF;
                }
            },
        };
        const domRes = await QA.runDomQualityProbes(mockDomPage, { width: 390, height: 844 }, {});
        assert.equal(domRes.overflow, false);
        assert.equal(domRes.buttonsScanned, 1);
        assert.equal(domRes.smallTaps.length, 1);
        assert.equal(domRes.smallTaps[0].sel, '#tiny');

        // evalInvariant covers pass, false violation, and thrown error paths
        const invPop = { invariantsChecked: 0, checksRun: 0 };
        const invFindings = [];
        await QA.evalInvariant({ evaluate: async () => true }, { name: 'ok', expr: 'true' }, '390x844', 'inv', invPop, invFindings);
        await QA.evalInvariant({ evaluate: async () => false }, { name: 'bad', expr: 'false', message: 'failed' }, '390x844', 'inv', invPop, invFindings);
        await QA.evalInvariant({ evaluate: async () => { throw new Error('csp'); } }, { name: 'err', expr: 'x' }, '390x844', 'inv', invPop, invFindings);
        assert.equal(invPop.invariantsChecked, 3);
        assert.equal(invFindings.length, 2);
        assert.match(invFindings[1].detail, /Invariant evaluation threw: "csp"/);

        const findings = [];
        let clickCalls = 0;
        let keyCalls = 0;
        const mockChaosPage = {
            url: () => 'http://127.0.0.1/app',
            locator: () => ({
                first: () => ({
                    count: async () => 1,
                    boundingBox: async () => ({ x: 0, y: 0, width: 300, height: 300 }),
                }),
            }),
            mouse: {
                click: async () => {
                    clickCalls++;
                    if (clickCalls === 1) throw new Error('simulated pointer crash');
                },
            },
            keyboard: { press: async () => { keyCalls++; } },
            waitForTimeout: async () => {},
        };
        const chaosRes = await QA.runChaosPass(mockChaosPage, { key: '390x844', width: 390, height: 844 }, { seed: 42, steps: 10 }, findings, []);
        assert.equal(chaosRes.seed, 42);
        assert.ok(clickCalls + keyCalls > 0);
        assert.equal(findings.length, 1);
        assert.equal(findings[0].rule, 'CHAOS-CRASH');
    });
});
