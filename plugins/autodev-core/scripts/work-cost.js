#!/usr/bin/env node
'use strict';
/**
 * work-cost.js - what each merged PR cost, in tokens and list-price dollars.
 *
 * WHY THIS EXISTS. quota-burn.js answers "how much of the week is gone". It
 * cannot answer "what did that PR cost", which is the number a choice between
 * a headless worker and a Desktop session, or between two models, is made on.
 * It spends no model tokens: it reads transcripts and asks gh.
 *
 * WHAT IT READS
 *   - every transcript under <config dir>/projects, rows from the last --days
 *   - the PRs merged in that span in every repo a session worked in (gh)
 *   - the headless and unattended worker ledgers, for passes per story
 *
 * ONE API RESPONSE IS ONE PRICED ROW. A response is written as one row per
 * content block, and every row repeats its input and cache usage. Only the
 * last row carries the final output count. [measured 2026-09-29] over two
 * days, 14,361 of 24,421 usage rows repeated an earlier row's message id, and
 * they were 60% of the summed cost. Rows are keyed on message id and request
 * id, and the LAST one is priced. quota-burn.js sums every row, so its window
 * cost reads higher than the same rows summed here.
 *
 * ATTRIBUTION, strongest evidence first
 *   1. the session ran `gh pr create` and the result names the PR
 *   2. the session ran `git commit` and the result names the branch
 *      ("[branch sha]"), the head branch of a PR merged in the session's repo
 *   3. the session's rows were written on a branch (the transcript's
 *      gitBranch) that is the head of a PR merged in the session's repo.
 *      [measured 2026-09-29] only 52 of 1,105 commit results in 7 days
 *      printed the "[branch sha]" line: most commits run quiet or piped.
 *      A branch that never merged links nothing here, because every worktree
 *      sits on a branch and most of them never become a PR.
 *   4. only when none of those exists: the session ran `gh pr merge`
 * A session linked to several pieces of work splits its cost equally between
 * them. A committed branch that did not merge in the span keeps its share, and
 * is reported as not merged. A session with no link is unattributed. Rows
 * before the span are not counted, so a PR whose work started earlier reads low.
 *
 * UNATTRIBUTED KINDS. [measured 2026-10-28] 21% of 30 days' spend had no
 * link, and the report could not say what it was. Each unattributed session
 * now gets one kind, first match wins:
 *   routine       the desktop session record names a scheduledTaskId
 *   branch        its rows were written on a branch with no PR merged in the span
 *   scratch       its cwd is under the OS temp dir and in no GitHub repo
 *   outside repo  its cwd is in no GitHub repo
 *   repo trunk    its cwd is a GitHub repo on trunk, and nothing links it
 *   no cwd        the transcript names no cwd
 * The desktop records are read from the app's claude-code-sessions dir, or
 * --sessions-dir. An absent dir reads as absent in the population line, and
 * every session then falls through to the later kinds.
 *
 * Prices come from quota-burn.js priceUsage, required, never copied.
 *
 * COST PER MODEL TIER. `--tier-line` prints ONE line for a PR body: what the work cost by
 * model tier (worker-profiles.js TIERS), at list price. A transcript names the model of each
 * response, so cost is grouped by model family: sonnet is the builder tier, opus is the
 * escalation, plan and ship tiers together (the transcript cannot say which of the three a
 * response served), and any other model is "other". The reviewer tier runs an external
 * command that leaves no transcript, so its cost is the `est_cost` of review receipts
 * (cheap-review.js) found in `--receipts DIR`, or "n/a" when there are none or no cost rate
 * was set. A cost that cannot be measured is never printed as $0.
 *   --tier-line               every merged PR in the span, summed
 *   --tier-line --pr O/N#NUM  one PR, merged or still open, by the sessions linked to it
 *   --receipts DIR            review receipts (*.json) for the reviewer figure
 * Exit 2 when the PR named by --pr has no linked session.
 *
 * COST BY PHASE. `--by phase` prints one row per phase-tag.js phase (build,
 * verify, review), one `untagged` row and a total, over every priced response
 * in the span, with no merged-PR lookup. A response's phase is its run's tag:
 *   - a row in a subagent transcript (<session>/subagents/agent-<id>.jsonl)
 *     takes phaseTag.ofSpawn() of the meta.json beside it
 *   - every other row takes the `phase` session-register.js wrote into
 *     <fleetDir>/sessions/<sessionId>.json, fleetDir = AUTODEV_FLEET_DIR or
 *     <config dir>/fleet
 * No record, no meta.json, or a value outside PHASES reads as untagged, never
 * as build. Each response lands in exactly one row and the total is the sum of
 * the rows. That registry drops a record 7 days after its session was last
 * written (start, resume or end), so a span past 7 days, or a session killed
 * without an end and started over 7 days ago, reads as untagged.
 *
 *   node work-cost.js                   last 7 days, human summary
 *   node work-cost.js --days 14 --json
 *   node work-cost.js --top 20          how many PRs the summary lists
 *   node work-cost.js --repo owner/name also read this repo's merged PRs
 *   node work-cost.js --sessions-dir D  read desktop session records from D
 *
 * Exit 0 measured. Exit 2 when an input could not be read: no transcript
 * directory, no merged-PR list from any repo, or a worker ledger that exists
 * and does not parse.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const claudePaths = require('./claude-paths.js');
const { TIERS } = require('./worker-profiles.js');
const { priceUsage, transcripts } = require('./quota-burn.js');
const { desktopSessionsDir, readSessions } = require('./delivery-outcomes.js');
const phaseTag = require('./phase-tag.js');

const argv = process.argv.slice(2);
const has = (n) => argv.includes('--' + n);
const val = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d; };
const all = (n) => argv.flatMap((a, i) => (a === '--' + n && argv[i + 1] ? [argv[i + 1]] : []));

const PR_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
// `git commit` prints "[branch sha] subject", and "[branch (root-commit) sha]".
const COMMIT_LINE = /^\[([^\s\]]+)(?: \([^)]*\))? ([0-9a-f]{7,40})\]/gm;
const TRUNK = new Set(['main', 'master', 'HEAD']);
const REPO = /^[\w.-]+\/[\w.-]+$/;
const BRANCH = /^\w[\w./-]*$/;
// Evidence kinds, strongest first.
const KINDS = ['create', 'branch', 'checkout', 'merge'];
// What an unattributed session was, in the order the first match wins.
const UNATTRIBUTED = ['routine', 'branch', 'scratch', 'outside repo', 'repo trunk', 'no cwd'];

/**
 * The tier groups a transcript can tell apart: one per Claude model named in TIERS, labelled with
 * every tier that uses it, plus "other". [{ id: 'sonnet', label: 'builder', tiers: ['builder'] }, ...]
 */
function tierGroups() {
    const by = new Map();
    for (const [tier, t] of Object.entries(TIERS)) {
        if (!t.model) continue;
        if (!by.has(t.model)) by.set(t.model, []);
        by.get(t.model).push(tier);
    }
    return [...by].map(([id, tiers]) => ({ id, label: tiers.join('/'), tiers }));
}

/** The tier group id of a response's model: a family named in TIERS, else "other". */
function familyOf(model) {
    const m = String(model || '').toLowerCase();
    for (const g of tierGroups()) if (m.includes(g.id)) return g.id;
    return 'other';
}

const PR_KEY = /^([\w.-]+\/[\w.-]+)#(\d+)$/;

/** { n, usd }: the review receipts in dir (for one PR when key is given) and the sum of their est_cost, null when none carries one. */
function reviewerCost(dir, key) {
    if (!dir) return { n: 0, usd: null, read: false };
    let names;
    try { names = fs.readdirSync(dir).filter((x) => x.endsWith('.json')); } catch { return { n: 0, usd: null, read: false }; }
    const want = key ? PR_KEY.exec(key) : null;
    let n = 0;
    let usd = null;
    for (const name of names) {
        let j;
        try { j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
        if (!j || j.schema !== 1 || typeof j.repo !== 'string' || !('est_cost' in j) || !('verdict' in j)) continue;
        if (want && !(String(j.repo).toLowerCase() === want[1].toLowerCase() && Number(j.pr) === Number(want[2]))) continue;
        n++;
        if (typeof j.est_cost === 'number' && Number.isFinite(j.est_cost) && j.est_cost >= 0) usd = (usd || 0) + j.est_cost;
    }
    return { n, usd, read: true };
}

function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n');
}

/**
 * The target of a `gh pr merge` in a command: { repo, number } or { repo, branch }.
 * A command can carry a brief for another session, with "gh pr merge <N>" in
 * its prose. So the command must start where a shell command starts (the
 * start of a line, or after a semicolon, an ampersand, a pipe or an opening
 * paren), the parse stops at a backtick, and a repo or a branch not shaped
 * like one is dropped.
 */
function mergeTarget(command) {
    const m = command.match(/(?:^|[;&|(])\s*(?:\w+=\S*\s+)*gh\s+pr\s+merge\b([^;&|\n`]*)/m);
    if (!m) return null;
    const toks = (m[1].match(/"[^"]*"|'[^']*'|\S+/g) || []).map((t) => t.replace(/^["']|["']$/g, ''));
    const WITH_VALUE = new Set(['--body', '-b', '--body-file', '-F', '--subject', '-t',
        '--match-head-commit', '--author-email', '-A']);
    let repo = null;
    let target = null;
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t === '--repo' || t === '-R') { repo = toks[++i] || null; continue; }
        if (t.startsWith('--repo=')) { repo = t.slice(7); continue; }
        if (WITH_VALUE.has(t)) { i++; continue; }
        if (t.startsWith('-')) continue;
        if (target === null) target = t;
    }
    if (!target) return null;
    const url = target.match(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/);
    if (url) return { repo: url[1].toLowerCase(), number: Number(url[2]) };
    const lower = repo && REPO.test(repo) ? repo.toLowerCase() : null;
    if (/^#?\d+$/.test(target)) return { repo: lower, number: Number(target.replace('#', '')) };
    return BRANCH.test(target) ? { repo: lower, branch: target } : null;
}

function newSession(id) {
    return {
        id, cwd: null, created: new Set(), branches: new Set(), onBranch: new Set(), merges: [],
        responses: 0, cost: 0, tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, byTier: {},
        // Cost by where the phase comes from: 'session' for the session's own
        // rows, or a phase for rows of a subagent transcript.
        byOrigin: {},
    };
}

// A subagent transcript: <session>/subagents/agent-<id>.jsonl, and a workflow
// agent's <session>/subagents/workflows/<run>/agent-<id>.jsonl.
const SUBAGENT_FILE = /[\\/]subagents[\\/](?:.*[\\/])?(agent-[^\\/]+)\.jsonl$/;

/** The text of the first user row of a transcript: the spawn's prompt, or ''. */
function firstPrompt(text) {
    for (const line of text.split('\n', 20)) {
        if (!line.includes('"user"')) continue;
        try {
            const j = JSON.parse(line);
            if (j && j.type === 'user' && j.message) return textOf(j.message.content);
        } catch { /* not a row */ }
    }
    return '';
}

/**
 * The phase source of one transcript file: null for a session's own file
 * (its phase is the session's), or the phase of a subagent transcript, from
 * the meta.json the CLI writes beside it and the spawn's prompt (phaseTag.ofSpawn).
 * phasePop counts what was read. A meta.json that is absent (ENOENT) and one
 * that exists but cannot be read or parsed are counted apart, as
 * readSessionPhases does for the registry: the first is an older or untagged
 * spawn, the second a defect worth seeing. Both leave the spawn's phase to
 * its prompt, so neither changes which row its spend lands in.
 */
function filePhase(f, text, phasePop) {
    if (!SUBAGENT_FILE.test(f)) return null;
    phasePop.subagentFiles++;
    let meta = null;
    let raw = null;
    try { raw = fs.readFileSync(f.replace(/\.jsonl$/, '.meta.json'), 'utf8'); } catch (e) {
        if (e && e.code === 'ENOENT') phasePop.subagentNoMeta++;
        else phasePop.subagentMetaUnreadable++;
    }
    if (raw !== null) {
        try { meta = JSON.parse(raw); } catch { meta = null; }
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) { meta = null; phasePop.subagentMetaUnreadable++; }
    }
    const p = phaseTag.ofSpawn(meta, firstPrompt(text));
    if (p !== phaseTag.UNTAGGED) phasePop.subagentTagged++;
    return p;
}

/** Read every transcript row in the span into sessions and priced responses. */
function scan(projects, sinceMs) {
    const sessions = new Map();
    const responses = new Map();
    const pop = { transcriptsRead: 0, transcriptsSkipped: 0, unreadable: 0, usageRows: 0, repeatedRows: 0, fallbackPriced: 0,
        advisorCalls: 0, advisorFallbackPriced: 0 };
    // Kept apart from pop, which measure() prints whole: the plain report's JSON keeps its keys.
    const phasePop = { subagentFiles: 0, subagentNoMeta: 0, subagentMetaUnreadable: 0, subagentTagged: 0 };
    const sessionOf = (id) => {
        if (!sessions.has(id)) sessions.set(id, newSession(id));
        return sessions.get(id);
    };
    for (const f of transcripts(projects)) {
        let st;
        try { st = fs.statSync(f); } catch { pop.unreadable++; continue; }
        if (st.mtimeMs < sinceMs) { pop.transcriptsSkipped++; continue; }
        let text;
        try { text = fs.readFileSync(f, 'utf8'); } catch { pop.unreadable++; continue; }
        pop.transcriptsRead++;
        const fileSession = path.basename(f, '.jsonl');
        const origin = filePhase(f, text, phasePop) || 'session';
        const pending = new Map();
        let lineNo = 0;
        for (const line of text.split('\n')) {
            lineNo++;
            const usage = line.includes('"usage"');
            const tool = line.includes('"tool_use"') && (line.includes('commit') || line.includes('gh pr'));
            const result = pending.size > 0 && line.includes('"tool_result"');
            if (!usage && !tool && !result) continue;
            let j;
            try { j = JSON.parse(line); } catch { continue; }
            const t = Date.parse(j.timestamp || '');
            if (!t || t < sinceMs) continue;
            const s = sessionOf(j.sessionId || fileSession);
            if (!s.cwd && j.cwd) s.cwd = j.cwd;
            if (typeof j.gitBranch === 'string' && j.gitBranch && !TRUNK.has(j.gitBranch)) s.onBranch.add(j.gitBranch);
            const msg = j.message || {};
            if (msg.usage) {
                pop.usageRows++;
                const key = msg.id ? msg.id + '|' + (j.requestId || '') : f + ':' + lineNo;
                const prev = responses.get(key);
                if (prev) pop.repeatedRows++;
                // Advisor calls ride in usage.iterations[] as advisor_message
                // entries, each with its own model, and are NOT in the top-level
                // usage ([measured 2026-11-18] 1,061 of 1,061 rows). Every row of
                // the response repeats them; a row without them keeps the ones seen.
                const its = Array.isArray(msg.usage.iterations)
                    ? msg.usage.iterations.filter((it) => it && it.type === 'advisor_message') : [];
                // The LAST row of a response carries its final output count.
                // A sidechain row outside a file SUBAGENT_FILE matches has no
                // meta.json to name its spawn: untagged, never its parent's phase.
                const o = origin === 'session' && j.isSidechain === true ? phaseTag.UNTAGGED : origin;
                responses.set(key, { s, origin: o, u: msg.usage, model: msg.model || null,
                    advisor: its.length || !prev ? its : prev.advisor });
            }
            for (const c of Array.isArray(msg.content) ? msg.content : []) {
                if (!c) continue;
                if (c.type === 'tool_use' && c.name === 'Bash' && c.input && typeof c.input.command === 'string') {
                    const cmd = c.input.command;
                    if (/\bgh\s+pr\s+create\b/.test(cmd) || /\bgit\b[^\n;&|]*\bcommit\b/.test(cmd)) pending.set(c.id, s);
                    const mt = mergeTarget(cmd);
                    if (mt) s.merges.push(mt);
                } else if (c.type === 'tool_result' && pending.has(c.tool_use_id)) {
                    const owner = pending.get(c.tool_use_id);
                    pending.delete(c.tool_use_id);
                    const out = textOf(c.content);
                    for (const m of out.matchAll(PR_URL)) owner.created.add(m[1].toLowerCase() + '#' + m[2]);
                    for (const m of out.matchAll(COMMIT_LINE)) if (!TRUNK.has(m[1])) owner.branches.add(m[1]);
                }
            }
        }
    }
    for (const { s, origin, u, model, advisor } of responses.values()) {
        const p = priceUsage(u, model);
        if (!p.known) pop.fallbackPriced++;
        s.responses++;
        s.cost += p.cost;
        const by = s.byOrigin[origin] || (s.byOrigin[origin] = { cost: 0, responses: 0 });
        by.responses++;
        by.cost += p.cost;
        const family = familyOf(model);
        s.byTier[family] = (s.byTier[family] || 0) + p.cost;
        for (const k of Object.keys(s.tokens)) s.tokens[k] += p.tokens[k];
        // Each advisor call is extra spend at its own model's rate, in its own
        // model's tier. It is not a response of the session.
        for (const it of advisor) {
            const a = priceUsage(it, it.model || null);
            pop.advisorCalls++;
            if (!a.known) pop.advisorFallbackPriced++;
            s.cost += a.cost;
            by.cost += a.cost;
            const af = familyOf(it.model);
            s.byTier[af] = (s.byTier[af] || 0) + a.cost;
            for (const k of Object.keys(s.tokens)) s.tokens[k] += a.tokens[k];
        }
    }
    pop.responses = responses.size;
    return { sessions: [...sessions.values()].filter((s) => s.responses > 0), pop, phasePop };
}

const remotes = new Map();
/** owner/name of the GitHub origin behind a session's cwd, or null. */
function repoOfCwd(cwd) {
    if (!cwd) return null;
    const root = cwd.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0];
    if (remotes.has(root)) return remotes.get(root);
    let repo = null;
    if (fs.existsSync(root)) {
        const r = spawnSync('git', ['-C', root, 'remote', 'get-url', 'origin'],
            { encoding: 'utf8', timeout: 15000, windowsHide: true });
        const m = r.status === 0 && String(r.stdout || '').trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
        if (m) repo = m[1].toLowerCase();
    }
    remotes.set(root, repo);
    return repo;
}

/** PRs merged in one repo since sinceMs, through gh (or the WORK_COST_GH stub). */
function mergedPrs(repo, sinceMs) {
    const stub = process.env.WORK_COST_GH;
    const cmd = stub ? process.execPath : 'gh';
    const args = (stub ? [stub] : []).concat(['pr', 'list', '--repo', repo, '--state', 'merged',
        '--search', 'merged:>=' + new Date(sinceMs).toISOString().slice(0, 10),
        '--limit', '1000', '--json', 'number,headRefName,mergedAt,title,url']);
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (r.error) return { ok: false, detail: r.error.message };
    if (r.status !== 0) return { ok: false, detail: `exit ${r.status}: ${String(r.stderr || '').trim().slice(0, 160)}` };
    let list;
    try { list = JSON.parse(r.stdout); } catch { return { ok: false, detail: 'gh printed no JSON' }; }
    if (!Array.isArray(list)) return { ok: false, detail: 'gh printed JSON that is not a list' };
    return { ok: true, prs: list.filter((p) => p && Number.isInteger(p.number) && Date.parse(p.mergedAt) >= sinceMs) };
}

/** Link each session to the work it did: s.links maps a work key to its evidence. */
function attribute(sessions, byBranch) {
    for (const s of sessions) {
        const repo = repoOfCwd(s.cwd);
        const inRepo = (p) => !repo || p.key.startsWith(repo + '#');
        const links = new Map();
        for (const k of s.created) links.set(k, 'create');
        for (const b of s.branches) {
            const hits = (byBranch.get(b) || []).filter(inRepo);
            if (!hits.length) links.set(`branch ${repo || '?'} ${b}`, 'branch');
            for (const p of hits) if (!links.has(p.key)) links.set(p.key, 'branch');
        }
        for (const b of s.onBranch) {
            for (const p of (byBranch.get(b) || []).filter(inRepo)) if (!links.has(p.key)) links.set(p.key, 'checkout');
        }
        if (!links.size) {
            for (const mt of s.merges) {
                const r = mt.repo || repo;
                if (mt.number != null && r) links.set(r + '#' + mt.number, 'merge');
                else if (mt.branch) for (const p of (byBranch.get(mt.branch) || []).filter(inRepo)) links.set(p.key, 'merge');
            }
        }
        s.links = links;
    }
}

/**
 * A path compared case-blind on win32, through the real path of its nearest
 * existing ancestor: a deleted scratch dir under a short-named or symlinked
 * temp dir (RUNNER~1, /var/folders) must still compare under it.
 */
function canonical(p) {
    let head = path.resolve(p);
    const tail = [];
    for (;;) {
        try { head = fs.realpathSync.native(head); break; } catch { /* walk up */ }
        const up = path.dirname(head);
        if (up === head) break;
        tail.unshift(path.basename(head));
        head = up;
    }
    const r = path.join(head, ...tail);
    return process.platform === 'win32' ? r.toLowerCase() : r;
}

/** The kind of an unattributed session, per UNATTRIBUTED. */
function unattributedKind(s, routineOf, tmp) {
    if (routineOf.has(s.id)) return 'routine';
    if (s.onBranch.size) return 'branch';
    if (!s.cwd) return 'no cwd';
    if (repoOfCwd(s.cwd)) return 'repo trunk';
    const rel = path.relative(tmp, canonical(s.cwd));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? 'scratch' : 'outside repo';
}

function median(xs) {
    if (!xs.length) return null;
    const a = xs.slice().sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** Read a worker ledger: { present:false } | { ok:false, detail } | { ok:true, records }. */
function readLedger(file) {
    if (!fs.existsSync(file)) return { present: false, ok: true, records: [] };
    try {
        const j = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(j.records)) return { present: true, ok: false, detail: 'no records array' };
        return { present: true, ok: true, records: j.records.filter((r) => r && typeof r === 'object') };
    } catch (e) {
        return { present: true, ok: false, detail: e.message };
    }
}

/**
 * Runs per story until one settled done. A story is active when any of its
 * runs started in the span, and then all of its runs count. A story is a
 * headless code or an unattended taskId: a retry under a new code or taskId
 * reads as a new story, so these medians are a floor.
 */
function passes(records, keyOf, startOf, isDone, sinceMs) {
    const by = new Map();
    for (const r of records) {
        const k = keyOf(r);
        if (!k) continue;
        if (!by.has(k)) by.set(k, []);
        by.get(k).push(r);
    }
    const counts = [];
    let active = 0;
    let notDone = 0;
    for (const runs of by.values()) {
        if (!runs.some((r) => Date.parse(startOf(r) || '') >= sinceMs)) continue;
        active++;
        runs.sort((a, b) => Date.parse(startOf(a) || '') - Date.parse(startOf(b) || ''));
        const i = runs.findIndex(isDone);
        if (i === -1) notDone++;
        else counts.push(i + 1);
    }
    return { stories: active, done: counts.length, notDone, median: median(counts), max: counts.length ? Math.max(...counts) : null };
}

function measure(opts) {
    const cfg = claudePaths.configDir();
    const projects = path.join(cfg, 'projects');
    try { fs.readdirSync(projects); } catch (e) {
        return { ok: false, reason: 'no transcript directory at ' + projects + ' (' + e.code + ')' };
    }
    const { sessions, pop } = scan(projects, opts.sinceMs);

    const repos = new Set(opts.repos.map((r) => r.toLowerCase()));
    for (const s of sessions) {
        const r = repoOfCwd(s.cwd);
        if (r) repos.add(r);
        for (const k of s.created) repos.add(k.split('#')[0]);
        for (const mt of s.merges) if (mt.repo) repos.add(mt.repo);
    }
    const prs = new Map();
    const byBranch = new Map();
    const unreadable = [];
    for (const repo of [...repos].sort()) {
        const got = mergedPrs(repo, opts.sinceMs);
        if (!got.ok) { unreadable.push(repo + ': ' + got.detail); continue; }
        for (const p of got.prs) {
            const key = repo + '#' + p.number;
            const pr = {
                key, repo, number: p.number, title: String(p.title || ''), url: p.url || null,
                headRefName: p.headRefName || null, mergedAt: p.mergedAt,
                cost: 0, tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, byTier: {},
                sessions: new Set(), via: { create: 0, branch: 0, checkout: 0, merge: 0 },
            };
            prs.set(key, pr);
            if (pr.headRefName && !TRUNK.has(pr.headRefName)) {
                if (!byBranch.has(pr.headRefName)) byBranch.set(pr.headRefName, []);
                byBranch.get(pr.headRefName).push(pr);
            }
        }
    }
    if (repos.size && unreadable.length === repos.size) {
        return { ok: false, reason: 'no merged-PR list from any of ' + repos.size + ' repo(s): ' + unreadable[0] };
    }

    attribute(sessions, byBranch);
    const recs = readSessions(opts.sessionsDir);
    const routineOf = new Map();
    for (const r of recs.records) {
        if (typeof r.cliSessionId === 'string' && typeof r.scheduledTaskId === 'string' && r.scheduledTaskId) {
            routineOf.set(r.cliSessionId, r.scheduledTaskId);
        }
    }
    const tmp = canonical(os.tmpdir());
    const byKind = Object.fromEntries(UNATTRIBUTED.map((k) => [k, { cost: 0, sessions: 0 }]));
    const routines = new Map();
    const totals = { cost: 0, merged: 0, notMerged: 0, unattributed: 0 };
    const via = { create: 0, branch: 0, checkout: 0, merge: 0 };
    let linkedToMerged = 0;
    let onlyNotMerged = 0;
    for (const s of sessions) {
        totals.cost += s.cost;
        if (!s.links.size) {
            totals.unattributed += s.cost;
            const kind = unattributedKind(s, routineOf, tmp);
            byKind[kind].cost += s.cost;
            byKind[kind].sessions++;
            if (kind === 'routine') {
                const id = routineOf.get(s.id);
                const r = routines.get(id) || { id, cost: 0, sessions: 0 };
                r.cost += s.cost;
                r.sessions++;
                routines.set(id, r);
            }
            continue;
        }
        const share = 1 / s.links.size;
        let strongest = null;
        for (const [k, kind] of s.links) {
            const pr = prs.get(k);
            if (!pr) { totals.notMerged += s.cost * share; continue; }
            if (!strongest || KINDS.indexOf(kind) < KINDS.indexOf(strongest)) strongest = kind;
            pr.cost += s.cost * share;
            for (const [fam, c] of Object.entries(s.byTier)) pr.byTier[fam] = (pr.byTier[fam] || 0) + c * share;
            for (const t of Object.keys(pr.tokens)) pr.tokens[t] += s.tokens[t] * share;
            pr.sessions.add(s.id);
            pr.via[kind]++;
            totals.merged += s.cost * share;
        }
        if (strongest) { linkedToMerged++; via[strongest]++; } else onlyNotMerged++;
    }

    const autodev = path.join(cfg, 'autodev');
    const hl = readLedger(path.join(autodev, 'headless-workers.json'));
    const ul = readLedger(path.join(autodev, 'unattended-workers.json'));
    const bad = [['headless', hl], ['unattended', ul]].filter(([, l]) => !l.ok);
    if (bad.length) return { ok: false, reason: `the ${bad[0][0]} ledger does not parse: ${bad[0][1].detail}` };

    const list = [...prs.values()].sort((a, b) => b.cost - a.cost).map((p) => ({ ...p, sessions: p.sessions.size }));
    // Cost by tier group: every merged PR summed, and one requested PR by the sessions linked to it.
    const mergedByTier = {};
    for (const p of list) for (const [fam, c] of Object.entries(p.byTier)) mergedByTier[fam] = (mergedByTier[fam] || 0) + c;
    let requested = null;
    if (opts.tierPr) {
        const key = opts.tierPr.toLowerCase();
        const byTier = {};
        let linked = 0;
        for (const s of sessions) {
            if (!s.links.has(key)) continue;
            linked++;
            for (const [fam, c] of Object.entries(s.byTier)) byTier[fam] = (byTier[fam] || 0) + c / s.links.size;
        }
        requested = { key, sessions: linked, byTier };
    }
    return {
        ok: true,
        tiers: { groups: tierGroups(), merged: mergedByTier, pr: requested },
        window: { days: opts.days, since: new Date(opts.sinceMs).toISOString() },
        basis: 'list-price equivalent; NOT a subscription bill',
        population: {
            ...pop,
            sessions: sessions.length, linkedToMerged, onlyNotMerged,
            unattributed: sessions.filter((s) => !s.links.size).length, via,
            repos: repos.size, reposUnreadable: unreadable, mergedPrs: prs.size,
            prsWithSessions: list.filter((p) => p.sessions > 0).length,
            sessionRecords: { state: recs.state, read: recs.records.length, unreadable: recs.bad, routines: routineOf.size },
        },
        cost: totals,
        unattributed: {
            byKind,
            routines: [...routines.values()].sort((a, b) => b.cost - a.cost),
        },
        prs: list,
        passes: {
            headless: hl.present ? passes(hl.records, (r) => r.code, (r) => r.startedAt,
                (r) => r.result === 'done', opts.sinceMs) : null,
            unattended: ul.present ? passes(ul.records, (r) => r.taskId, (r) => r.startedAt || r.composedAt,
                (r) => r.runStatus === 'succeeded', opts.sinceMs) : null,
        },
    };
}

/** The registry dir session-register.js writes, resolved the way that hook resolves it. */
function fleetSessionsDir(cfg) {
    return path.join(process.env.AUTODEV_FLEET_DIR || path.join(cfg, 'fleet'), 'sessions');
}

/** sessionId -> phase from the registry records, and what was read. */
function readSessionPhases(dir) {
    const phases = new Map();
    let names;
    try { names = fs.readdirSync(dir); } catch (e) {
        return { phases, read: 0, unreadable: 0, state: e.code === 'ENOENT' ? 'absent' : 'unreadable' };
    }
    let read = 0;
    let unreadable = 0;
    for (const name of names) {
        if (!name.endsWith('.json')) continue;
        let rec;
        try { rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { unreadable++; continue; }
        if (!rec || typeof rec.sessionId !== 'string') { unreadable++; continue; }
        read++;
        phases.set(rec.sessionId, phaseTag.normalise(rec.phase));
    }
    return { phases, read, unreadable, state: 'read' };
}

const PHASE_ROWS = [...phaseTag.PHASES, phaseTag.UNTAGGED];

/** Cost by phase over every priced response in the span: one row per PHASE_ROWS entry plus a total. */
function measurePhases(opts) {
    const cfg = claudePaths.configDir();
    const projects = path.join(cfg, 'projects');
    try { fs.readdirSync(projects); } catch (e) {
        return { ok: false, reason: 'no transcript directory at ' + projects + ' (' + e.code + ')' };
    }
    const { sessions, pop, phasePop } = scan(projects, opts.sinceMs);
    const reg = readSessionPhases(fleetSessionsDir(cfg));
    const rows = Object.fromEntries(PHASE_ROWS.map((p) => [p, { cost: 0, responses: 0 }]));
    let withRecord = 0;
    let tagged = 0;
    let sessionCost = 0;
    for (const s of sessions) {
        sessionCost += s.cost;
        if (reg.phases.has(s.id)) withRecord++;
        const own = reg.phases.get(s.id) || phaseTag.UNTAGGED;
        if (own !== phaseTag.UNTAGGED) tagged++;
        for (const [origin, c] of Object.entries(s.byOrigin)) {
            // Every response lands in exactly one row.
            const row = rows[origin === 'session' ? own : phaseTag.normalise(origin)];
            row.cost += c.cost;
            row.responses += c.responses;
        }
    }
    // The total IS the sum of the rows, in row order, so they agree to the last bit.
    // sessionCost, summed apart, is the cross-check that no response was dropped.
    const total = {
        cost: PHASE_ROWS.reduce((n, p) => n + rows[p].cost, 0),
        responses: PHASE_ROWS.reduce((n, p) => n + rows[p].responses, 0),
    };
    return {
        ok: true,
        window: { days: opts.days, since: new Date(opts.sinceMs).toISOString() },
        basis: 'list-price equivalent; NOT a subscription bill',
        phases: rows,
        total,
        population: {
            transcriptsRead: pop.transcriptsRead, transcriptsSkipped: pop.transcriptsSkipped, unreadable: pop.unreadable,
            responses: pop.responses, sessions: sessions.length, sessionCost,
            registry: { state: reg.state, read: reg.read, unreadable: reg.unreadable },
            sessionsWithRecord: withRecord, sessionsTagged: tagged,
            subagentFiles: phasePop.subagentFiles, subagentNoMeta: phasePop.subagentNoMeta,
            subagentMetaUnreadable: phasePop.subagentMetaUnreadable, subagentTagged: phasePop.subagentTagged,
        },
    };
}

/**
 * The --by phase table. Each row is rounded to cents and the total row is the
 * sum of those printed cents, so the printed rows add up to the printed total.
 */
function printPhases(r) {
    const cents = Object.fromEntries(PHASE_ROWS.map((p) => [p, Math.round(r.phases[p].cost * 100)]));
    const totalCents = PHASE_ROWS.reduce((n, p) => n + cents[p], 0);
    const dollars = (c) => '$' + (c / 100).toFixed(2);
    const row = (name, c, n) => `  ${name.padEnd(9)} ${dollars(c).padStart(12)}  ${pct(c, totalCents).padStart(6)}  ${n} response(s)`;
    const p = r.population;
    const lines = [
        `WORK COST BY PHASE  list-price equivalent, NOT a bill  |  last ${r.window.days} day(s), since ${r.window.since.slice(0, 16)}Z`,
        ...PHASE_ROWS.map((name) => row(name, cents[name], r.phases[name].responses)),
        row('total', totalCents, r.total.responses),
        `transcripts: ${p.transcriptsRead} read, ${p.transcriptsSkipped} older than the span, ${p.unreadable} unreadable, `
            + `${p.responses} responses priced`,
        `sessions: ${p.sessions} with usage, ${p.sessionsWithRecord} with a registry record `
            + `(registry ${p.registry.state}, ${p.registry.read} read, ${p.registry.unreadable} unreadable), ${p.sessionsTagged} tagged`,
        `subagent transcripts: ${p.subagentFiles} read, ${p.subagentTagged} tagged, ${p.subagentNoMeta} with no meta.json, `
            + `${p.subagentMetaUnreadable} with an unreadable meta.json`,
    ];
    console.log(lines.join('\n'));
}

const usd = (n) => '$' + Math.round(n).toLocaleString('en-US');
const pct = (n, d) => (d > 0 ? (100 * n / d).toFixed(1) : '0.0') + '%';
function tok(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'k';
    return String(Math.round(n));
}

function printHuman(r, top) {
    const p = r.population;
    const lines = [
        `WORK COST  list-price equivalent, NOT a bill  |  PRs merged in the last ${r.window.days} day(s), since ${r.window.since.slice(0, 16)}Z`,
        `transcripts: ${p.transcriptsRead} read, ${p.transcriptsSkipped} older than the span, ${p.unreadable} unreadable`,
        `usage rows: ${p.usageRows} in the span, ${p.repeatedRows} repeated a row of the same response, `
            + `${p.responses} responses priced (${p.fallbackPriced} at the fallback rate), `
            + `${p.advisorCalls} advisor calls priced at their own model (${p.advisorFallbackPriced} at the fallback rate)`,
        `sessions: ${p.sessions} with usage, ${p.linkedToMerged} linked to a merged PR (${p.via.create} by gh pr create, `
            + `${p.via.branch} by commit branch, ${p.via.checkout} by the branch it ran on, ${p.via.merge} by gh pr merge only), `
            + `${p.onlyNotMerged} linked only to `
            + `work not merged in the span, ${p.unattributed} unattributed`,
        `merged PRs: ${p.mergedPrs} in ${p.repos} repo(s), ${p.reposUnreadable.length} repo(s) unreadable, `
            + `${p.prsWithSessions} with at least one attributed session`,
        `cost: ${usd(r.cost.cost)} total, ${usd(r.cost.merged)} (${pct(r.cost.merged, r.cost.cost)}) to merged PRs, `
            + `${usd(r.cost.notMerged)} (${pct(r.cost.notMerged, r.cost.cost)}) to work not merged in the span, `
            + `${usd(r.cost.unattributed)} (${pct(r.cost.unattributed, r.cost.cost)}) unattributed`,
    ];
    p.reposUnreadable.forEach((u, i) => lines.push(`  unreadable repo ${i + 1} of ${p.reposUnreadable.length}: ${u}`));
    const sr = p.sessionRecords;
    // A partial read kept the records it could list: they count, and so do the folders it could not.
    lines.push(sr.state === 'read' || sr.state === 'partial'
        ? `desktop session records: ${sr.read} read, ${sr.unreadable} unreadable`
            + `${sr.state === 'partial' ? ' (some folders could not be listed)' : ''}, ${sr.routines} name a scheduled task`
        : `desktop session records: 0 read, the dir is ${sr.state}, so no session reads as routine`);
    lines.push('unattributed by kind: ' + UNATTRIBUTED.map((k) => {
        const b = r.unattributed.byKind[k];
        return `${usd(b.cost)} ${k} (${b.sessions} session(s))`;
    }).join(', '));
    const rt = r.unattributed.routines;
    if (rt.length) {
        lines.push(`top ${Math.min(5, rt.length)} of ${rt.length} routine(s): `
            + rt.slice(0, 5).map((x) => `${x.id} ${usd(x.cost)} in ${x.sessions}`).join(', '));
    }
    const shown = r.prs.filter((x) => x.sessions > 0).slice(0, top);
    lines.push(`top ${shown.length} merged PR(s) by cost:`);
    shown.forEach((x, i) => {
        lines.push(`  ${i + 1}. ${x.repo}#${x.number}  ${usd(x.cost)}  ${x.sessions} session(s)  in ${tok(x.tokens.input)}  `
            + `out ${tok(x.tokens.output)}  cache write ${tok(x.tokens.cacheWrite)}  cache read ${tok(x.tokens.cacheRead)}  `
            + x.title.slice(0, 60));
    });
    const h = r.passes.headless;
    lines.push(h ? `headless ledger: ${h.stories} code(s) active in the span, ${h.done} settled done, `
        + `median ${h.median === null ? 'n/a' : h.median} pass(es) to done, max ${h.max === null ? 'n/a' : h.max}, ${h.notDone} never settled done`
        : 'headless ledger: 0 records, no ledger file');
    const u = r.passes.unattended;
    lines.push(u ? `unattended ledger: ${u.stories} task(s) active in the span, ${u.done} succeeded, `
        + `median ${u.median === null ? 'n/a' : u.median} pass(es) to success, max ${u.max === null ? 'n/a' : u.max}, `
        + `${u.notDone} never succeeded`
        : 'unattended ledger: 0 records, no ledger file');
    console.log(lines.join('\n'));
}

const money = (n) => '$' + (n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2));

/**
 * The one-line per-tier summary, or null when a requested PR has no linked session.
 * Order: the model tiers as TIERS lists them, then other, then the reviewer.
 */
function tierLine(r, { receipts = null, days }) {
    const req = r.tiers.pr;
    if (req && req.sessions === 0) return null;
    const costs = req ? req.byTier : r.tiers.merged;
    const parts = r.tiers.groups.map((g) => `${g.label} (${g.id}) ${money(costs[g.id] || 0)}`);
    parts.push(`other models ${money(costs.other || 0)}`);
    const rev = reviewerCost(receipts, req ? req.key : null);
    parts.push(rev.usd === null
        ? `reviewer (external) n/a (${rev.read ? `${rev.n} receipt(s), none with a cost` : 'no receipts read'})`
        : `reviewer (external) ${money(rev.usd)} over ${rev.n} review(s)`);
    const scope = req ? `${req.key}, ${req.sessions} session(s)` : `${r.population.mergedPrs} merged PR(s), last ${days} day(s)`;
    return `Cost by tier (list-price equivalent, not a bill; ${scope}): ${parts.join(', ')}`;
}

function main() {
    if (has('help') || argv.includes('-h')) {
        console.log([
            'work-cost.js - tokens and list-price cost per merged PR, and passes per story',
            '',
            '  node work-cost.js                   last 7 days, human summary',
            '  node work-cost.js --days 14 --json',
            '  node work-cost.js --top 20          how many PRs the summary lists (default 10)',
            '  node work-cost.js --repo owner/name also read this repo\'s merged PRs',
            '  node work-cost.js --sessions-dir D  read desktop session records from D',
            '  node work-cost.js --tier-line       ONE line: cost by model tier, for a PR body',
            '  node work-cost.js --tier-line --pr owner/name#N [--receipts DIR]   that PR only (merged or open)',
            '  node work-cost.js --by phase        cost by phase tag: build, verify, review, untagged and a total',
            '',
            'Exit 0 measured, 2 when transcripts, every merged-PR list, or a ledger could not be read.',
        ].join('\n'));
        return;
    }
    const days = Number(val('days', 7));
    if (!(days > 0)) {
        console.error('--days needs a positive number of days');
        process.exitCode = 2;
        return;
    }
    const by = val('by', null);
    if (has('by') && by !== 'phase') {
        console.error('--by takes one value: phase');
        process.exitCode = 2;
        return;
    }
    if (by === 'phase') {
        const other = ['tier-line', 'pr', 'repo', 'receipts', 'top', 'sessions-dir'].filter(has);
        if (other.length) {
            console.error(`--by phase reads no merged PRs, so it takes no --${other.join(', --')}`);
            process.exitCode = 2;
            return;
        }
        const r = measurePhases({ days, sinceMs: Date.now() - days * 86400000 });
        if (!r.ok) {
            if (has('json')) console.log(JSON.stringify({ ok: false, reason: r.reason }));
            console.error('work-cost: COULD NOT MEASURE: ' + r.reason);
            process.exitCode = 2;
            return;
        }
        if (has('json')) console.log(JSON.stringify(r));
        else printPhases(r);
        return;
    }
    const sessionsDir = val('sessions-dir', null);
    const tierPr = val('pr', null);
    if (tierPr !== null && !PR_KEY.test(tierPr)) {
        console.error('--pr needs owner/name#NUMBER');
        process.exitCode = 2;
        return;
    }
    const r = measure({
        days, sinceMs: Date.now() - days * 86400000, repos: all('repo').concat(tierPr ? [PR_KEY.exec(tierPr)[1]] : []), tierPr,
        sessionsDir: sessionsDir ? path.resolve(sessionsDir) : desktopSessionsDir(),
    });
    if (!r.ok) {
        if (has('json')) console.log(JSON.stringify({ ok: false, reason: r.reason }));
        console.error('work-cost: COULD NOT MEASURE: ' + r.reason);
        process.exitCode = 2;
        return;
    }
    if (has('json')) { console.log(JSON.stringify(r)); return; }
    if (has('tier-line')) {
        const line = tierLine(r, { receipts: val('receipts', null), days });
        if (line === null) {
            console.error(`work-cost: COULD NOT MEASURE: no session is linked to ${tierPr}`);
            process.exitCode = 2;
            return;
        }
        console.log(line);
        return;
    }
    printHuman(r, Math.max(1, Number(val('top', 10)) || 10));
}

main();
