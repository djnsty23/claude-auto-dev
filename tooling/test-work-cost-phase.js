#!/usr/bin/env node
'use strict';
// Suite for `work-cost.js --by phase`, the split of spend by phase tag
// (plugins/autodev-core/scripts/phase-tag.js).
//
// Two things matter. First, the ROWS ADD UP: build, verify, review and
// untagged sum to the total, and that total is the same spend the sessions
// carry, so no response is dropped or counted twice. Second, a run with NO tag
// or an INVALID one lands in untagged and never in build, because build is
// where a guess would hide the verification and review share the tag measures.
//
// Hermetic: CLAUDE_CONFIG_DIR and AUTODEV_FLEET_DIR point at a temp dir. gh is
// replaced by a stub that records being called: --by phase must not need it.
// Each priced response gets a distinct output size, so a row's dollars name
// exactly which responses landed in it.
//
// Run: node tooling/test-work-cost-phase.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts');
const SUBJECT = path.join(SCRIPTS, 'work-cost.js');
const { priceUsage } = require(path.join(SCRIPTS, 'quota-burn.js'));
const phaseTag = require(path.join(SCRIPTS, 'phase-tag.js'));
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'work-cost-phase-'));

let passed = 0;
const failures = [];
function check(name, cond, detail) {
    if (cond) { passed++; return; }
    failures.push(name + (detail ? '\n      -> ' + String(detail).slice(0, 400) : ''));
}
const near = (a, b, tol = 1e-9) => typeof a === 'number' && Math.abs(a - b) <= tol;

const NOW = Date.now();
const ago = (hours) => new Date(NOW - hours * 3600 * 1000).toISOString();
const MODEL = 'claude-opus-5';

const uuid = (k) => `0000000${k}-aaaa-4bbb-8ccc-dddddddddddd`;
const S = { build: uuid(1), verify: uuid(2), review: uuid(3), none: uuid(4), bogus: uuid(5), nullPhase: uuid(6), noRecord: uuid(7) };

let msg = 0;
// One response of `out` output tokens. Two rows per response, as the CLI writes
// one per content block: only the last is priced, so a double count shows.
function response(session, out, extra, advisorOut) {
    const id = 'msg_' + (++msg);
    const base = { type: 'assistant', sessionId: session, cwd: ROOT, timestamp: ago(2), requestId: 'req_' + msg, ...(extra || {}) };
    const usage = { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    // An advisor call rides in usage.iterations: extra spend, in the same row as its response.
    if (advisorOut) {
        usage.iterations = [{ type: 'advisor_message', model: MODEL, input_tokens: 10, output_tokens: advisorOut,
            cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }];
    }
    return [
        { ...base, message: { id, model: MODEL, role: 'assistant', usage: { ...usage, output_tokens: 1 }, content: [{ type: 'text', text: 'a' }] } },
        { ...base, message: { id, model: MODEL, role: 'assistant', usage, content: [{ type: 'text', text: 'b' }] } },
    ];
}
const cost = (out) => priceUsage({ input_tokens: 10, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, MODEL).cost;

// Output sizes: every response distinct, so a row's sum identifies its members.
const OUT = {
    buildMain: 11000, verifyMain: 23000, reviewMain: 37000,
    noneMain: 41000, bogusMain: 53000, nullMain: 67000, noRecordMain: 71000,
    subDescReview: 83000, subAgentType: 97000, subInvalidTag: 101000, subNoMeta: 113000, subGeneral: 127000,
    subDescVerify: 131000, sidechainInline: 139000,
    subPromptVerify: 149000, subPromptMid: 151000, wfUntagged: 157000, wfPromptBuild: 163000, advisorOnReview: 173000,
    subCorruptMeta: 179000, subNullMeta: 181000, subDirMeta: 191000,
};

function writeJsonl(file, rows) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

/** A config dir and fleet dir with the given registry phases ({ sessionId: phase|undefined|'<no record>' }). */
function fixture(registry) {
    const dir = fs.mkdtempSync(path.join(ROOT, 'cfg-'));
    const cfg = path.join(dir, 'cfg');
    const fleet = path.join(dir, 'fleet');
    const proj = path.join(cfg, 'projects', 'proj');
    writeJsonl(path.join(proj, S.build + '.jsonl'), [
        ...response(S.build, OUT.buildMain),
        // A sidechain row in the session's own file (an older layout): no meta.json names its spawn.
        ...response(S.build, OUT.sidechainInline, { isSidechain: true }),
    ]);
    writeJsonl(path.join(proj, S.verify + '.jsonl'), response(S.verify, OUT.verifyMain));
    writeJsonl(path.join(proj, S.review + '.jsonl'), response(S.review, OUT.reviewMain));
    writeJsonl(path.join(proj, S.none + '.jsonl'), response(S.none, OUT.noneMain));
    writeJsonl(path.join(proj, S.bogus + '.jsonl'), response(S.bogus, OUT.bogusMain));
    writeJsonl(path.join(proj, S.nullPhase + '.jsonl'), response(S.nullPhase, OUT.nullMain));
    writeJsonl(path.join(proj, S.noRecord + '.jsonl'), response(S.noRecord, OUT.noRecordMain));

    // Subagents of the BUILD session: none of them inherits build.
    const sub = (name, out, meta, prompt, rel, advisorOut) => {
        const f = path.join(proj, S.build, 'subagents', ...(rel || []), name + '.jsonl');
        const ask = { type: 'user', isSidechain: true, agentId: name, sessionId: S.build, parentUuid: null, timestamp: ago(2),
            message: { role: 'user', content: prompt || 'do the task' } };
        writeJsonl(f, [ask, ...response(S.build, out, { isSidechain: true, agentId: name }, advisorOut)]);
        if (meta !== null) fs.writeFileSync(f.replace(/\.jsonl$/, '.meta.json'), JSON.stringify(meta), 'utf8');
    };
    sub('agent-a1', OUT.subDescReview, { agentType: 'general-purpose', description: '[phase:review] second read of the diff' }, null, null, OUT.advisorOnReview);
    sub('agent-a2', OUT.subAgentType, { agentType: 'autodev-core:code-reviewer', description: 'review the branch' });
    sub('agent-a3', OUT.subInvalidTag, { agentType: 'autodev-core:code-reviewer', description: '[phase:Build] tag with the wrong case' });
    sub('agent-a4', OUT.subNoMeta, null);
    // A meta.json that exists but does not parse, and one that parses to no object: counted as
    // unreadable, apart from the absent one above, and their spend still lands in untagged.
    sub('agent-a9', OUT.subCorruptMeta, null);
    fs.writeFileSync(path.join(proj, S.build, 'subagents', 'agent-a9.meta.json'), '{"agentType": "code-rev', 'utf8');
    sub('agent-a10', OUT.subNullMeta, null);
    fs.writeFileSync(path.join(proj, S.build, 'subagents', 'agent-a10.meta.json'), 'null', 'utf8');
    // A meta.json that cannot be read at all (a directory: EISDIR, not ENOENT).
    sub('agent-a11', OUT.subDirMeta, null);
    fs.mkdirSync(path.join(proj, S.build, 'subagents', 'agent-a11.meta.json'));
    sub('agent-a5', OUT.subGeneral, { agentType: 'general-purpose', description: 'write the parser' });
    sub('agent-a6', OUT.subDescVerify, { agentType: 'Explore', description: '[phase:verify] run the suites' });
    // The tag at the very start of the spawn's prompt counts. One later in it does not.
    sub('agent-a7', OUT.subPromptVerify, { agentType: 'general-purpose', description: 'run the suites' }, '[phase:verify] Run the suites and report.');
    sub('agent-a8', OUT.subPromptMid, { agentType: 'general-purpose', description: 'write code' }, 'Write the parser. Do not tag this [phase:review].');
    // Workflow agents: <session>/subagents/workflows/<run>/agent-<id>.jsonl.
    sub('agent-w1', OUT.wfUntagged, { agentType: 'workflow-subagent', spawnDepth: 1 }, 'step one', ['workflows', 'wf_1']);
    sub('agent-w2', OUT.wfPromptBuild, { agentType: 'workflow-subagent', spawnDepth: 1 }, '[phase:build] step two', ['workflows', 'wf_1']);

    const sessions = path.join(fleet, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    for (const [id, phase] of Object.entries(registry)) {
        if (phase === '<no record>') continue;
        const rec = { sessionId: id, configDir: 'default', cwd: ROOT, headless: false, workerCode: null, refreshedAt: ago(1) };
        if (phase !== undefined) rec.phase = phase;
        fs.writeFileSync(path.join(sessions, id + '.json'), JSON.stringify(rec) + '\n', 'utf8');
    }
    // An unparseable record and a stray non-json file: counted, never fatal.
    fs.writeFileSync(path.join(sessions, 'broken.json'), '{not json', 'utf8');
    fs.writeFileSync(path.join(sessions, 'notes.txt'), 'x', 'utf8');
    return { cfg, fleet };
}

const REGISTRY = {
    [S.build]: 'build', [S.verify]: 'verify', [S.review]: 'review',
    [S.none]: 'untagged', [S.bogus]: 'ship', [S.nullPhase]: undefined, [S.noRecord]: '<no record>',
};

const GH_LOG = path.join(ROOT, 'gh-called.txt');
const GH_STUB = path.join(ROOT, 'gh-stub.js');
fs.writeFileSync(GH_STUB, `require('fs').appendFileSync(${JSON.stringify(GH_LOG)}, 'called\\n'); process.stdout.write('[]');\n`, 'utf8');

function run(fx, argv) {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: fx.cfg, AUTODEV_FLEET_DIR: fx.fleet, WORK_COST_GH: GH_STUB };
    delete env.AUTODEV_PHASE;
    const r = spawnSync(process.execPath, [SUBJECT, ...argv], { encoding: 'utf8', env, timeout: 60000, windowsHide: true });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* not JSON */ }
    return { r, j };
}

// ------------------------------------------------------------- expectations
const E = {
    build: cost(OUT.buildMain) + cost(OUT.wfPromptBuild),
    verify: cost(OUT.verifyMain) + cost(OUT.subDescVerify) + cost(OUT.subPromptVerify),
    review: cost(OUT.reviewMain) + cost(OUT.subDescReview) + cost(OUT.advisorOnReview) + cost(OUT.subAgentType),
    untagged: cost(OUT.noneMain) + cost(OUT.bogusMain) + cost(OUT.nullMain) + cost(OUT.noRecordMain)
        + cost(OUT.subInvalidTag) + cost(OUT.subNoMeta) + cost(OUT.subGeneral) + cost(OUT.sidechainInline)
        + cost(OUT.subPromptMid) + cost(OUT.wfUntagged) + cost(OUT.subCorruptMeta) + cost(OUT.subNullMeta) + cost(OUT.subDirMeta),
};
const E_TOTAL = E.build + E.verify + E.review + E.untagged;

try {
    // ---- 0. phase-tag.js vocabulary ----------------------------------------
    check('0. PHASES are build, verify, review', phaseTag.PHASES.join(',') === 'build,verify,review', phaseTag.PHASES.join(','));
    for (const bad of [undefined, null, '', 'Build', ' build', 'build ', 'ship', 'untagged', 7]) {
        check(`0. normalise(${JSON.stringify(bad)}) is untagged`, phaseTag.normalise(bad) === 'untagged', phaseTag.normalise(bad));
    }
    check('0. ofSpawn: an invalid description tag is untagged, not the agent type\'s review',
        phaseTag.ofSpawn({ agentType: 'code-reviewer', description: '[phase:bogus] x' }) === 'untagged');
    check('0. ofSpawn: no meta is untagged', phaseTag.ofSpawn(null) === 'untagged');
    check('0. ofSpawn: a tag later in the description is not a tag', phaseTag.ofSpawn({ description: 'see [phase:review]' }) === 'untagged');

    // ---- 1. the fixture: rows, total, untagged ------------------------------
    const fx = fixture(REGISTRY);
    try { fs.unlinkSync(GH_LOG); } catch { /* none */ }
    const { r, j } = run(fx, ['--by', 'phase', '--json']);
    check('1. --by phase --json exits 0 with ok:true', r.status === 0 && j && j.ok === true, r.stderr || r.stdout.slice(0, 300));
    const ph = (j && j.phases) || {};
    check('1. rows are exactly build, verify, review, untagged', Object.keys(ph).join(',') === 'build,verify,review,untagged', Object.keys(ph).join(','));
    for (const k of ['build', 'verify', 'review', 'untagged']) {
        check(`1. ${k} row is ${E[k].toFixed(4)}`, ph[k] && near(ph[k].cost, E[k]), ph[k] && ph[k].cost);
    }
    const rowSum = ['build', 'verify', 'review', 'untagged'].reduce((n, k) => n + ((ph[k] && ph[k].cost) || 0), 0);
    check('1. the four rows sum to the total exactly', j && rowSum === j.total.cost, j && `${rowSum} vs ${j.total.cost}`);
    check('1. the total is the expected spend', j && near(j.total.cost, E_TOTAL), j && j.total.cost);
    check('1. the total equals the sessions\' own cost (no response dropped or doubled)',
        j && near(j.total.cost, j.population.sessionCost), j && `${j.total.cost} vs ${j.population.sessionCost}`);
    const respSum = ['build', 'verify', 'review', 'untagged'].reduce((n, k) => n + ((ph[k] && ph[k].responses) || 0), 0);
    check('1. responses: rows sum to the total, which is every priced response (21)',
        j && respSum === j.total.responses && j.total.responses === j.population.responses && j.total.responses === 21,
        j && JSON.stringify([respSum, j.total.responses, j.population.responses]));
    check('1. build holds ONLY the build session\'s own rows (no untagged or invalid run landed there)',
        ph.build && near(ph.build.cost, cost(OUT.buildMain) + cost(OUT.wfPromptBuild)) && ph.build.responses === 2, ph.build && JSON.stringify(ph.build));
    check('1. untagged holds the 13 untagged, invalid, unrecorded, meta-less, unreadable-meta and workflow runs', ph.untagged && ph.untagged.responses === 13,
        ph.untagged && ph.untagged.responses);
    const pop = (j && j.population) || {};
    check('1. population: 7 sessions with usage, 6 with a registry record, 3 tagged',
        pop.sessions === 7 && pop.sessionsWithRecord === 6 && pop.sessionsTagged === 3, JSON.stringify(pop));
    check('1. population: registry read 6, 1 unreadable', pop.registry && pop.registry.read === 6 && pop.registry.unreadable === 1, JSON.stringify(pop.registry));
    check('1. population: 13 subagent transcripts (workflow agents included), 5 tagged, 1 without meta.json, 3 with an unreadable one',
        pop.subagentFiles === 13 && pop.subagentTagged === 5 && pop.subagentNoMeta === 1 && pop.subagentMetaUnreadable === 3, JSON.stringify(pop));
    check('1. --by phase never asks gh', !fs.existsSync(GH_LOG));

    // ---- 2. the human table -------------------------------------------------
    const h = run(fx, ['--by', 'phase']);
    const out = h.r.stdout;
    check('2. --by phase exits 0', h.r.status === 0, h.r.stderr);
    const rowRe = (name) => new RegExp('^  ' + name + '\\s+\\$(\\d+\\.\\d\\d)\\s', 'm');
    const printed = {};
    for (const k of ['build', 'verify', 'review', 'untagged', 'total']) {
        const m = rowRe(k).exec(out);
        printed[k] = m ? Math.round(Number(m[1]) * 100) : null;
        check(`2. prints a ${k} row`, m !== null, out.slice(0, 600));
    }
    check('2. printed rows add up to the printed total, to the cent',
        printed.total !== null && printed.build + printed.verify + printed.review + printed.untagged === printed.total, JSON.stringify(printed));
    check('2. the printed total is within a cent per row of the true total',
        printed.total !== null && Math.abs(printed.total / 100 - E_TOTAL) <= 0.02, `${printed.total} vs ${E_TOTAL}`);
    check('2. the subagent line prints absent and unreadable meta.json apart',
        /subagent transcripts: 13 read, 5 tagged, 1 with no meta\.json, 3 with an unreadable meta\.json/.test(out), out.split('\n').slice(-2).join(' | '));
    check('2. rows print in order build, verify, review, untagged, total',
        /build[\s\S]*verify[\s\S]*review[\s\S]*untagged[\s\S]*total/.test(out.split('\n').slice(1, 6).join('\n')), out.slice(0, 600));

    // ---- 3. no registry at all: everything not tagged by its spawn is untagged
    const bare = fixture({});
    const b = run(bare, ['--by', 'phase', '--json']);
    const bp = (b.j && b.j.phases) || {};
    check('3. with no registry record, build holds only the workflow agent tagged build at spawn',
        b.r.status === 0 && bp.build && near(bp.build.cost, cost(OUT.wfPromptBuild)) && bp.build.responses === 1, b.j && JSON.stringify(bp.build));
    check('3. and the rows still sum to the total', b.j && near(bp.build.cost + bp.verify.cost + bp.review.cost + bp.untagged.cost, b.j.total.cost));
    check('3. and untagged holds every response but the 5 subagent ones tagged at spawn (16)',
        bp.untagged && bp.untagged.responses === 16, bp.untagged && bp.untagged.responses);
    check('3. and the registry reads as read with 0 records', b.j && b.j.population.registry.read === 0, b.j && JSON.stringify(b.j.population.registry));

    // ---- 4. arguments ---------------------------------------------------------
    const badBy = run(fx, ['--by', 'model']);
    check('4. --by with any other value exits 2', badBy.r.status === 2 && /--by takes one value: phase/.test(badBy.r.stderr), badBy.r.stderr);
    const noVal = run(fx, ['--by']);
    check('4. --by with no value exits 2', noVal.r.status === 2, noVal.r.stderr);
    const noCfg = run({ cfg: path.join(ROOT, 'no such cfg'), fleet: fx.fleet }, ['--by', 'phase']);
    check('4. no transcript directory exits 2 with COULD NOT MEASURE', noCfg.r.status === 2 && /COULD NOT MEASURE/.test(noCfg.r.stderr), noCfg.r.stderr);
    for (const extra of [['--repo', 'acme/x'], ['--tier-line'], ['--pr', 'acme/x#1']]) {
        const c = run(fx, ['--by', 'phase', ...extra]);
        check(`4. --by phase with ${extra[0]} exits 2`, c.r.status === 2 && /takes no/.test(c.r.stderr), c.r.stderr);
    }
    // The report without --by keeps its JSON population keys: the phase counters live apart.
    const plain = run(fx, ['--json', '--sessions-dir', path.join(ROOT, 'no sessions')]);
    const OLD_KEYS = ['transcriptsRead', 'transcriptsSkipped', 'unreadable', 'usageRows', 'repeatedRows', 'fallbackPriced', 'advisorCalls',
        'advisorFallbackPriced', 'responses', 'sessions', 'linkedToMerged', 'onlyNotMerged', 'unattributed', 'via', 'repos', 'reposUnreadable',
        'mergedPrs', 'prsWithSessions', 'sessionRecords'];
    const keys = plain.j && plain.j.population ? Object.keys(plain.j.population) : [];
    check('4. plain --json population has exactly the keys it had before --by phase',
        plain.r.status === 0 && keys.length === OLD_KEYS.length && OLD_KEYS.every((k) => keys.includes(k)), plain.r.stderr || keys.join(','));
    check('4. plain --json total cost equals the --by phase total', !!plain.j && !!j && near(plain.j.cost.cost, j.total.cost),
        plain.j && j && `${plain.j.cost && plain.j.cost.cost} vs ${j.total.cost}`);
    const help = run(fx, ['--help']);
    check('4. --help names --by phase', /--by phase/.test(help.r.stdout));
} finally {
    try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
}

if (failures.length) {
    console.log(`work-cost --by phase: ${failures.length} of ${passed + failures.length} failed`);
    for (const f of failures) console.log('  FAIL ' + f);
    process.exitCode = 1;
} else {
    console.log(`work-cost --by phase: ${passed}/${passed} passed, rows sum to the total, untagged and invalid tags never land in build`);
}
