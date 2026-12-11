#!/usr/bin/env node
'use strict';
/**
 * List-price-equivalent spend for the current weekly quota window.
 *
 * WHY THIS EXISTS IN THE PLUGIN. `quota-tripwire.js` spawns a burn-rate source
 * as `node <source> --json --days 0` and reads `windowCost` and `windowStart`
 * out of the JSON. It defaulted to `~/.claude/scripts/quota-burn.js`, a path
 * outside every plugin. `[measured 2026-08-28]` that file existed on no machine
 * here and in no repo, so `--status` read `FAILED code=source-missing` and the
 * tripwire could never fire — while **silence is the tripwire's success signal**.
 * An alarm that cannot ring looks exactly like one with nothing to report.
 *
 * Shipping the source means the alarm works by install rather than by luck.
 *
 * WHAT IT MEASURES, AND WHAT IT DOES NOT. This is a list-price EQUIVALENT: what
 * the same tokens would cost through the API at published rates. It is NOT the
 * subscription price and NOT a bill. It is a comparable number for "how much of
 * the week's headroom is gone", which is exactly what a tripwire needs and the
 * only thing that can be computed from transcripts.
 *
 *   node quota-burn.js --json            machine-readable, this window
 *   node quota-burn.js --json --days 0   same; --days narrows the FILE scan only
 *   node quota-burn.js                   human summary, per model
 *   node quota-burn.js --json --no-cache read every transcript from byte 0
 *
 * IT READS ONLY WHAT WAS APPENDED SINCE ITS LAST RUN. `[measured 2026-12-11]`
 * the window held 651 transcripts and 8.7 GB, and a whole-file read of each one
 * took 42 to 65 s and about 3 GB on every fleet-notify pass. Four files over
 * Node's string limit (730 MB to 1.3 GB) threw ERR_STRING_TOO_LONG and were
 * counted unreadable, so their spend was missing from the total. A transcript
 * is append-only, so each file is now read in chunks from the byte offset the
 * last run stopped at, and its best row per response is kept in a cache
 * (quota-burn-cache.json beside the tripwire state). A file that shrank, or
 * whose bytes before that offset changed, is read again from 0. A tail read
 * like fleet-status's would be wrong here: a row anywhere in the file can be
 * inside the window.
 */
const fs = require('fs');
const path = require('path');
const claudePaths = require('./claude-paths.js');

const argv = process.argv.slice(2);
const has = (n) => argv.includes('--' + n);
const val = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const CFG = claudePaths.configDir();
const PROJECTS = path.join(CFG, 'projects');
const CACHE = process.env.QUOTA_BURN_CACHE || path.join(CFG, 'quota-burn-cache.json');
// Bump when a cached row's shape or meaning changes: an old cache is then read as none.
const CACHE_VERSION = 1;
const CHUNK = 8 * 1024 * 1024;
// Bytes kept from just before a file's cached offset, compared on the next run.
const FINGERPRINT = 64;
// A first run reads every byte, so it saves progress this often: a run the
// tripwire's timeout kills still leaves the next run less to read.
const CHECKPOINT_MS = 15000;

// Published per-MTok rates. Cache multipliers are applied to the INPUT rate:
// read 0.1x, write 1.25x at the 5-minute TTL and 2x at the 1-hour TTL.
// [verified 2026-08-28 against the claude-api skill's pricing tables]
// `read` overrides the 0.1x read multiplier where the published read rate
// differs from it. Haiku 5.5 is [measured 2026-10-08] from Claude Code's own
// costUSD (costBasis "list"), not published. Fable 5.2 is the skill's published
// table (cached 2026-11-03): $8 / $40, cache reads $0.20.
//
// The 1h write multiplier is not decoration here: sessions on the 1-hour TTL pay
// 2x on every cache write, and treating those as 1.25x understates a long
// session's cost by a wide margin.
const RATES = {
    'claude-fable-5-2': { in: 8, out: 40, read: 0.20 },
    'claude-fable-5-1': { in: 10, out: 50, read: 0.25 },
    'claude-opus-5-5': { in: 4, out: 20, read: 0.20 },
    'claude-sonnet-5-5': { in: 2, out: 10, read: 0.20 },
    'claude-haiku-5-5': { in: 0.10, out: 0.50, read: 0.01 },
    'claude-fable-5': { in: 10, out: 50 },
    'claude-mythos-5': { in: 10, out: 50 },
    'claude-opus-5': { in: 5, out: 25 },
    'claude-opus-4-8': { in: 5, out: 25 },
    'claude-opus-4-7': { in: 5, out: 25 },
    'claude-opus-4-6': { in: 5, out: 25 },
    'claude-sonnet-5': { in: 2, out: 10 },
    'claude-sonnet-4-6': { in: 3, out: 15 },
    'claude-haiku-4-5': { in: 1, out: 5 },
};
// Fast mode runs Opus 5 at premium rates. usage.speed reports which ran.
const FAST_RATES = { 'claude-opus-5': { in: 10, out: 50 }, 'claude-opus-4-8': { in: 10, out: 50 } };

const CACHE_READ_MULT = 0.1;
const CACHE_WRITE_5M_MULT = 1.25;
const CACHE_WRITE_1H_MULT = 2;

// The priced unit. A source that prints no `measure` summed every usage row.
const MEASURE = 'response';

/**
 * A row claims a model only when the id equals it or adds a date suffix
 * (claude-haiku-4-5-20251001). A bare prefix gave claude-opus-5-5 the Opus 5
 * rate, and a family's next version is not the same price.
 */
const claims = (key, model) => model === key
    || (model.startsWith(key) && /^-20\d+$/.test(model.slice(key.length)));

/**
 * An UNKNOWN model is priced at the most expensive published rate, not skipped
 * and not zero. A tripwire that under-reports is worse than one that over-
 * reports: the first stays silent through the wall, the second cries early.
 */
function ratesFor(model, speed) {
    if (!model) return { rates: RATES['claude-fable-5'], known: false };
    if (speed === 'fast' && FAST_RATES[model]) return { rates: FAST_RATES[model], known: true };
    const key = Object.keys(RATES).find((k) => claims(k, model));
    if (key) return { rates: RATES[key], known: true };
    return { rates: RATES['claude-fable-5'], known: false };
}

/**
 * The weekly window opens Wednesday 02:00 LOCAL. Computed by walking back from
 * today rather than by arithmetic on epoch milliseconds, so it stays correct
 * across a DST transition — a fixed 7*24h subtraction is wrong by an hour twice
 * a year, and being wrong about when the window opened silently mis-scopes
 * every number below it.
 */
function windowStart(now = new Date()) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 2, 0, 0, 0);
    // 3 = Wednesday. Walk back to the most recent Wednesday 02:00 at or before now.
    while (d.getDay() !== 3 || d.getTime() > now.getTime()) {
        d.setDate(d.getDate() - 1);
        d.setHours(2, 0, 0, 0);
    }
    return d;
}

/**
 * Price ONE transcript usage block at list price, split by token class.
 *
 * Exported so work-cost.js prices a row with this table rather than a copy of
 * it: two price tables drift apart, and then the tripwire and the per-PR cost
 * disagree about the same row. `tokens.cacheWrite` is both TTLs together.
 */
function priceUsage(u, model) {
    const { rates, known } = ratesFor(model, u.speed);
    const cc = u.cache_creation || {};
    const w1h = cc.ephemeral_1h_input_tokens || 0;
    // Any creation not attributed to the 1h bucket is priced at the 5m
    // rate. When the split is absent entirely, cache_creation_input_tokens
    // is the total and all of it lands here: the cheaper assumption, and
    // the only one the data supports.
    const w5m = Math.max(0, (u.cache_creation_input_tokens || 0) - w1h)
        || (cc.ephemeral_5m_input_tokens || 0);
    const input = u.input_tokens || 0;
    const cacheRead = u.cache_read_input_tokens || 0;
    const output = u.output_tokens || 0;
    const cost = (
        input * rates.in
        + cacheRead * (rates.read ?? rates.in * CACHE_READ_MULT)
        + w5m * rates.in * CACHE_WRITE_5M_MULT
        + w1h * rates.in * CACHE_WRITE_1H_MULT
        + output * rates.out
    ) / 1e6;
    return { cost, known, tokens: { input, output, cacheWrite: w5m + w1h, cacheRead } };
}

/**
 * The key of the API response a usage row belongs to, or null.
 *
 * Claude Code writes one transcript row per content block, and every row of a
 * response repeats that response's usage. [measured 2026-09-29] over two days,
 * 14,361 of 24,421 usage rows were repeats and 60.4% of the summed cost, so a
 * sum over rows read about 2.5x the real spend. A response is its message id
 * plus its request id. A row with neither cannot be matched to a response and
 * is counted on its own.
 */
function responseKey(j) {
    const id = (j.message && j.message.id) || '';
    const req = j.requestId || '';
    return id || req ? id + '|' + req : null;
}

/** The advisor_message entries of a usage block's iterations, or []. */
function advisorIterationsOf(u) {
    return Array.isArray(u.iterations)
        ? u.iterations.filter((it) => it && it.type === 'advisor_message')
        : [];
}

/**
 * A usage block cut down to the fields priceUsage reads, for the cache. Advisor
 * iterations keep their model; every other iteration is dropped, as the
 * pricing loop never reads it. Every field priceUsage reads must be listed here.
 */
const PRICED = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'speed'];
function slimUsage(u) {
    const s = {};
    for (const k of PRICED) if (u[k] !== undefined) s[k] = u[k];
    const cc = u.cache_creation;
    if (cc && (cc.ephemeral_1h_input_tokens !== undefined || cc.ephemeral_5m_input_tokens !== undefined)) {
        s.cache_creation = {};
        if (cc.ephemeral_1h_input_tokens !== undefined) s.cache_creation.ephemeral_1h_input_tokens = cc.ephemeral_1h_input_tokens;
        if (cc.ephemeral_5m_input_tokens !== undefined) s.cache_creation.ephemeral_5m_input_tokens = cc.ephemeral_5m_input_tokens;
    }
    const adv = advisorIterationsOf(u);
    if (adv.length) s.iterations = adv.map((it) => Object.assign(slimUsage(it), { type: it.type, model: it.model }));
    return s;
}

function* transcripts(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* transcripts(p);
        else if (e.isFile() && e.name.endsWith('.jsonl')) yield p;
    }
}

/**
 * Fold one transcript line into a file's entry. One entry per API response,
 * and the row kept is the one with the most output, the later on a tie. Every
 * row repeats the same input and cache usage, but an early row is a streaming
 * partial: [measured 2026-09-30] 8 output tokens where the final row of the
 * same response said 549. "Keep the last row" is not enough, because a resumed
 * or subagent transcript copies rows into another file, and 2,773 times in 7
 * days the partial copy was read after the final.
 */
function foldLine(entry, line, wsMs) {
    let j; try { j = JSON.parse(line); } catch { return; }
    const u = j && j.message && j.message.usage;
    if (!u) return;
    // Only rows inside the window count. The file-level mtime filter is a
    // speed optimisation; THIS is the correctness filter.
    const t = Date.parse(j.timestamp || j.message.timestamp || '');
    if (!t || t < wsMs) return;
    entry.rows++;
    const key = responseKey(j);
    if (!key) entry.unkeyed++;
    const kept = key && entry.best.get(key);
    if (kept && (u.output_tokens || 0) < (kept.u.output_tokens || 0)) return;
    // A row with no response id is its own response, keyed apart from every other.
    // --no-cache prices the usage block as written, so it stays a reference
    // that a field missing from slimUsage cannot move.
    entry.best.set(key || '\u0000' + entry.rows, { u: has('no-cache') ? u : slimUsage(u), model: j.message.model || null });
}

/**
 * Read a file from byte `from` in chunks, folding each complete line into
 * `entry`. Returns the offset after the last newline, and the bytes after it:
 * an unfinished line, which the next run reads again once it is complete. A
 * newline byte never occurs inside a UTF-8 sequence, so splitting on it is safe.
 */
let chunkBuf = null;   // one read buffer for the whole run, not one per file
function readFrom(f, from, entry, wsMs) {
    const fd = fs.openSync(f, 'r');
    const buf = chunkBuf || (chunkBuf = Buffer.allocUnsafe(CHUNK));
    let pos = from, done = from, pending = [];
    const take = (b) => { if (b.indexOf('"usage"') >= 0) foldLine(entry, b.toString('utf8'), wsMs); };
    try {
        for (;;) {
            const n = fs.readSync(fd, buf, 0, CHUNK, pos);
            if (n <= 0) break;
            // Only the n bytes read this time: the rest of the buffer is stale.
            const got = buf.subarray(0, n);
            let start = 0, nl;
            while ((nl = got.indexOf(10, start)) >= 0) {
                const piece = got.subarray(start, nl);
                take(pending.length ? Buffer.concat([...pending, piece]) : piece);
                pending = [];
                start = nl + 1;
                done = pos + start;
            }
            if (start < n) pending.push(Buffer.from(got.subarray(start)));
            pos += n;
        }
    } finally { fs.closeSync(fd); }
    return { done, read: pos - from, rest: pending.length ? Buffer.concat(pending) : null };
}

/** The FINGERPRINT bytes ending at `end`, base64, or '' at offset 0. */
function fingerprint(f, end) {
    const len = Math.min(FINGERPRINT, end);
    if (!len) return '';
    const fd = fs.openSync(f, 'r');
    try {
        const b = Buffer.alloc(len);
        fs.readSync(fd, b, 0, len, end - len);
        return b.toString('base64');
    } finally { fs.closeSync(fd); }
}

const freshEntry = () => ({ offset: 0, fp: '', rows: 0, unkeyed: 0, best: new Map() });

function readCache(wsMs) {
    try {
        const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
        // A cache from another window, layout or projects dir is read as none.
        if (c.version !== CACHE_VERSION || c.windowStart !== wsMs || c.projects !== PROJECTS) return new Map();
        return new Map(Object.entries(c.files).map(([f, e]) => [f, Object.assign(e, { best: new Map(e.best) })]));
    } catch { return new Map(); }
}

function writeCache(wsMs, files) {
    const out = { version: CACHE_VERSION, windowStart: wsMs, projects: PROJECTS, files: {} };
    for (const [f, e] of files) out.files[f] = { offset: e.offset, fp: e.fp, rows: e.rows, unkeyed: e.unkeyed, best: [...e.best] };
    const tmp = CACHE + '.' + process.pid + '.tmp';
    try {
        fs.mkdirSync(path.dirname(CACHE), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(out));
        fs.renameSync(tmp, CACHE);
    } catch { try { fs.unlinkSync(tmp); } catch { /* never written */ } }
}

/**
 * One file's entry, reusing the cached one when the file only grew since it:
 * not shorter than the cached offset, and the bytes just before that offset
 * unchanged. Returns the entry to cache and the view to price, which differ
 * only when the file ends in a line with no newline yet. That line is priced
 * this run, as a whole-file read would, and never cached.
 */
function scanFile(f, size, cached, wsMs, stats) {
    let entry = freshEntry();
    // An entry at offset 0 has nothing to continue from, so it is read as new.
    if (cached && cached.offset > 0 && cached.offset <= size && fingerprint(f, cached.offset) === cached.fp) {
        entry = { offset: cached.offset, fp: cached.fp, rows: cached.rows, unkeyed: cached.unkeyed, best: new Map(cached.best) };
    }
    const continued = entry.offset > 0;
    // An unchanged file is not opened again.
    if (entry.offset === size) { if (continued) stats.cacheHits++; return { entry, view: entry }; }
    const { done, read, rest } = readFrom(f, entry.offset, entry, wsMs);
    stats.bytesRead += read;
    if (done !== entry.offset) entry.fp = fingerprint(f, done);
    entry.offset = done;
    // Counted once the read succeeded, so a file that throws is only unreadable.
    if (continued) stats.cacheHits++;
    let view = entry;
    if (rest && rest.indexOf('"usage"') >= 0) {
        view = { rows: entry.rows, unkeyed: entry.unkeyed, best: new Map(entry.best) };
        foldLine(view, rest.toString('utf8'), wsMs);
    }
    return { entry, view };
}

function main() {
    const ws = windowStart();
    const wsMs = ws.getTime();
    // --days narrows the FILE scan by mtime. It is a speed change only, and safe:
    // a transcript untouched since the window opened holds no rows inside it.
    const days = parseFloat(val('days', ''));
    const mtimeFloor = Number.isFinite(days) && days >= 0
        ? Math.min(wsMs, Date.now() - days * 86400000) : wsMs;

    const useCache = !has('no-cache');
    const cache = useCache ? readCache(wsMs) : new Map();
    const next = new Map();
    const stats = { cacheHits: 0, bytesRead: 0 };
    let lastSave = Date.now();

    let files = 0, skipped = 0, rows = 0, unreadable = 0, unknownModel = 0, unkeyed = 0;
    const responses = new Map();

    for (const f of transcripts(PROJECTS)) {
        let st;
        try { st = fs.statSync(f); } catch { unreadable++; continue; }
        if (st.mtimeMs < mtimeFloor) { skipped++; continue; }
        files++;
        let view;
        try {
            const r = scanFile(f, st.size, cache.get(f), wsMs, stats);
            next.set(f, r.entry);
            view = r.view;
        } catch { unreadable++; continue; }
        rows += view.rows;
        unkeyed += view.unkeyed;
        // The same rule across files as within one: most output wins, the later on a tie.
        for (const [k, v] of view.best) {
            const key = k.charCodeAt(0) === 0 ? f + k : k;
            const kept = responses.get(key);
            if (kept && (v.u.output_tokens || 0) < (kept.u.output_tokens || 0)) continue;
            responses.set(key, v);
        }
        if (useCache && Date.now() - lastSave > CHECKPOINT_MS) {
            writeCache(wsMs, new Map([...cache, ...next]));
            lastSave = Date.now();
        }
    }
    if (useCache) writeCache(wsMs, next);

    const byModel = new Map();
    let cost = 0, advisorIterations = 0, advisorUnknownModel = 0;
    for (const { u, model } of responses.values()) {
        const { cost: c, known } = priceUsage(u, model);
        if (!known) unknownModel++;
        cost += c;
        const k = model || '(unknown)';
        byModel.set(k, (byModel.get(k) || 0) + c);
        // Advisor calls ride inside the executor's response as
        // usage.iterations[] entries of type advisor_message, each with its own
        // model. The top-level usage is the sum of the NON-advisor iterations
        // only ([measured 2026-11-18] 1,061 of 1,061 rows), so advisor tokens
        // are extra spend, priced at the advisor's model, never the executor's.
        for (const it of advisorIterationsOf(u)) {
            const a = priceUsage(it, it.model || null);
            advisorIterations++;
            if (!a.known) advisorUnknownModel++;
            cost += a.cost;
            const ak = it.model || '(unknown)';
            byModel.set(ak, (byModel.get(ak) || 0) + a.cost);
        }
    }

    const population = {
        transcriptsRead: files, transcriptsSkippedByMtime: skipped,
        usageRowsInWindow: rows,
        responsesInWindow: responses.size,
        repeatedRows: rows - responses.size,
        rowsWithoutResponseId: unkeyed,
        unreadable, responsesPricedAtFallbackRate: unknownModel,
        advisorIterations, advisorIterationsPricedAtFallbackRate: advisorUnknownModel,
        // How much this run read: a file continued from the cache reads only
        // what was appended. bytesRead near the window's total means a cold run.
        transcriptsContinuedFromCache: stats.cacheHits, bytesRead: stats.bytesRead,
        cache: useCache ? CACHE : 'off (--no-cache)',
    };

    if (has('json')) {
        process.stdout.write(JSON.stringify({
            windowCost: cost,
            windowStart: ws.toISOString(),
            currency: 'USD',
            basis: 'list-price equivalent; NOT a subscription bill',
            // What one priced unit is. quota-tripwire.js stores this beside
            // every sample and calibration point and never mixes two measures:
            // a sum over rows reads 2.3x to 2.5x a sum over responses.
            measure: MEASURE,
            byModel: Object.fromEntries(byModel),
            population,
        }) + '\n');
        return;
    }

    console.log('QUOTA BURN — list-price equivalent, NOT a bill');
    console.log('  window opened : ' + ws.toISOString() + '  (Wed 02:00 local)');
    console.log('  window cost   : $' + cost.toFixed(2));
    console.log('  population    : ' + responses.size + ' API response(s) from ' + rows
        + ' usage row(s) in window (' + (rows - responses.size) + ' repeated a response, '
        + unkeyed + ' had no response id and count alone), ' + files
        + ' transcript(s) read, ' + skipped + ' skipped by mtime, ' + unreadable + ' unreadable');
    console.log('  advisor calls : ' + advisorIterations + ' advisor iteration(s) priced at their own model');
    if (unknownModel || advisorUnknownModel) {
        console.log('  !! ' + (unknownModel + advisorUnknownModel)
            + ' response(s) or advisor call(s) had an unrecognised model and were priced at the');
        console.log('     HIGHEST published rate. Over-reporting is the safe direction for a tripwire.');
    }
    console.log('');
    for (const [m, c] of [...byModel.entries()].sort((a, b) => b[1] - a[1])) {
        console.log('  ' + String(m).padEnd(24) + ' $' + c.toFixed(2));
    }
}

// Behind require.main so work-cost.js can require the price table without
// running a window scan in its own process.
if (require.main === module) main();
module.exports = { priceUsage, ratesFor, windowStart, transcripts, responseKey, advisorIterationsOf };
