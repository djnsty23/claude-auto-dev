#!/usr/bin/env node
'use strict';
// Suite for quota-burn.js — the burn-rate source quota-tripwire.js reads.
//
// Two things matter more than the arithmetic. First, the CONTRACT: the tripwire
// parses `windowCost` (finite number) and `windowStart` (parseable date) out of
// `--json`, and rejects anything else as source-unparseable. Second, the
// DIRECTION of error: an unknown model must be priced HIGH, never skipped. A
// tripwire that under-reports stays silent through the wall; one that
// over-reports cries early, and only the first is dangerous.
//
// Hermetic on CLAUDE_CONFIG_DIR. The developer's own transcripts are never read.
//
// Run: node tooling/test-quota-burn.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SUBJECT = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'quota-burn.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-burn-'));

let passed = 0;
const failures = [];
function check(name, cond, detail) {
    if (cond) { passed++; return; }
    failures.push(name + (detail ? '\n      -> ' + String(detail).slice(0, 300) : ''));
}
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;

let n = 0;
// Every argument after the first is another transcript file in the same
// config dir, for a response whose rows are split across files.
function fixture(rows, ...moreFiles) {
    const cfg = path.join(ROOT, 'cfg-' + (n++));
    const dir = path.join(cfg, 'projects', 'proj');
    fs.mkdirSync(dir, { recursive: true });
    [rows].concat(moreFiles).forEach((r, i) => fs.writeFileSync(path.join(dir, 't' + (i || '') + '.jsonl'),
        r.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8'));
    return cfg;
}

function run(cfg, argv) {
    // The cache lives in the fixture's config dir, never wherever the caller's env points.
    const env = Object.assign({}, process.env, { CLAUDE_CONFIG_DIR: cfg });
    delete env.QUOTA_BURN_CACHE;
    const r = spawnSync(process.execPath, [SUBJECT].concat(argv || ['--json']), { encoding: 'utf8', env });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { /* null */ }
    return { r, j };
}

// A timestamp comfortably inside the current window, whenever the suite runs:
// the window opens Wed 02:00 local, so "an hour ago" is always inside it except
// in the first hour after a reset. Derive it from the subject's own windowStart
// rather than guessing, so the suite cannot fail on a Wednesday morning.
const wsProbe = run(fixture([]), ['--json']).j;
const insideWindow = new Date(Date.parse(wsProbe.windowStart) + 3600 * 1000).toISOString();
const beforeWindow = new Date(Date.parse(wsProbe.windowStart) - 3600 * 1000).toISOString();

const row = (usage, model = 'claude-opus-5', ts = insideWindow) =>
    ({ timestamp: ts, message: { model, usage } });
// A row as Claude Code writes it: one per content block, each carrying the
// response's message id, its request id, and the whole response's usage.
const block = (id, usage) =>
    ({ timestamp: insideWindow, requestId: 'req_' + id, message: { id: 'msg_' + id, model: 'claude-opus-5', usage } });

// ------------------------------------------------------------- the contract

{
    const { r, j } = run(fixture([row({ output_tokens: 1000000 })]));
    check('exits 0', r.status === 0, r.stderr);
    check('emits windowCost as a finite number',
        typeof j?.windowCost === 'number' && Number.isFinite(j.windowCost), JSON.stringify(j));
    check('emits a parseable windowStart', !!Date.parse(j?.windowStart || ''), j?.windowStart);
    check('says the basis is not a bill', /NOT a subscription bill/.test(j?.basis || ''), j?.basis);
    // 1M output tokens on Opus 5 at $25/MTok.
    check('output priced at the published rate', near(j.windowCost, 25), j.windowCost);
}

// -------------------------------------------------------- the window boundary

{
    const ws = new Date(Date.parse(wsProbe.windowStart));
    check('the window opens on a Wednesday', ws.getDay() === 3, ws.toString());
    check('and at 02:00 local', ws.getHours() === 2 && ws.getMinutes() === 0, ws.toString());
    check('and is in the past', ws.getTime() <= Date.now(), ws.toString());
    check('and within the last 7 days',
        Date.now() - ws.getTime() < 7 * 86400000 + 3600000, ws.toString());
}

{
    // THE CORRECTNESS FILTER. --days narrows the FILE scan by mtime; only the
    // per-row timestamp decides what counts. A row written before the window
    // opened must not be billed to it however recently the file was touched.
    const cfg = fixture([
        row({ output_tokens: 1000000 }, 'claude-opus-5', beforeWindow),
        row({ output_tokens: 1000000 }, 'claude-opus-5', insideWindow),
    ]);
    const { j } = run(cfg);
    check('a row before the window is excluded', near(j.windowCost, 25), j.windowCost);
    check('and the population counts only in-window rows',
        j.population.usageRowsInWindow === 1, JSON.stringify(j.population));
}

// ------------------------------------------------------------ cache pricing

{
    // read 0.1x, write 1.25x at 5m, 2x at 1h, against Opus 5 input at $5/MTok.
    const { j } = run(fixture([row({
        input_tokens: 1000000,                     // 1M * 5          = 5
        cache_read_input_tokens: 1000000,          // 1M * 5 * 0.1    = 0.5
        cache_creation_input_tokens: 2000000,      // total creation
        cache_creation: { ephemeral_1h_input_tokens: 1000000, ephemeral_5m_input_tokens: 1000000 },
    })]));                                          // 1h: 1M*5*2 = 10, 5m: 1M*5*1.25 = 6.25
    check('input, cache read, and both cache-write TTLs priced correctly',
        near(j.windowCost, 5 + 0.5 + 10 + 6.25, 1e-6), j.windowCost);
}

{
    // The 1h multiplier is 2x, not 1.25x. Getting this wrong understates a long
    // session badly, and this fleet runs on the 1-hour TTL.
    const oneHour = run(fixture([row({
        cache_creation_input_tokens: 1000000,
        cache_creation: { ephemeral_1h_input_tokens: 1000000 },
    })])).j.windowCost;
    const fiveMin = run(fixture([row({
        cache_creation_input_tokens: 1000000,
        cache_creation: { ephemeral_5m_input_tokens: 1000000 },
    })])).j.windowCost;
    check('a 1h cache write costs 2x input', near(oneHour, 10, 1e-6), oneHour);
    check('a 5m cache write costs 1.25x input', near(fiveMin, 6.25, 1e-6), fiveMin);
    check('and the two differ', oneHour > fiveMin);
}

{
    // No TTL split at all: the total is priced at the cheaper 5m rate, which is
    // the only assumption the data supports.
    const { j } = run(fixture([row({ cache_creation_input_tokens: 1000000 })]));
    check('creation with no TTL split falls back to the 5m rate',
        near(j.windowCost, 6.25, 1e-6), j.windowCost);
}

// ------------------------------------------------- the direction of error

{
    // THE ASSERTION THAT MATTERS MOST. An unrecognised model must be priced at
    // the highest published rate — never skipped, never zero. Under-reporting is
    // how a tripwire stays silent through the wall it exists to warn about.
    const { j } = run(fixture([row({ output_tokens: 1000000 }, 'claude-something-unreleased')]));
    check('an unknown model is priced, not skipped', j.windowCost > 0, j.windowCost);
    check('and at the HIGHEST published rate, not the cheapest',
        near(j.windowCost, 50), j.windowCost);
    check('and the fallback is counted in the population',
        j.population.responsesPricedAtFallbackRate === 1, JSON.stringify(j.population));
}

{
    const { j } = run(fixture([row({ output_tokens: 1000000 }, 'claude-sonnet-5')]));
    check('a cheaper known model uses its own rate', near(j.windowCost, 10), j.windowCost);
}

{
    // Fast mode is the same model at premium rates. Pricing it as standard
    // under-reports, which is the dangerous direction.
    const { j } = run(fixture([row({ output_tokens: 1000000, speed: 'fast' }, 'claude-opus-5')]));
    check('fast mode is priced at its premium rate', near(j.windowCost, 50), j.windowCost);
}

// ------------------------------------------------- the current model family

// Every id a session can run today, with its rate per MTok: input, output,
// cache read. Both price tables must resolve each one KNOWN at exactly this
// rate. A new model id goes here first, and the suite fails until both tables
// carry it. Haiku 5.5 is [measured 2026-10-08] from Claude Code's own costUSD
// (costBasis "list"), the others are published. [measured 2026-11-17]
// claude-fable-5-2 was missing from both tables: agent-cost read it as $0 and
// quota-burn as the $10 / $50 fallback.
const CURRENT_MODELS = {
    'claude-opus-5-5': [4, 20, 0.20],
    'claude-sonnet-5-5': [2, 10, 0.20],
    'claude-fable-5-2': [8, 40, 0.20],
    'claude-fable-5-1': [10, 50, 0.25],
    'claude-haiku-5-5': [0.10, 0.50, 0.01],
};

{
    const burn = require(SUBJECT);
    const agentCost = require(path.resolve(__dirname, 'analyze-agent-cost.js'));
    const M = 1e6;
    const tables = {
        'quota-burn': (model, u) => { const p = burn.priceUsage(u, model); return { cost: p.cost, known: p.known }; },
        'analyze-agent-cost': (model, u) => {
            const bin = agentCost.blank();
            agentCost.addUsage(bin, u, model);
            return { cost: bin.cost, known: !!agentCost.priceOf(model) };
        },
    };
    for (const [table, price] of Object.entries(tables)) {
        for (const [model, [rin, rout, rread]] of Object.entries(CURRENT_MODELS)) {
            const i = price(model, { input_tokens: M });
            const o = price(model, { output_tokens: M });
            const r = price(model, { cache_read_input_tokens: M });
            check(`${table}: ${model} resolves known at ${rin}/${rout}/${rread}`,
                i.known && near(i.cost, rin) && near(o.cost, rout) && near(r.cost, rread),
                JSON.stringify({ i, o, r }));
        }
        // THE DEFECT THIS GUARDS: a prefix match gave claude-opus-5-5 the
        // Opus 5 rate and claude-haiku-5-5 the Fable rate.
        const dated = price('claude-haiku-4-5-20251001', { output_tokens: M });
        check(`${table}: a dated id takes its base row`, dated.known && near(dated.cost, 5), JSON.stringify(dated));
        const sibling = price('claude-opus-5-9', { output_tokens: M });
        check(`${table}: claude-opus-5-9 is not claimed by claude-opus-5`, !sibling.known, JSON.stringify(sibling));
    }
    const s5 = tables['analyze-agent-cost']('claude-sonnet-5', { output_tokens: M });
    check('analyze-agent-cost: claude-sonnet-5 at its published $10 output', near(s5.cost, 10), JSON.stringify(s5));
    const unknown = burn.ratesFor('claude-opus-5-9');
    check('an unknown sibling keeps the fail-loud Fable rate', !unknown.known && unknown.rates.out === 50,
        JSON.stringify(unknown));
}

// ------------------------------------------------ one API response, one price

{
    // THE DEFECT THIS GUARDS. A response with three content blocks is three
    // transcript rows, and each repeats the response's usage. [measured
    // 2026-09-29] summing rows put 60.4% of the cost on repeats, so the weekly
    // figure read about 2.5x the real spend.
    const u = { input_tokens: 1000000, output_tokens: 1000000 };   // 5 + 25
    const { j } = run(fixture([block('a', u), block('a', u), block('a', u)]));
    check('three blocks of one response are priced once', near(j.windowCost, 30, 1e-6), j.windowCost);
    check('and the population counts rows and responses apart',
        j.population.usageRowsInWindow === 3 && j.population.responsesInWindow === 1
        && j.population.repeatedRows === 2, JSON.stringify(j.population));
    check('and says what one priced unit is', j.measure === 'response', j.measure);
}

{
    // The first row of a response is a streaming partial: its output count is
    // a few tokens, and only the final row carries the real one.
    const partial = { input_tokens: 1000000, output_tokens: 8 };
    const final = { input_tokens: 1000000, output_tokens: 1000000 };
    const { j } = run(fixture([block('p', partial), block('p', final)]));
    check('a partial then a final row prices the final one', near(j.windowCost, 30, 1e-6), j.windowCost);
}

{
    // A resumed or subagent transcript copies rows into another file, and the
    // partial copy can be read AFTER the final row. The row with the most
    // output wins, whatever order the files are read in.
    const partial = { input_tokens: 1000000, output_tokens: 8 };
    const final = { input_tokens: 1000000, output_tokens: 1000000 };
    const { j } = run(fixture([block('x', final)], [block('x', partial)]));
    check('a partial copy read after the final row does not replace it',
        near(j.windowCost, 30, 1e-6), j.windowCost);
    check('and one response across two files is priced once',
        j.population.responsesInWindow === 1 && j.population.transcriptsRead === 2, JSON.stringify(j.population));
}

{
    // Two responses are two prices, even with identical usage.
    const u = { output_tokens: 1000000 };
    const { j } = run(fixture([block('one', u), block('two', u)]));
    check('two distinct responses are both priced', near(j.windowCost, 50), j.windowCost);
}

{
    // A row with a message id and no request id still belongs to its response.
    const u = { output_tokens: 1000000 };
    const noReq = (id) => ({ timestamp: insideWindow, message: { id, model: 'claude-opus-5', usage: u } });
    const { j } = run(fixture([noReq('msg_r'), noReq('msg_r')]));
    check('a message id alone is enough to dedupe', near(j.windowCost, 25), j.windowCost);
    check('and those rows are not reported as unkeyed',
        j.population.rowsWithoutResponseId === 0, JSON.stringify(j.population));
}

{
    // Neither id: nothing says two rows are one response, so each is priced
    // and the count of them is reported. Undercounting is the unsafe direction.
    const { j } = run(fixture([row({ output_tokens: 1000000 }), row({ output_tokens: 1000000 })]));
    check('rows with no response id are each priced', near(j.windowCost, 50), j.windowCost);
    check('and counted as rows without a response id',
        j.population.rowsWithoutResponseId === 2 && j.population.responsesInWindow === 2,
        JSON.stringify(j.population));
}

// ---------------------------------------------------------- degenerate input

{
    const { r, j } = run(fixture([]));
    check('an empty transcript yields a real zero, not a crash',
        r.status === 0 && j.windowCost === 0, r.stderr);
    check('and reports the population it scanned',
        j.population && typeof j.population.usageRowsInWindow === 'number', JSON.stringify(j?.population));
}

{
    const cfg = fixture([row({ output_tokens: 1000000 })]);
    fs.appendFileSync(path.join(cfg, 'projects', 'proj', 't.jsonl'), '{ torn\n', 'utf8');
    const { j } = run(cfg);
    check('a torn line is skipped and the rest still priced', near(j.windowCost, 25), j.windowCost);
}

{
    // No projects directory at all. Zero is honest here — there are no
    // transcripts — and it must not throw.
    const cfg = path.join(ROOT, 'empty-cfg');
    fs.mkdirSync(cfg, { recursive: true });
    const { r, j } = run(cfg);
    check('a missing projects directory exits 0 with zero cost',
        r.status === 0 && j.windowCost === 0, r.stderr);
}

{
    // A row with no usage block is not a priced row.
    const cfg = fixture([{ timestamp: insideWindow, message: { model: 'claude-opus-5' } }]);
    const { j } = run(cfg);
    check('a row without usage is ignored', j.windowCost === 0 && j.population.usageRowsInWindow === 0,
        JSON.stringify(j.population));
}

// ------------------------------------------------- advisor iterations

{
    // An advisor call rides inside the executor's response as an
    // usage.iterations[] entry of type advisor_message, with its own model. The
    // top-level usage is the executor's iterations only, so the advisor is extra
    // spend at the advisor's rate. The "message" iteration repeats the top level
    // and must not be counted twice.
    const top = { input_tokens: 0, output_tokens: 1e6 };
    const usage = Object.assign({}, top, { iterations: [
        Object.assign({ type: 'message' }, top),
        { type: 'advisor_message', model: 'claude-fable-5-2', input_tokens: 1e6, output_tokens: 1e6 },
    ] });
    const cfg = fixture([
        { timestamp: insideWindow, requestId: 'req_adv', message: { id: 'msg_adv', model: 'claude-opus-5-5', usage } },
        // A second content-block row of the same response: still one advisor call.
        { timestamp: insideWindow, requestId: 'req_adv', message: { id: 'msg_adv', model: 'claude-opus-5-5', usage } },
    ]);
    const { r, j } = run(cfg);
    const exec = j && j.byModel['claude-opus-5-5'];
    const adv = j && j.byModel['claude-fable-5-2'];
    check('an advisor_message iteration is priced at its own model ($8 in + $40 out = $48)',
        j && near(adv, 48, 1e-6), r.stdout + r.stderr);
    check('the window cost is executor plus advisor, the message iteration not counted twice',
        j && near(j.windowCost, exec + 48, 1e-6) && near(exec, 20, 1e-6), JSON.stringify(j && j.byModel));
    check('the advisor call is counted once per API response',
        j && j.population.advisorIterations === 1 && j.population.advisorIterationsPricedAtFallbackRate === 0,
        JSON.stringify(j && j.population));
}

{
    const usage = { input_tokens: 0, output_tokens: 0, iterations: [
        { type: 'advisor_message', model: 'claude-advisor-9', input_tokens: 0, output_tokens: 1e6 },
    ] };
    const { j } = run(fixture([row(usage, 'claude-opus-5-5')]));
    check('an advisor call on an unknown model is priced HIGH and counted as fallback',
        j && near(j.byModel['claude-advisor-9'], 50, 1e-6) && j.population.advisorIterationsPricedAtFallbackRate === 1,
        JSON.stringify(j));
}

// ------------------------------------------- reading only what was appended
//
// THE DEFECT THIS GUARDS. `[measured 2026-12-11]` a whole-file read of every
// transcript in the window took 42 to 65 s and about 3 GB per fleet-notify
// pass, and four files over Node's string limit were counted unreadable, so
// their spend was missing. Each file is now read from the offset its last run
// stopped at. The cost of every case below is also computed by hand, so a
// cache that agrees with --no-cache because both are wrong still fails.

const tfile = (cfg, i = '') => path.join(cfg, 'projects', 'proj', 't' + i + '.jsonl');
const line = (x) => JSON.stringify(x) + '\n';
const cacheFile = (cfg) => path.join(cfg, 'quota-burn-cache.json');
const sameResult = (a, b) => a && b && a.windowCost === b.windowCost
    && JSON.stringify(a.byModel) === JSON.stringify(b.byModel)
    && ['usageRowsInWindow', 'responsesInWindow', 'rowsWithoutResponseId', 'advisorIterations']
        .every((k) => a.population[k] === b.population[k]);

{
    // Every field the price reads, fast mode and an advisor call, so a cached
    // row that dropped one is priced differently from the file.
    const full = {
        input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6,
        cache_creation_input_tokens: 2e6,
        cache_creation: { ephemeral_1h_input_tokens: 1e6, ephemeral_5m_input_tokens: 1e6 },
        speed: 'fast', service_tier: 'standard',
        iterations: [{ type: 'message', output_tokens: 1e6 },
            { type: 'advisor_message', model: 'claude-fable-5-2', input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6 }],
    };
    const cfg = fixture([block('a', { input_tokens: 1e6, output_tokens: 8 }), block('b', full)]);
    const cold = run(cfg).j;
    check('a first run reads the whole file and writes a cache',
        cold && cold.population.bytesRead === fs.statSync(tfile(cfg)).size
        && cold.population.transcriptsContinuedFromCache === 0 && fs.existsSync(cacheFile(cfg)),
        JSON.stringify(cold && cold.population));
    // The final row of response a, and a new response c.
    const appended = line(block('a', { input_tokens: 1e6, output_tokens: 1e6 })) + line(block('c', { output_tokens: 1e6 }));
    fs.appendFileSync(tfile(cfg), appended, 'utf8');
    const warm = run(cfg).j;
    const whole = run(cfg, ['--json', '--no-cache']).j;
    // a: 5 + 25. b at the Opus 5 fast rate ($10 / $50): input 10, read 1,
    // 5m write 12.5, 1h write 20, output 50. Its advisor at Fable 5.2: 8 + 40
    // + 0.2. c: 25.
    check('a warm run prices the cached rows and the appended ones at the hand-computed total',
        warm && near(warm.windowCost, 30 + 93.5 + 48.2 + 25, 1e-6), JSON.stringify(warm));
    check('and agrees exactly with a read from byte 0', sameResult(warm, whole),
        JSON.stringify({ warm, whole }));
    check('a warm run reads only the appended bytes',
        warm && warm.population.transcriptsContinuedFromCache === 1
        && warm.population.bytesRead === Buffer.byteLength(appended), JSON.stringify(warm && warm.population));
}

{
    // Independent of the subject's own byte count: an in-place edit BEFORE the
    // cached offset is invisible to a run that continues from it, and visible
    // to one that reads from 0. Transcripts are append-only, so this edit never
    // happens for real. Here it proves which bytes were read.
    const cfg = fixture([block('p', { output_tokens: 1000000 }), block('q', { output_tokens: 1000000 })]);
    run(cfg);
    const text = fs.readFileSync(tfile(cfg), 'utf8');
    const edited = text.replace('"output_tokens":1000000', '"output_tokens":3000000');
    fs.writeFileSync(tfile(cfg), edited + line(block('r', { output_tokens: 1000000 })), 'utf8');
    const whole = run(cfg, ['--json', '--no-cache']).j;
    check('control: the edit is real, a read from byte 0 prices p at 3M output',
        edited !== text && whole && near(whole.windowCost, 75 + 25 + 25), JSON.stringify(whole));
    const warm = run(cfg).j;
    check('bytes before the cached offset are not read again',
        warm && near(warm.windowCost, 25 + 25 + 25), JSON.stringify(warm));
}

{
    // A file rewritten with other content is read again from 0.
    const cfg = fixture([block('s', { output_tokens: 1000000 })]);
    run(cfg);
    fs.writeFileSync(tfile(cfg), line(block('t', { output_tokens: 2000000 })) + line(block('u', { output_tokens: 1000000 })), 'utf8');
    const warm = run(cfg).j;
    check('a rewritten file is read from 0, not continued',
        warm && near(warm.windowCost, 75) && warm.population.transcriptsContinuedFromCache === 0,
        JSON.stringify(warm));
}

{
    const cfg = fixture([block('v', { output_tokens: 1000000 }), block('w', { output_tokens: 1000000 })]);
    run(cfg);
    fs.writeFileSync(tfile(cfg), line(block('v', { output_tokens: 1000000 })), 'utf8');
    const warm = run(cfg).j;
    check('a file shorter than its cached offset is read from 0',
        warm && near(warm.windowCost, 25) && warm.population.transcriptsContinuedFromCache === 0, JSON.stringify(warm));
}

{
    // A row still being written has no newline yet. It is priced, as a
    // whole-file read prices it, and read again once its line is complete,
    // never counted twice.
    const cfg = fixture([]);
    fs.writeFileSync(tfile(cfg), line(block('x1', { output_tokens: 1000000 }))
        + JSON.stringify(block('x2', { output_tokens: 1000000 })), 'utf8');
    const first = run(cfg).j;
    check('a last line with no newline is priced', first && near(first.windowCost, 50), JSON.stringify(first));
    fs.appendFileSync(tfile(cfg), '\n' + line(block('x3', { output_tokens: 1000000 })), 'utf8');
    const second = run(cfg).j;
    check('and is counted once after its newline arrives',
        second && near(second.windowCost, 75) && second.population.usageRowsInWindow === 3
        && second.population.transcriptsContinuedFromCache === 1, JSON.stringify(second));
}

{
    // A cache written in another window is read as none.
    const cfg = fixture([block('y', { output_tokens: 1000000 })]);
    run(cfg);
    let c = null;
    try { c = JSON.parse(fs.readFileSync(cacheFile(cfg), 'utf8')); } catch { /* reported below */ }
    check('a run writes its cache beside the config', c && Number.isFinite(c.windowStart), cacheFile(cfg));
    if (c) {
        c.windowStart -= 7 * 86400000;
        fs.writeFileSync(cacheFile(cfg), JSON.stringify(c));
    }
    const warm = run(cfg).j;
    check('a cache from another window is ignored',
        warm && near(warm.windowCost, 25) && warm.population.transcriptsContinuedFromCache === 0, JSON.stringify(warm));
}

{
    // One line longer than the 8 MB read chunk, with two-byte characters on
    // the chunk boundary, then a normal row.
    const big = Object.assign(block('z1', { output_tokens: 1000000 }), { pad: 'é'.repeat(5 * 1024 * 1024) });
    const cfg = fixture([big, block('z2', { output_tokens: 1000000 })]);
    const warmless = run(cfg, ['--json', '--no-cache']).j;
    check('a line longer than one read chunk is read whole',
        warmless && near(warmless.windowCost, 50) && warmless.population.usageRowsInWindow === 2, JSON.stringify(warmless));
}

// -------------------------------------------------------------------- report

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* leave it */ }

const total = passed + failures.length;
if (failures.length) {
    console.error(`quota-burn: ${passed}/${total} passed, ${failures.length} FAILED\n`);
    for (const f of failures) console.error('  x ' + f);
    process.exit(1);
}
console.log(`quota-burn: ${passed}/${total} passed: the tripwire contract, the Wed 02:00 window, cache TTL rates, one price per API response, and pricing an unknown model HIGH`);
