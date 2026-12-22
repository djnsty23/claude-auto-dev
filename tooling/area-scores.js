#!/usr/bin/env node
'use strict';
/**
 * area-scores.js - the eight weakest areas of the setup, each as a number with a test.
 *
 *   node tooling/area-scores.js --days 7 --json
 *   node tooling/scorecard.js --days 7 --json      (hands over to this file)
 *   node tooling/area-scores.js --days 30 --until 2026-12-22
 *
 * WHY THIS EXISTS. The December audit measured each number by hand, and an earlier
 * readiness score fell without anyone noticing, because nothing ran it again. Here
 * "10" is a test that passes or fails, so nobody estimates it.
 *
 * THE SCORE
 *   A number scores 10 x target / now, or 10 x now / target when more is better,
 *   rounded down. The weakest part of an area counts. A yes-or-no part that fails caps
 *   the area at 5. An area is 10 only when every part passes, and only when the window
 *   is at least as long as the test asks for: a shorter window stops at 9.
 *   A number that could not be measured is `unknown`, never 0 and never 10. A yes-or-no
 *   part nobody proved makes the area `unknown` when its answer would change the score.
 *
 * YES-OR-NO PARTS. A script cannot see that a planted bad command is still refused, or
 * that a speed-up kept every test. Those come from a proofs file,
 * ~/.claude/autodev/scorecard/proofs.json, one entry per part:
 *   { "guards-refuse": { "ok": true, "at": "2026-12-22T10:00:00Z" } }
 * An entry from outside the window counts as unproven.
 *
 * LIMITS. The product gate time is the lane hold of every run, red ones too, because the
 * lane records carry no verdict: a week of early failures makes it look faster. The lane
 * records and the leak list are read as they are now, whatever --until says. Gates and
 * calls are divided by every day in the window that has a session, busy or not.
 *
 * WHAT IT READS. Transcripts, the gate lane records, the skill folder and settings, the
 * credential scanner's own one-line count and self test, and `gh api`. It writes nothing
 * and prints counts only: no message text, no name, no path, no finding.
 *
 * Exit 0 when all eight are 10, 1 when one is lower, 2 when one is unknown or on a flag
 * it does not know. Unknown wins over lower: a table with a hole is not a verdict.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const USAGE = 'usage: node tooling/area-scores.js [--days N] [--until ISO] [--json]\n'
    + '  [--transcripts DIR] [--skills DIR] [--settings FILE] [--locks DIR]\n'
    + '  [--scanner FILE] [--proofs FILE] [--gh FILE.js] [--workflow FILE.yml]\n'
    + 'Scores the eight areas. Reads only, prints counts only.\n'
    + 'Exit 0 all are 10, 1 one is lower, 2 one is unknown.';
const DAY = 864e5;
const PATH_FLAGS = ['transcripts', 'skills', 'settings', 'locks', 'scanner', 'proofs', 'gh', 'workflow'];

function parseArgs(argv, home = os.homedir()) {
    const c = path.join(home, '.claude');
    const o = {
        days: 7, until: Date.now(), json: false, help: false,
        transcripts: path.join(c, 'projects'), skills: path.join(c, 'skills'), settings: path.join(c, 'settings.json'),
        locks: path.join(c, 'autodev', 'locks'), scanner: path.join(c, 'scripts', 'scan-transcript-secrets.js'),
        proofs: path.join(c, 'autodev', 'scorecard', 'proofs.json'), gh: null, workflow: 'test-gate.yml',
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], name = a.replace(/^--/, '');
        if (a === '--json') o.json = true;
        else if (a === '--help' || a === '-h') o.help = true;
        else if (a === '--days') { o.days = Number(argv[++i]); }
        else if (a === '--until') { o.until = Date.parse(argv[++i]); if (!Number.isFinite(o.until)) return { error: '--until needs a date' }; }
        else if (a.startsWith('--') && PATH_FLAGS.includes(name)) { o[name] = argv[++i]; if (!o[name]) return { error: `${a} needs a value` }; }
        else return { error: `unknown argument ${a}` };
    }
    o.since = o.until - o.days * DAY;
    // Also false for Infinity, and for a window that starts before the first date there is.
    if (!(o.days > 0) || Number.isNaN(new Date(o.since).getTime())) return { error: '--days needs a number above 0 and not too large' };
    return { opts: o };
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// ---- scoring ----------------------------------------------------------------

function scoreNumber(p) {
    if (p.now === null || p.now === undefined || !Number.isFinite(p.now)) return null;
    const pass = p.better === 'more' ? p.now >= p.target : (p.strict ? p.now < p.target : p.now <= p.target);
    if (pass) return 10;
    const raw = p.better === 'more' ? 10 * p.now / p.target : 10 * p.target / p.now;
    return Math.max(0, Math.min(9, Math.floor(raw + 1e-9)));
}

// parts: { kind: 'number', now, target, better, strict } or { kind: 'proof', ok: true | false | null }
function scoreArea(area, days) {
    const numbers = area.parts.filter((p) => p.kind === 'number');
    const proofs = area.parts.filter((p) => p.kind === 'proof');
    for (const p of numbers) p.score = scoreNumber(p);
    const least = numbers.length && numbers.every((p) => p.score !== null) ? Math.min(...numbers.map((p) => p.score)) : null;
    const cap = area.period && days < area.period ? 9 : 10;
    const withUnproven = (ok) => (proofs.some((p) => (p.ok === null ? !ok : !p.ok)) ? Math.min(least, 5) : least);
    let score = null;
    if (least !== null && withUnproven(true) === withUnproven(false)) score = Math.min(withUnproven(true), cap);
    const main = numbers.find((p) => p.score !== null && p.score === least) || numbers[0];
    return {
        id: area.id, name: area.name, number: main.now ?? null, unit: main.unit, target: main.target,
        score: score === null ? 'unknown' : score, population: area.population, period: area.period || null,
        periodMet: !area.period || days >= area.period, parts: area.parts,
    };
}

const exitFor = (areas) => (areas.some((a) => a.score === 'unknown') ? 2 : areas.some((a) => a.score < 10) ? 1 : 0);

// ---- transcripts ------------------------------------------------------------

function listTranscripts(root, since) {
    const out = [];
    (function walk(dir, depth) {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const f = path.join(dir, e.name);
            if (e.isDirectory()) walk(f, depth + 1);
            else if (e.name.endsWith('.jsonl')) {
                let s;
                try { s = fs.statSync(f); } catch { continue; }
                if (s.mtimeMs >= since) out.push({ f, main: depth === 1, folder: path.basename(dir), mtime: s.mtimeMs });
            }
        }
    })(root, 0);
    return out.sort((a, b) => a.mtime - b.mtime);
}

// Calls handlers[i](line) for every line holding needles[i]. Searching the block and not
// each line is what makes a month of transcripts readable in minutes.
function scanFile(file, needles, onHit) {
    const fd = fs.openSync(file, 'r');
    const block = Buffer.allocUnsafe(8 << 20);
    let carry = null, n;
    const search = (b, end) => {
        const hits = [];
        needles.forEach((needle, i) => {
            let at = 0;
            while ((at = b.indexOf(needle, at)) >= 0 && at < end) {
                const from = b.lastIndexOf(10, at) + 1;
                let to = b.indexOf(10, at);
                if (to < 0 || to > end) to = end;
                hits.push([from, i, to]);
                at = to;
            }
        });
        // Line order matters: turns are counted between two shortenings.
        hits.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
        for (const [from, i, to] of hits) onHit(i, b.subarray(from, to));
    };
    try {
        while ((n = fs.readSync(fd, block, 0, block.length, null)) > 0) {
            const b = carry ? Buffer.concat([carry, block.subarray(0, n)]) : block.subarray(0, n);
            const end = b.lastIndexOf(10);
            if (end < 0) { carry = Buffer.from(b); continue; }
            search(b, end);
            carry = Buffer.from(b.subarray(end + 1));
        }
        if (carry && carry.length) search(carry, carry.length);
    } finally { fs.closeSync(fd); }
}

const NEEDLES = ['"compact_boundary"', '"type":"assistant"', '"is_error":true', '"kind":"human"', '"skill_listing"', '"name":"advisor"', '"type":"advisor_message"'];
const DELETION = /(?:^|[\s;&|(`"'])(?:rm\s+(?:-\w*[rR]|--recursive)|rmdir\b|rimraf\b|del\s+\/|git\s+clean\b|git\s+checkout\s+(?:--|\.)|git\s+restore\s|git\s+reset\s+--hard|git\s+branch\s+-D|git\s+stash\s+(?:drop|clear)|find\s[^\n]*-delete\b|remove-item\b)/i;
// A short message that approves. After a plain go-ahead, up to 40 characters may name what
// is approved ("yes, deploy it"). A word that also opens ordinary work counts only in the
// shape of an answer: "all" or "A, the first one", not "all tests are failing". "merge 12"
// or "merge it", not "merge conflict in main". "go" or "go with B", not "go to the page".
const APPROVES = new RegExp('^(?:' + [
    '(?:yes|yep|ok(?:ay)?|sure|approved|go (?:ahead|on)|keep going|continue|proceed|do it)\\b',
    '(?:1|a|both|all|go)(?=[\\s.!]*$|[,.:]\\s|\\s·|\\s(?:please|thanks|now|then)\\b)',
    'go(?= with\\b)',
    '(?:merge|ship)(?=[\\s.!]*$|,\\s| (?:it|them|both|all|and deploy|now|please|(?:the )?prs?|#?\\d+)\\b)',
].join('|') + ').{0,40}$', 'i');

const textOf = (c) => (typeof c === 'string' ? c : (Array.isArray(c) ? c : []).filter((x) => x && x.type === 'text').map((x) => x.text || '').join(' '));

function typedText(content) {
    let t = textOf(content), before;
    do {
        before = t;
        t = t.replace(/<system-reminder[\s\S]*?<\/system-reminder[^>]*>/g, ' ')
            .replace(/<(ide_[a-z_]+|task-notification|local-command-[a-z]+)[\s\S]*?<\/\1>/g, ' ');
    } while (t !== before);
    return t.replace(/\s+/g, ' ').trim();
}

// Which kind of guard refusal an error text is, or null.
function refusalKind(text) {
    if (/hook error:[\s\S]{0,300}?timed out; blocking/.test(text)) return 'timeout';
    if (/hook error:[\s\S]{0,600}?blocking because onFailure/.test(text)) return 'crash';
    const m = /^Permission to use \w+ with command ([\s\S]*?)(?: has been denied|$)/.exec(text);
    return m && DELETION.test(m[1]) ? 'deletion' : null;
}

function skillShare(listing, own, nameOnly) {
    let n = 0, described = 0;
    for (const row of listing.split(/\r?\n/)) {
        const m = /^- ([\w-]+(?::[\w-]+)?)(?: \([^)]*\))?(: .+)?$/.exec(row);
        if (!m || nameOnly.has(m[1]) || !(/^autodev-/.test(m[1]) || own.has(m[1]))) continue;
        n++;
        if (m[2]) described++;
    }
    return n ? 100 * described / n : null;
}

function readTranscripts(o) {
    const files = listTranscripts(o.transcripts, o.since);
    const needles = NEEDLES.map((s) => Buffer.from(s));
    const since = new Date(o.since).toISOString(), until = new Date(o.until).toISOString();
    const inside = (ts) => typeof ts === 'string' && ts >= since && ts < until;
    const r = { files: files.length, unread: 0, badLines: 0, gaps: [], refused: { deletion: 0, timeout: 0, crash: 0 }, errors: 0, typed: 0, approvals: 0, listings: [], days: new Set(), advisor: new Map() };
    const seen = new Set();
    const first = (key) => (seen.has(key) ? false : (seen.add(key), true));
    for (const file of files) {
        let gap = null, ids = new Set(), best = null;
        const close = (ts) => { if (gap && inside(gap.ts) && inside(ts)) r.gaps.push(gap); gap = null; };
        const onHit = (i, line) => {
            if (i === 1) {
                if (!file.main || !gap) return;
                const id = /"id":"(msg_[^"]+)"/.exec(line.toString('latin1', 0, 4000));
                if (id && !ids.has(id[1])) { ids.add(id[1]); gap.turns++; }
                return;
            }
            if (!file.main && (i === 0 || i === 3 || i === 4)) return;
            let j;
            try { j = JSON.parse(line.toString('utf8')); } catch { r.badLines++; return; }
            if (inside(j.timestamp)) r.days.add(j.timestamp.slice(0, 10));
            if (i === 0) {
                if (j.subtype !== 'compact_boundary') return;
                // The gap that ends here is complete. One still open at the end of the
                // file is not a distance between two shortenings, so it is dropped.
                close(j.timestamp);
                ids = new Set();
                gap = first('c' + j.uuid) ? { ts: j.timestamp, turns: 0 } : null;
            } else if (i === 2) {
                if (!inside(j.timestamp) || !j.message || !Array.isArray(j.message.content)) return;
                for (const c of j.message.content) {
                    if (!c || c.type !== 'tool_result' || !c.is_error || !first('e' + c.tool_use_id)) continue;
                    r.errors++;
                    const kind = refusalKind(textOf(c.content).replace(/<\/?tool_use_error>/g, ''));
                    if (kind) r.refused[kind]++;
                }
            } else if (i === 3) {
                if (j.type !== 'user' || j.isMeta || j.isCompactSummary || !j.origin || j.origin.kind !== 'human' || !inside(j.timestamp)) return;
                const c = j.message && j.message.content;
                if (Array.isArray(c) && c.some((x) => x && x.type === 'tool_result')) return;
                const t = typedText(c);
                if (!t || !first('u' + j.uuid)) return;
                r.typed++;
                if (APPROVES.test(t)) r.approvals++;
            } else if (i === 4) {
                const a = j.attachment, t = a && a.type === 'skill_listing' && (a.content || a.text);
                if (typeof t === 'string' && inside(j.timestamp) && (!best || t.length > best.length)) best = t;
            } else {
                const m = j.message;
                if (!m || !m.id || !inside(j.timestamp)) return;
                const e = r.advisor.get(m.id) || { day: j.timestamp.slice(0, 10), calls: new Set(), models: new Set(), rows: 0 };
                for (const c of Array.isArray(m.content) ? m.content : []) if (c && c.type === 'server_tool_use' && c.name === 'advisor') e.calls.add(c.id);
                const it = ((m.usage || {}).iterations || []).filter((u) => u && /advisor/.test(u.type || ''));
                it.forEach((u) => e.models.add(u.model || ''));
                e.rows = Math.max(e.rows, it.length);
                r.advisor.set(m.id, e);
            }
        };
        try { scanFile(file.f, needles, onHit); } catch { r.unread++; }
        if (best) r.listings.push({ folder: file.folder, mtime: file.mtime, best });
    }
    return r;
}

// ---- other sources ----------------------------------------------------------

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const node = (args, env) => spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 120e3, maxBuffer: 1 << 26, env: { ...process.env, ...env } });

function gh(o, args) {
    const r = o.gh ? node([o.gh, ...args]) : spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, timeout: 120e3, maxBuffer: 1 << 28 });
    if (r.status !== 0) return null;
    try { return JSON.parse(r.stdout); } catch { return null; }
}

const ghRange = (o) => [o.since, o.until].map((t) => `${new Date(t).toISOString().slice(0, 19)}Z`).join('..');

// Closed pull requests of the signed-in owner, merged and not. Two counts, no names.
function pullRequests(o) {
    const me = gh(o, ['api', 'user']);
    if (!me || !me.login) return null;
    const count = (q) => { const j = gh(o, ['api', '-X', 'GET', 'search/issues', '-f', `q=user:${me.login} is:pr ${q} closed:${ghRange(o)}`, '-f', 'per_page=1']); return j && Number.isInteger(j.total_count) && !j.incomplete_results ? j.total_count : null; };
    const merged = count('is:merged'), dropped = count('is:closed is:unmerged');
    return merged === null || dropped === null ? null : { merged, dropped };
}

// Minutes from run creation to a green finish, for the product's own gate workflow.
function githubGate(o, repo) {
    if (!repo) return null;
    const mins = [];
    for (let page = 1; page <= 10; page++) {
        const j = gh(o, ['api', '-X', 'GET', `repos/${repo}/actions/workflows/${o.workflow}/runs`, '-f', 'status=success', '-f', 'per_page=100', '-f', `page=${page}`, '-f', `created=${ghRange(o)}`]);
        if (!j || !Array.isArray(j.workflow_runs)) return null;
        for (const r of j.workflow_runs) {
            const at = Date.parse(r.created_at);
            if (at >= o.since && at < o.until) mins.push((Date.parse(r.updated_at) - at) / 6e4);
        }
        if (j.workflow_runs.length < 100) break;
    }
    return { mins };
}

// The product that held the gate lanes longest, from the lane records gate-cost.js reads.
function laneGate(o) {
    const days = (Date.now() - o.since) / DAY;
    const r = node([path.join(__dirname, '..', 'plugins', 'autodev-core', 'scripts', 'gate-cost.js'), '--json', '--days', String(days)], { AUTODEV_GATE_LOCK_PATH: path.join(o.locks, 'full-gate.lock') });
    let j = null;
    try { j = JSON.parse(r.stdout); } catch { return null; }
    const own = (j.byProject || []).filter((p) => p.gates > 0 && /^[\w.-]+\/[\w.-]+$/.test(p.project) && !/\/claude-auto-dev$/.test(p.project));
    return own.sort((a, b) => b.laneHours - a.laneHours)[0] || null;
}

// The harness gate's length: the sum of each step's median green time. A step with no
// green run in the window leaves the sum unknown. Only the steps the gate has now count:
// for each place in the chain the newest name seen there, read from runs as long as the
// newest run. A step that left the gate would add its time, or fill in for a missing one.
function harnessGate(o) {
    let names;
    try { names = fs.readdirSync(path.join(o.locks, 'full-gate.runs')).filter((f) => f.endsWith('.steps.jsonl')); } catch { return null; }
    const green = new Map(), places = [];
    for (const f of names) {
        const started = new Map();
        for (const l of fs.readFileSync(path.join(o.locks, 'full-gate.runs', f), 'utf8').split('\n')) {
            let e;
            try { e = JSON.parse(l); } catch { continue; }
            if (e.event === 'start') {
                started.set(e.index, e);
                const at = Date.parse(e.startUtc);
                if (at < o.until) places.push({ at, of: e.of, index: e.index, step: e.step });
            }
            else if (e.event === 'end' && started.has(e.index)) {
                const at = Date.parse(e.endUtc);
                if (!(at >= o.since && at < o.until)) continue;
                if (e.exit === 0) green.set(e.step, [...(green.get(e.step) || []), (at - Date.parse(started.get(e.index).startUtc)) / 6e4]);
            }
        }
    }
    places.sort((a, b) => a.at - b.at);
    const of = places.length ? places[places.length - 1].of : 0;
    const now = new Set(new Map(places.filter((p) => p.of === of).map((p) => [p.index, p.step])).values());
    const timed = [...now].filter((step) => green.has(step));
    return { min: of && timed.length === of ? timed.reduce((sum, step) => sum + median(green.get(step)), 0) : null, steps: timed.length, of };
}

// The scanner's own count of findings nobody sorted. Its silence means none only when
// the list exists, so a missing list is unknown.
function leaks(o) {
    if (!fs.existsSync(o.scanner)) return { open: null, alarm: null };
    const list = path.join(path.dirname(process.env.SECRET_BASELINE || path.join(os.homedir(), '.claude', 'logs', 'x')), 'secret-pending.json');
    const r = node([o.scanner, '--pending']);
    const said = (r.stdout || '').trim();
    const m = /^\[secrets\] (\d+) unacknowledged/.exec(said);
    const open = r.status !== 0 ? null : m ? Number(m[1]) : said === '' && fs.existsSync(list) ? 0 : null;
    const self = node([o.scanner, '--selftest']);
    return { open, alarm: self.status === null ? null : self.status === 0 };
}

function proof(o, id) {
    const p = (readJson(o.proofs) || {})[id];
    const at = p && Date.parse(p.at);
    return p && typeof p.ok === 'boolean' && at >= o.since && at <= o.until ? p.ok : null;
}

// ---- the eight areas --------------------------------------------------------

function measure(o) {
    const t = readTranscripts(o);
    const num = (name, unit, now, target, better, extra = {}) => ({ kind: 'number', name, unit, now, target, better, ...extra });
    const yes = (name, ok) => ({ kind: 'proof', name, ok });
    const pop = (n, what, extra) => ({ n, what, ...extra });

    const overrides = (readJson(o.settings) || {}).skillOverrides || {};
    const nameOnly = new Set(Object.keys(overrides).filter((k) => overrides[k] === 'name-only'));
    let own = new Set();
    try { own = new Set(fs.readdirSync(o.skills)); } catch { /* no own skill folder: only the plugin's own skills count */ }
    const folders = new Map();
    for (const l of [...t.listings].sort((a, b) => b.mtime - a.mtime)) if (!folders.has(l.folder)) folders.set(l.folder, l.best);
    const shares = [...folders.values()].slice(0, 12).map((x) => skillShare(x, own, nameOnly)).filter((x) => x !== null);

    const refused = t.refused.deletion + t.refused.timeout + t.refused.crash;
    const perMonth = t.errors ? refused * 30 / o.days : null;

    const byDay = new Map([...t.days].map((d) => [d, 0]));
    for (const e of t.advisor.values()) {
        // A second opinion from another model is not a Fable call. One with no model named counts.
        const other = e.models.size && ![...e.models].some((m) => m === '' || /fable/i.test(m));
        if (!other) byDay.set(e.day, (byDay.get(e.day) || 0) + Math.max(e.calls.size, e.rows));
    }
    const perDay = [...byDay.values()], calls = perDay.reduce((a, b) => a + b, 0), over = perDay.filter((n) => n > 7).length;

    const pr = pullRequests(o), closed = pr ? pr.merged + pr.dropped : 0;
    const lane = laneGate(o), hub = githubGate(o, lane && lane.project), harness = harnessGate(o), leak = leaks(o);

    return [
        { id: 'skills', name: 'Skills visible', population: pop(shares.length, 'sessions, newest per project'),
            parts: [num('own skills with a description', '%', median(shares), 100, 'more')] },
        { id: 'sessions', name: 'Long sessions', period: 7, population: pop(t.gaps.length, 'stretches between two shortenings'),
            parts: [num('turns between shortenings', 'turns', median(t.gaps.map((g) => g.turns)), 40, 'more')] },
        { id: 'guards', name: 'Guards', period: 30, population: pop(t.errors, 'failed tool calls read', { ...t.refused }),
            parts: [num('refusals in 30 days', 'refusals', perMonth, 300, 'less'), yes('planted bad commands still refused', proof(o, 'guards-refuse'))] },
        { id: 'second-opinion', name: 'Second opinion', period: 14, population: pop(perDay.length, 'days with a session', { calls, daysOver: over }),
            parts: [num('Fable calls a day', 'calls', perDay.length ? calls / perDay.length : null, 7, 'less'), yes('no day over 7', perDay.length ? over === 0 : null)] },
        { id: 'one-pr', name: 'One PR per piece of work', period: 30, population: pop(closed, 'closed pull requests', { notMerged: pr ? pr.dropped : null }),
            parts: [num('closed and not merged', '%', closed ? 100 * pr.dropped / closed : null, 15, 'less', { strict: true })] },
        { id: 'questions', name: 'Questions', population: pop(t.typed, 'typed messages', { approvals: t.approvals }),
            parts: [num('messages that only approve', '%', t.typed ? 100 * t.approvals / t.typed : null, 10, 'less'), yes('the away replay starts the session', proof(o, 'away-replay'))] },
        { id: 'leaks', name: 'Leak warnings', population: pop(leak.open, 'findings on the open list'),
            parts: [num('findings nobody sorted', 'findings', leak.open, 0, 'less'), yes('a planted finding raises the alarm', leak.alarm)] },
        { id: 'ci-speed', name: 'CI speed', population: pop((hub ? hub.mins.length : 0) + (lane ? lane.gates : 0), 'gate runs', { github: hub ? hub.mins.length : 0, thisPc: lane ? lane.gates : 0, harnessSteps: harness ? `${harness.steps} of ${harness.of}` : '0' }),
            parts: [num('GitHub, push to green', 'min', hub && hub.mins.length ? median(hub.mins) : null, 10, 'less'),
                num('product gate on this PC', 'min', lane ? lane.medianMin : null, 20, 'less'),
                num('harness full gate', 'min', harness ? harness.min : null, 165, 'less'),
                yes('same number of tests', proof(o, 'same-tests'))] },
    ].map((a) => scoreArea(a, o.days));
}

const show = (n) => (n === null || n === undefined ? 'unknown' : typeof n !== 'number' || Number.isInteger(n) ? String(n) : n.toFixed(1));

function print(areas, o) {
    console.log(`area-scores: ${o.days} days to ${new Date(o.until).toISOString().slice(0, 16)}Z`);
    for (const a of areas) {
        const { n, what, ...rest } = a.population;
        console.log(`\n${String(a.score).padStart(7)}  ${a.name}  (${show(n)} ${what}${Object.entries(rest).map(([k, v]) => `, ${k} ${show(v)}`).join('')})`);
        for (const p of a.parts) {
            if (p.kind === 'proof') console.log(`         ${p.name}: ${p.ok === null ? 'not proven' : p.ok ? 'yes' : 'NO'}`);
            else console.log(`         ${p.name}: ${show(p.now)} ${p.unit}, target ${p.strict ? 'under ' : ''}${p.target}${p.better === 'more' ? (p.target === 100 ? '' : ' or more') : p.strict || !p.target ? '' : ' or less'}`);
        }
        if (!a.periodMet) console.log(`         the test asks for ${a.period} days, so this window stops at 9`);
    }
    const known = areas.filter((a) => a.score !== 'unknown');
    console.log(`\ntotal ${known.reduce((s, a) => s + a.score, 0)} of ${known.length * 10} on the ${known.length} known areas, ${areas.length - known.length} unknown`);
}

function main(argv) {
    const { opts, error } = parseArgs(argv);
    if (error) { console.error(`area-scores: ${error}\n${USAGE}`); return 2; }
    if (opts.help) { console.log(USAGE); return 0; }
    try { os.setPriority(os.constants.priority.PRIORITY_LOW); } catch { /* a busy machine only loses politeness */ }
    const areas = measure(opts), exit = exitFor(areas);
    if (opts.json) console.log(JSON.stringify({ days: opts.days, since: new Date(opts.since).toISOString(), until: new Date(opts.until).toISOString(), exit, areas }, null, 2));
    else print(areas, opts);
    return exit;
}

module.exports = { main, parseArgs, scoreNumber, scoreArea, exitFor, refusalKind, typedText, APPROVES, skillShare };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
