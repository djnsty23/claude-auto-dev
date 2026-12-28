#!/usr/bin/env node
'use strict';
// memory-consolidate.js - the offline consolidation pass ("dream") over a
// file-based memory store: one fact per Markdown file, an index MEMORY.md, and
// optionally a second index page (MEMORY-archive.md) linked from it.
//
// Sessions write memories while they work and nothing reconciles them. This
// script reads the store, beside optional session handoffs, and reports four
// classes of finding:
//
//   contradiction  two memories about one subject that may say opposite things
//   superseded     an older memory that a newer dated one replaces
//   duplicate      two memories that say the same thing
//   stale-ref      a memory naming a file, flag or PR whose state no longer matches
//
// plus a separate `hygiene` list (dead [[links]], index lines with no file, files
// with no index line), kept apart so the four class counts stay about content.
//
// DETERMINISTIC VERSUS JUDGEMENT. Everything here is plain code: dates, frontmatter,
// links, word overlap, existence checks. Whether two statements really conflict is
// a judgement the script does not make. A contradiction candidate carries
// `needs_judgement: true`, a capped confidence and the action `leave`. The model
// running the routine reads the JSON, writes its verdict into the finding, and
// sets `status: "approved"` on what it wants applied. The script makes no network
// or model call of any kind.
//
// REPORT MODE (default) changes nothing. APPLY MODE applies only approved findings:
//   - a rollback copy of every touched file goes to --rollback-dir, which must lie
//     OUTSIDE the memory folder (the folder may be mirrored somewhere public)
//   - one JSON line per change is appended to the audit log
//   - no file is ever deleted: a superseded memory gets `superseded_by:` in its
//     frontmatter and its line leaves the index
//   - a memory whose current bytes carry a [stated ...] tag is never changed
//   - a file whose bytes differ from the report's sha256 is skipped, so a second
//     apply of the same report is a no-op
//
// Usage:
//   node memory-consolidate.js <memory-dir> [--sessions <dir>] [--repo <dir>]...
//        [--home <dir>] [--pr-state <file.json>] [--out <report.json>]
//        [--summary <summary.md>] [--top N] [--json]
//   node memory-consolidate.js --apply <report.json> --rollback-dir <dir> [--memory-dir <dir>] [--audit-log <file>]
//
// --pr-state is the offline PR resolver: {"<repo>#<n>": "open|merged|closed"}.
// The routine builds it (for example with `gh pr view`); the script never fetches.
//
// Exit codes: 0 clean (report) or every approved change applied (apply),
//             1 findings (report) or an approved change was skipped (apply),
//             2 could not read the input, or apply refused to start.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TOOL = 'memory-consolidate';
const REPORT_VERSION = 1;
const SUB_INDEX = /^MEMORY-[^/\\]+\.md$/;

const USAGE = `usage:
  node memory-consolidate.js <memory-dir> [--sessions <dir>] [--repo <dir>]... [--home <dir>]
       [--pr-state <file.json>] [--out <report.json>] [--summary <summary.md>] [--top N] [--json]
  node memory-consolidate.js --apply <report.json> --rollback-dir <dir> [--memory-dir <dir>] [--audit-log <file>]
Report mode changes nothing. Exit 0 clean, 1 findings, 2 could not read.`;

// ---------------------------------------------------------------- arguments

function parseArgs(argv) {
    const o = { repos: [], top: 20, positional: [] };
    const takes = new Set(['--sessions', '--repo', '--home', '--pr-state', '--out', '--summary', '--top', '--apply', '--memory-dir', '--rollback-dir', '--audit-log']);
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') o.help = true;
        else if (a === '--json') o.json = true;
        else if (takes.has(a)) {
            const v = argv[++i];
            if (v === undefined) { o.error = `${a} needs a value`; break; }
            if (a === '--repo') o.repos.push(v);
            else if (a === '--top') o.top = Math.max(1, Number(v) || 20);
            else o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v;
        } else if (a.startsWith('--')) { o.error = `unknown flag ${a}`; break; }
        else o.positional.push(a);
    }
    return o;
}

// ---------------------------------------------------------------- parsing

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

// Frontmatter with the nested `metadata:` block flattened: the first occurrence
// of a key wins, so a top-level key beats a nested one written after it.
function parseFrontmatter(text) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
    if (!m) return { fm: {}, body: text, hasFm: false };
    const fm = {};
    for (const line of m[1].split(/\r?\n/)) {
        const kv = /^\s*([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
        if (!kv) continue;
        let v = kv[2].trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (v && fm[kv[1]] === undefined) fm[kv[1]] = v;
    }
    return { fm, body: text.slice(m[0].length), hasFm: true };
}

function aliasesOf(fm) {
    return String(fm.aliases || '').replace(/^\[|\]$/g, '').split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

function validDate(s) {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const TAG_RE = /\[(?:stated|measured|inferred|reported)\s+(\d{4}-\d{2}-\d{2})/g;
const STATED_RE = /\[stated\b/;

// The newest dated tag in the text, else frontmatter `modified:`, else mtime.
// The source is reported, because an mtime date is much weaker evidence.
function memoryDate(raw, fm, mtimeMs) {
    const tags = [...raw.matchAll(TAG_RE)].map((x) => x[1]).filter(validDate).sort();
    if (tags.length) return { date: tags[tags.length - 1], source: 'tag' };
    const mod = String(fm.modified || '').slice(0, 10);
    if (validDate(mod)) return { date: mod, source: 'frontmatter' };
    return { date: new Date(mtimeMs).toISOString().slice(0, 10), source: 'mtime' };
}

const STOP = new Set(('that this with from have when what into only they them then than were will your their ' +
    'there which while after before about every other each also does done just more most must never always ' +
    'should would could been being over under same andy says said stated measured inferred reported ' +
    'runs session sessions claude high work check read main live standing auto ' +
    'memory memories file files line lines name description type project feedback reference user').split(' '));

function tokens(text) {
    const out = new Set();
    for (const w of String(text).toLowerCase().match(/[a-z0-9]{4,}/g) || []) {
        if (STOP.has(w) || /^\d+$/.test(w)) continue;
        out.add(w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w);
    }
    return out;
}

function overlap(a, b) {
    if (!a.size || !b.size) return { shared: 0, minRatio: 0, jaccard: 0 };
    let shared = 0;
    for (const w of a) if (b.has(w)) shared++;
    return { shared, minRatio: shared / Math.min(a.size, b.size), jaccard: shared / (a.size + b.size - shared) };
}

function linksIn(text) { return [...text.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => m[1]); }
function wikiLinks(text) { return [...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1].trim()); }

function lineOf(text, index) { return text.slice(0, index).split('\n').length; }

// ---------------------------------------------------------------- loading

function loadStore(memDir) {
    const all = fs.readdirSync(memDir).filter((f) => f.endsWith('.md')).sort();
    const indexPath = path.join(memDir, 'MEMORY.md');
    const index = { files: [], links: [] };
    if (all.includes('MEMORY.md')) {
        const raw = fs.readFileSync(indexPath, 'utf8');
        index.files.push({ file: 'MEMORY.md', raw, sha256: sha256(raw) });
        for (const l of linksIn(raw)) index.links.push({ link: l, from: 'MEMORY.md' });
    }
    // One hop: a MEMORY-*.md that MEMORY.md links to is part of the index.
    for (const { link } of [...index.links]) {
        const base = path.basename(link);
        if (SUB_INDEX.test(base) && all.includes(base) && !index.files.some((x) => x.file === base)) {
            const raw = fs.readFileSync(path.join(memDir, base), 'utf8');
            index.files.push({ file: base, raw, sha256: sha256(raw) });
            for (const l of linksIn(raw)) index.links.push({ link: l, from: base });
        }
    }
    const indexNames = new Set(index.files.map((x) => x.file));
    const memories = [];
    for (const file of all) {
        if (indexNames.has(file)) continue;
        const full = path.join(memDir, file);
        const raw = fs.readFileSync(full, 'utf8');
        const { fm, body } = parseFrontmatter(raw);
        const { date, source } = memoryDate(raw, fm, fs.statSync(full).mtimeMs);
        const name = fm.name || file.replace(/\.md$/, '');
        const head = `${name.replace(/-/g, ' ')} ${fm.description || ''}`;
        memories.push({
            file, name, raw, body, fm, date, dateSource: source,
            aliases: aliasesOf(fm),
            description: fm.description || '',
            stated: STATED_RE.test(raw),
            supersededBy: fm.superseded_by || null,
            sha256: sha256(raw),
            headTokens: tokens(head),
            bodyTokens: tokens(body),
            normBody: body.toLowerCase().replace(/\s+/g, ' ').trim(),
        });
    }
    return { memories, index, mdCount: all.length };
}

function nameResolver(memories) {
    const map = new Map();
    for (const m of memories) {
        map.set(m.name, m);
        map.set(m.file.replace(/\.md$/, ''), m);
        for (const a of m.aliases) if (!map.has(a)) map.set(a, m);
    }
    return (n) => map.get(n) || null;
}

// Names that resolve outside the store: the global memory dir and rule files
// next to it, when the store sits at <config>/projects/<slug>/memory.
function externalNames(memDir, home) {
    const out = new Set();
    const dirs = [path.join(memDir, '..', '..', '..', 'memory'), path.join(memDir, '..', '..', '..', 'rules')];
    if (home) dirs.push(path.join(home, '.claude', 'memory'), path.join(home, '.claude', 'rules'));
    for (const d of dirs) {
        let fl = [];
        try { fl = fs.readdirSync(d).filter((f) => f.endsWith('.md')); } catch { continue; }
        for (const f of fl) {
            out.add(f.replace(/\.md$/, ''));
            try {
                const { fm } = parseFrontmatter(fs.readFileSync(path.join(d, f), 'utf8'));
                if (fm.name) out.add(fm.name);
                for (const a of aliasesOf(fm)) out.add(a);
            } catch { /* basename still counts */ }
        }
    }
    return out;
}

// ---------------------------------------------------------------- detectors

const SUPERSEDE_MARK = /\b(supersedes|superseded|replaces|reverses|overrides|obsoletes|retires)\b/gi;
const NEGATION = /\b(nothing|not|no|none|never)\b/i;

// (b) explicit: "Supersedes [[x]]" in the newer memory, link and marker on one line.
function detectExplicitSupersede(memories, resolve) {
    const out = [];
    for (const a of memories) {
        if (a.supersededBy) continue;
        const lines = a.body.split(/\r?\n/);
        lines.forEach((line, i) => {
            for (const mk of line.matchAll(SUPERSEDE_MARK)) {
                const after = line.slice(mk.index + mk[0].length, mk.index + mk[0].length + 120);
                const link = /\[\[([^\]]+)\]\]/.exec(after);
                if (!link) continue;
                const between = after.slice(0, link.index);
                const before = line.slice(Math.max(0, mk.index - 20), mk.index);
                if (NEGATION.test(between) || /\b(not|never|n't)\s*$/i.test(before)) continue;
                // "superseded by [[x]]" names the NEWER one, so the line's own memory is the old one.
                // A bare "superseded" is an adjective ("the deployment was superseded"), not a claim.
                const passive = /^superseded$/i.test(mk[1]);
                if (passive && !/^\s*by\s*$/i.test(between)) continue;
                const target = resolve(link[1].trim());
                if (!target || target === a) continue;
                const [newer, older] = passive ? [target, a] : [a, target];
                if (older.supersededBy) continue;
                const dated = newer.date > older.date;
                // "supersedes the X line in [[y]]" replaces part of y: an update, not a retirement.
                const partial = between.trim().length > 25 || /\b(line|part|section|rule|half|step)\b/i.test(between);
                out.push({
                    class: 'superseded', kind: partial ? 'partial-marker' : 'explicit-marker',
                    files: [older.file, newer.file],
                    evidence: [{ file: a.file, line: lineOf(a.raw, a.raw.indexOf(line)), text: snippet(line, mk.index) }],
                    confidence: (dated ? 0.9 : (newer.date === older.date ? 0.7 : 0.4)) - (partial ? 0.25 : 0),
                    action: partial
                        ? { type: 'update', file: older.file, find: null, replace: null }
                        : { type: 'mark-superseded', file: older.file, superseded_by: newer.name },
                    protected: older.stated,
                    needs_judgement: partial,
                    note: (dated ? `newer (${newer.date}) names older (${older.date})` : `dates do not order the pair (${newer.date} vs ${older.date})`) +
                        (partial ? '; replaces only part of the older memory' : ''),
                });
                break;
            }
        });
    }
    return out;
}

function pairKey(a, b) { return [a, b].sort().join('\u0000'); }

// (c) duplicates: identical normalised bodies, then high shared vocabulary.
// Thresholds measured on a real store, see the suite header.
// [measured 2026-11-29, one real store of 439 memories] no pair had Jaccard over
// 0.35. The overlap-of-smaller shape alone (0.7, as memory-audit.js uses) flagged one
// long reference file against three unrelated short ones at Jaccard 0.02 to 0.04,
// and Jaccard 0.2 to 0.25 read by hand as topical neighbours, not duplicates.
const DUP_JACCARD = 0.3;
const DUP_MIN_RATIO = 0.7;
const DUP_JACCARD_WITH_RATIO = 0.15;

function detectDuplicates(memories, taken) {
    const out = [];
    const live = memories.filter((m) => !m.supersededBy);
    for (let i = 0; i < live.length; i++) {
        for (let j = i + 1; j < live.length; j++) {
            const a = live[i], b = live[j];
            const key = pairKey(a.file, b.file);
            if (taken.has(key)) continue;
            let confidence = 0, kind = '';
            if (a.normBody && a.normBody === b.normBody) { confidence = 1; kind = 'identical-body'; }
            else {
                const ov = overlap(a.bodyTokens, b.bodyTokens);
                if (ov.shared < 8) continue;
                if (ov.jaccard < DUP_JACCARD && !(ov.minRatio >= DUP_MIN_RATIO && ov.jaccard >= DUP_JACCARD_WITH_RATIO)) continue;
                confidence = Math.min(0.95, 0.4 + ov.jaccard);
                kind = `shared-vocabulary ${Math.round(ov.minRatio * 100)}% of smaller, jaccard ${Math.round(ov.jaccard * 100)}%`;
            }
            const [keep, retire] = (a.date > b.date || (a.date === b.date && a.body.length >= b.body.length)) ? [a, b] : [b, a];
            taken.add(key);
            out.push({
                class: 'duplicate', kind,
                files: [retire.file, keep.file],
                evidence: [
                    { file: a.file, line: 1, text: (a.description || a.name).slice(0, 240) },
                    { file: b.file, line: 1, text: (b.description || b.name).slice(0, 240) },
                ],
                confidence,
                action: { type: 'merge', keep: keep.file, retire: retire.file, superseded_by: keep.name },
                protected: retire.stated,
                needs_judgement: confidence < 1,
            });
        }
    }
    return out;
}

// Same subject: the name and description share enough vocabulary.
const SUBJECT_JACCARD = 0.2;
const SUBJECT_MIN_SHARED = 4;
const REVERSAL = /\b(no longer|instead of|reverses|replaces|now (?:uses|runs|goes|is|are)|switched to|changed to|from now on)\b/i;
const OPPOSITES = [
    [/\balways\b/i, /\bnever\b/i],
    [/\benabled\b|\bon\b(?= (?:since|by default|again))|\bturned on\b/i, /\bdisabled\b|\boff\b|\bturned off\b/i],
    [/\ballowed\b|\bapproved\b|\bpermitted\b/i, /\bforbidden\b|\bbanned\b|\bnot allowed\b|\brejected\b/i],
    [/\bauto(?:matic(?:ally)?)?\b/i, /\bmanual(?:ly)?\b|\bby hand\b/i],
    [/\bpublic\b/i, /\bprivate\b/i],
];

function opposition(aText, bText) {
    for (const [p, q] of OPPOSITES) {
        const ap = p.exec(aText), bq = q.exec(bText), aq = q.exec(aText), bp = p.exec(bText);
        if (ap && bq && !aq) return [ap[0], bq[0]];
        if (aq && bp && !ap) return [aq[0], bp[0]];
    }
    return null;
}

// (b) implicit and (a): same-subject pairs. A newer memory with a reversal cue is a
// supersession candidate, a pair with opposing markers is a contradiction candidate.
// Both need the model's judgement, so neither carries an action that edits a file
// until the model fills one in.
function detectSubjectPairs(memories, taken) {
    const out = [];
    const live = memories.filter((m) => !m.supersededBy);
    for (let i = 0; i < live.length; i++) {
        for (let j = i + 1; j < live.length; j++) {
            const a = live[i], b = live[j];
            const key = pairKey(a.file, b.file);
            if (taken.has(key)) continue;
            const ov = overlap(a.headTokens, b.headTokens);
            if (ov.shared < SUBJECT_MIN_SHARED || ov.jaccard < SUBJECT_JACCARD) continue;
            const shared = [...a.headTokens].filter((w) => b.headTokens.has(w)).slice(0, 8);
            const [newer, older] = a.date >= b.date ? [a, b] : [b, a];
            const headOf = (m) => `${m.description}\n${m.body.slice(0, 600)}`;
            const rev = newer.date > older.date ? REVERSAL.exec(headOf(newer)) : null;
            if (rev) {
                taken.add(key);
                out.push({
                    class: 'superseded', kind: 'newer-reverses',
                    files: [older.file, newer.file],
                    evidence: [
                        { file: newer.file, line: lineOf(newer.raw, Math.max(0, newer.raw.indexOf(rev[0]))), text: snippet(headOf(newer), rev.index) },
                        { file: older.file, line: 1, text: (older.description || older.name).slice(0, 240) },
                    ],
                    confidence: Math.min(0.6, 0.3 + ov.jaccard / 2),
                    action: { type: 'mark-superseded', file: older.file, superseded_by: newer.name },
                    protected: older.stated,
                    needs_judgement: true,
                    note: `shared subject words: ${shared.join(', ')}; newer ${newer.date}, older ${older.date}`,
                });
                continue;
            }
            const opp = opposition(headOf(a), headOf(b));
            taken.add(key);
            if (!opp) {
                out.push({
                    class: 'contradiction', kind: 'same-subject',
                    files: [a.file, b.file],
                    evidence: [
                        { file: a.file, line: 1, text: (a.description || a.name).slice(0, 240) },
                        { file: b.file, line: 1, text: (b.description || b.name).slice(0, 240) },
                    ],
                    confidence: Math.min(0.3, ov.jaccard),
                    action: { type: 'leave' },
                    protected: a.stated || b.stated,
                    needs_judgement: true,
                    judgement: null,
                    note: `shared subject words: ${shared.join(', ')}; no opposing marker, read both for a conflict`,
                });
                continue;
            }
            out.push({
                class: 'contradiction', kind: 'opposing-markers',
                files: [a.file, b.file],
                evidence: [
                    { file: a.file, line: 1, text: snippet(headOf(a), headOf(a).search(new RegExp(`\\b${escapeRe(opp[0])}\\b`, 'i'))) },
                    { file: b.file, line: 1, text: snippet(headOf(b), headOf(b).search(new RegExp(`\\b${escapeRe(opp[1])}\\b`, 'i'))) },
                ],
                confidence: Math.min(0.5, 0.2 + ov.jaccard / 2),
                action: { type: 'leave' },
                protected: a.stated || b.stated,
                needs_judgement: true,
                judgement: null,
                note: `shared subject words: ${shared.join(', ')}; markers "${opp[0]}" vs "${opp[1]}"`,
            });
        }
    }
    return out;
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function snippet(text, at) {
    const i = Math.max(0, at);
    return text.slice(Math.max(0, i - 80), i + 160).replace(/\s+/g, ' ').trim();
}

// (d) stale references. Only references that resolve unambiguously are checked:
// `~/...` and absolute drive paths, and repo-relative paths whose first segment
// exists in a --repo root. Bare basenames and unqualified PR numbers are counted
// as unresolved, never reported.
const PATHISH = /^(~[\\/]|[A-Za-z]:[\\/]|[A-Za-z0-9_.-]+[\\/])[^\s]*$/;

function cleanRef(s) {
    return s.replace(/[)\],.;:]+$/, '').replace(/:\d+(?::\d+)?$/, '');
}

// ENOENT only: a locked or protected file (a pagefile, a busy lock) exists.
function missing(p) {
    try { fs.statSync(p); return false; } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
}

function resolveRef(ref, ctx) {
    if (/[*<>{}$|?]/.test(ref) || /^https?:/i.test(ref) || ref.includes('...')) return { status: 'unresolved' };
    // Runtime files exist only while something holds them.
    if (/\.(lock|pid|tmp|sock)$/i.test(ref)) return { status: 'unresolved' };
    // A memory about another machine (WSL, the Mac) has another home, so ~ is ambiguous there.
    if (/^~[\\/]/.test(ref)) return ctx.foreignHome ? { status: 'unresolved' } : { status: 'checked', abs: path.join(ctx.home, ref.slice(2)) };
    if (/^[A-Za-z]:[\\/]/.test(ref)) {
        if (process.platform !== 'win32') return { status: 'unresolved' };
        // Shallow drive paths are system files, other machines' paths (a CI runner's
        // C:\Users\RUNNER~1) or a path cut at a space (C:/Program): too ambiguous.
        if (ref.replace(/[\\/]+$/, '').split(/[\\/]+/).length < 4) return { status: 'unresolved' };
        return { status: 'checked', abs: ref };
    }
    // Repo-relative: memories cite paths in many repos, so a short path such as
    // scripts/deploy.js is ambiguous. Checked only when it has three or more
    // segments and its parent directory exists in a --repo root. A dot-directory
    // (.claude/...) is per-worktree, so it is never resolved against a root.
    const segs = ref.replace(/[\\/]+$/, '').split(/[\\/]/);
    if (segs.length < 3 || segs[0].startsWith('.')) return { status: 'unresolved' };
    const roots = ctx.repos.filter((r) => !missing(path.join(r, ...segs.slice(0, -1))));
    if (!roots.length) return { status: 'unresolved' };
    const hit = roots.map((r) => path.join(r, ref)).find((p) => !missing(p));
    return { status: 'checked', abs: hit || path.join(roots[0], ref), roots };
}

const FOREIGN_HOME = /\b(?:WSL|wsl\.exe|on the Mac|macOS)\b/i;
const OPEN_CLAIM = /\b(?:opened|open|unmerged|not merged|awaiting merge|pending merge|still open)\b/i;
const QUALIFIED_PR = /\b([A-Za-z0-9_.-]+)\s*(?:PR\s*)?#(\d{1,5})\b/g;

function detectStaleRefs(memories, ctx) {
    const out = [];
    const pop = { paths_checked: 0, flags_checked: 0, prs_checked: 0, unresolved: 0 };
    for (const m of memories) {
        if (m.supersededBy) continue;
        const mctx = { ...ctx, foreignHome: FOREIGN_HOME.test(m.body) };
        const lines = m.body.split(/\r?\n/);
        const bodyStart = lineOf(m.raw, m.raw.indexOf(m.body));
        lines.forEach((line, i) => {
            const lineNo = bodyStart + i;
            for (const tick of line.matchAll(/`([^`]+)`/g)) {
                const content = tick[1].trim();
                // A lone path with spaces (C:/Program Files/...) is one reference.
                const parts = /^(~[\\/]|[A-Za-z]:[\\/])/.test(content) && !/\s-/.test(content) ? [content] : content.split(/\s+/);
                let script = null, scriptAt = -1;
                for (const [pi, raw] of parts.entries()) {
                    const ref = cleanRef(raw.replace(/^["']|["']$/g, ''));
                    if (!PATHISH.test(ref) || ref.startsWith('--')) continue;
                    const r = resolveRef(ref, mctx);
                    if (r.status !== 'checked') { pop.unresolved++; continue; }
                    pop.paths_checked++;
                    if (!missing(r.abs)) {
                        if (!script && /\.(js|mjs|cjs|ts|ps1|sh|py)$/.test(ref)) { script = r.abs; scriptAt = pi; }
                        continue;
                    }
                    const parentGone = missing(path.dirname(r.abs));
                    out.push({
                        class: 'stale-ref', kind: 'missing-path',
                        files: [m.file],
                        evidence: [{ file: m.file, line: lineNo, text: line.trim().slice(0, 240) }],
                        // A repo-relative path may belong to a repo that was not passed.
                        confidence: parentGone ? 0.5 : (r.roots ? 0.6 : 0.8),
                        action: { type: 'update', file: m.file, find: null, replace: null },
                        protected: m.stated,
                        needs_judgement: true,
                        note: `\`${ref}\` does not exist${parentGone ? ', nor does its parent directory' : ''}`,
                    });
                }
                if (!script) continue;
                let src = null;
                // A flag before the script belongs to a wrapper (doppler run --project ...).
                for (const raw of parts.slice(scriptAt + 1)) {
                    const flag = /^(--[a-z][a-z0-9-]+)(?:=.*)?$/.exec(raw);
                    if (!flag) continue;
                    if (src === null) { try { src = fs.readFileSync(script, 'utf8'); } catch { src = ''; } }
                    pop.flags_checked++;
                    if (src.includes(flag[1])) continue;
                    out.push({
                        class: 'stale-ref', kind: 'unknown-flag',
                        files: [m.file],
                        evidence: [{ file: m.file, line: lineNo, text: line.trim().slice(0, 240) }],
                        confidence: 0.6,
                        action: { type: 'update', file: m.file, find: null, replace: null },
                        protected: m.stated,
                        needs_judgement: true,
                        note: `${flag[1]} does not appear in ${path.basename(script)}`,
                    });
                }
            }
            if (!/#\d/.test(line)) return;
            for (const pr of line.matchAll(QUALIFIED_PR)) {
                const key = `${pr[1].toLowerCase()}#${pr[2]}`;
                const state = ctx.prState.get(key);
                if (!state) { pop.unresolved++; continue; }
                pop.prs_checked++;
                const near = line.slice(Math.max(0, pr.index - 40), pr.index + pr[0].length + 40);
                if (!OPEN_CLAIM.test(near) || state === 'open') continue;
                out.push({
                    class: 'stale-ref', kind: 'pr-state',
                    files: [m.file],
                    evidence: [{ file: m.file, line: lineNo, text: line.trim().slice(0, 240) }],
                    confidence: 0.75,
                    action: { type: 'update', file: m.file, find: null, replace: null },
                    protected: m.stated,
                    needs_judgement: true,
                    note: `memory reads as open, ${key} is ${state} (${ctx.prSource.get(key) || 'pr-state'})`,
                });
            }
        });
    }
    // One finding per memory and kind, carrying every reference as evidence.
    const grouped = new Map();
    for (const f of out) {
        const k = `${f.files[0]}\u0000${f.kind}`;
        const g = grouped.get(k);
        if (!g) { grouped.set(k, { ...f, notes: [f.note] }); continue; }
        g.evidence.push(...f.evidence);
        if (!g.notes.includes(f.note)) g.notes.push(f.note);
        g.confidence = Math.max(g.confidence, f.confidence);
    }
    const findings = [...grouped.values()].map(({ notes, ...f }) => ({ ...f, note: notes.join('; ') }));
    return { findings, population: pop };
}

// Session handoffs: a newer handoff line that names a memory with a retirement word
// is evidence for supersession, and "<repo> #N merged" lines feed the PR resolver.
const RETIRE_WORD = /\b(superseded|obsolete|retired|reverted|no longer true|wrong|outdated|withdrawn)\b/i;

function readSessions(dir) {
    const out = [];
    const walk = (d, depth) => {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) { if (depth < 2) walk(p, depth + 1); continue; }
            if (!/\.(md|txt)$/i.test(e.name)) continue;
            try {
                const st = fs.statSync(p);
                if (st.size > 2 * 1024 * 1024) continue;
                const named = /(\d{4}-\d{2}-\d{2})/.exec(e.name);
                out.push({ file: path.relative(dir, p), text: fs.readFileSync(p, 'utf8'), date: named && validDate(named[1]) ? named[1] : new Date(st.mtimeMs).toISOString().slice(0, 10) });
            } catch { /* unreadable handoff: skipped, counted below */ }
        }
    };
    walk(dir, 0);
    return out;
}

function prStateFromSessions(sessions, prState, prSource) {
    for (const s of sessions) {
        for (const line of s.text.split(/\r?\n/)) {
            if (!/\b(merged|landed)\b/i.test(line)) continue;
            for (const pr of line.matchAll(QUALIFIED_PR)) {
                const key = `${pr[1].toLowerCase()}#${pr[2]}`;
                if (!prState.has(key)) { prState.set(key, 'merged'); prSource.set(key, `session ${s.file}`); }
            }
        }
    }
}

function detectSessionSupersede(memories, sessions, taken) {
    const out = [];
    for (const m of memories) {
        if (m.supersededBy || m.name.length < 8) continue;
        for (const s of sessions) {
            if (s.date <= m.date) continue;
            const lines = s.text.split(/\r?\n/);
            const idx = lines.findIndex((l) => (l.includes(m.name) || l.includes(m.file)) && RETIRE_WORD.test(l));
            if (idx < 0) continue;
            const key = `session\u0000${m.file}`;
            if (taken.has(key)) break;
            taken.add(key);
            out.push({
                class: 'superseded', kind: 'session-evidence',
                files: [m.file],
                evidence: [{ file: `sessions/${s.file}`, line: idx + 1, text: lines[idx].trim().slice(0, 240) }],
                confidence: 0.5,
                action: { type: 'mark-superseded', file: m.file, superseded_by: null },
                protected: m.stated,
                needs_judgement: true,
                note: `handoff dated ${s.date} is newer than the memory (${m.date})`,
            });
            break;
        }
    }
    return out;
}

// Hygiene: index and link drift. Deterministic and kept out of the class counts.
function detectHygiene(store, resolve, external, memDir) {
    const out = [];
    const files = new Set(store.memories.map((m) => m.file).concat(store.index.files.map((x) => x.file)));
    for (const { link, from } of store.index.links) {
        if (files.has(path.basename(link)) || fs.existsSync(path.resolve(memDir, link))) continue;
        out.push({ kind: 'index-dead-entry', files: [from], detail: `${from} links ${link}, which does not exist` });
    }
    if (store.index.files.length) {
        const linked = new Set(store.index.links.map((l) => path.basename(l.link)));
        for (const m of store.memories) {
            if (m.supersededBy || linked.has(m.file)) continue;
            out.push({ kind: 'unindexed', files: [m.file], detail: `${m.file} has no index line` });
        }
    }
    for (const m of store.memories) {
        for (const l of new Set(wikiLinks(m.body))) {
            if (resolve(l) || external.has(l)) continue;
            out.push({ kind: 'dead-link', files: [m.file], detail: `${m.file} links [[${l}]], which no memory defines` });
        }
    }
    return out;
}

// ---------------------------------------------------------------- report

function buildReport(opts) {
    const memDir = path.resolve(opts.memDir);
    const store = loadStore(memDir);
    const resolve = nameResolver(store.memories);
    const home = path.resolve(opts.home || os.homedir());
    const external = externalNames(memDir, home);
    const prState = new Map(), prSource = new Map();
    for (const [k, v] of Object.entries(opts.prState || {})) { prState.set(k.toLowerCase(), String(v).toLowerCase()); prSource.set(k.toLowerCase(), 'pr-state'); }
    const sessions = opts.sessions ? readSessions(path.resolve(opts.sessions)) : [];
    prStateFromSessions(sessions, prState, prSource);
    const ctx = { home, repos: (opts.repos || []).map((r) => path.resolve(r)), prState, prSource, driveOk: false };

    // Precedence per pair: explicit supersession, then duplicate, then the
    // same-subject candidates. One pair lands in one class only.
    const taken = new Set();
    const explicit = detectExplicitSupersede(store.memories, resolve);
    for (const f of explicit) taken.add(pairKey(f.files[0], f.files[1]));
    const dups = detectDuplicates(store.memories, taken);
    const subject = detectSubjectPairs(store.memories, taken);
    const sessionSup = detectSessionSupersede(store.memories, sessions, taken);
    const stale = detectStaleRefs(store.memories, ctx);
    const hygiene = detectHygiene(store, resolve, external, memDir);

    const findings = [...explicit, ...dups, ...subject, ...sessionSup, ...stale.findings]
        .sort((x, y) => y.confidence - x.confidence || x.class.localeCompare(y.class) || x.files[0].localeCompare(y.files[0]))
        .map((f, i) => ({ id: `F${String(i + 1).padStart(3, '0')}`, status: 'proposed', ...f }));
    const counts = { contradiction: 0, superseded: 0, duplicate: 0, 'stale-ref': 0 };
    for (const f of findings) counts[f.class]++;
    const hygieneCounts = {};
    for (const h of hygiene) hygieneCounts[h.kind] = (hygieneCounts[h.kind] || 0) + 1;
    const n = store.memories.filter((m) => !m.supersededBy).length;

    const fileTable = {};
    for (const m of store.memories) fileTable[m.file] = { sha256: m.sha256, stated: m.stated, date: m.date, date_source: m.dateSource, superseded_by: m.supersededBy };
    for (const x of store.index.files) fileTable[x.file] = { sha256: x.sha256, index: true };

    return {
        tool: TOOL, version: REPORT_VERSION, generated_at: new Date().toISOString(),
        memory_dir: memDir,
        population: {
            md_files_read: store.mdCount,
            memories: store.memories.length,
            already_superseded: store.memories.length - n,
            index_files: store.index.files.map((x) => x.file),
            index_links: store.index.links.length,
            pairs_compared: (n * (n - 1)) / 2,
            session_files_read: sessions.length,
            repos: ctx.repos.length,
            ...stale.population,
        },
        counts, hygiene_counts: hygieneCounts,
        findings, hygiene, files: fileTable,
        judgement_protocol: 'Findings with needs_judgement are candidates. The model reads both files, writes `judgement` (conflict | no-conflict | superseded | duplicate | stale | fine) and a reason, fills any action fields left null, and sets status to "approved" only for changes it wants applied. Findings with protected: true are reported only: apply refuses them.',
    };
}

function renderSummary(report, top) {
    const lines = [];
    const c = report.counts;
    lines.push(`# Memory consolidation report`, '');
    lines.push(`Generated ${report.generated_at}. Report mode: nothing was changed.`, '');
    lines.push(`Read ${report.population.md_files_read} Markdown files, ${report.population.memories} memories, ` +
        `${report.population.pairs_compared} pairs compared, ${report.population.session_files_read} session files, ` +
        `${report.population.paths_checked} paths and ${report.population.flags_checked} flags and ${report.population.prs_checked} PRs checked, ` +
        `${report.population.unresolved} references left unresolved.`, '');
    lines.push('| class | findings |', '|---|---|');
    for (const k of Object.keys(c)) lines.push(`| ${k} | ${c[k]} |`);
    lines.push(`| hygiene | ${report.hygiene.length} (${Object.entries(report.hygiene_counts).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}) |`, '');
    lines.push(`## Top ${Math.min(top, report.findings.length)} by confidence`, '');
    for (const f of report.findings.slice(0, top)) {
        lines.push(`### ${f.id} ${f.class} (${f.kind}), confidence ${f.confidence.toFixed(2)}${f.protected ? ', protected [stated]' : ''}`);
        lines.push(`Files: ${f.files.map((x) => `\`${x}\``).join(', ')}`);
        if (f.note) lines.push(`Note: ${f.note}`);
        for (const e of f.evidence) lines.push(`- \`${e.file}:${e.line}\` ${e.text.replace(/\|/g, '\\|')}`);
        lines.push(`Proposed: ${f.action.type}${f.action.superseded_by ? ` (superseded_by ${f.action.superseded_by})` : ''}${f.needs_judgement ? ', needs judgement' : ''}`, '');
    }
    return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------- apply

function realish(p) {
    // realpath of the deepest existing ancestor, plus the rest, so a rollback dir
    // that does not exist yet still compares against the memory dir correctly.
    let cur = path.resolve(p);
    const rest = [];
    while (!fs.existsSync(cur)) {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        rest.unshift(path.basename(cur));
        cur = parent;
    }
    let base = cur;
    try { base = fs.realpathSync.native(cur); } catch { /* keep resolved */ }
    return path.join(base, ...rest);
}

function isInside(child, parent) {
    const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const rel = path.relative(norm(realish(parent)), norm(realish(child)));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function writeAtomic(file, text) {
    const tmp = `${file}.consolidate-tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
}

function addSupersededBy(raw, name) {
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    const line = `superseded_by: ${name}`;
    if (!m) return `---${eol}${line}${eol}---${eol}${raw}`;
    const fmLines = m[1].split(/\r?\n/).filter((l) => !/^superseded_by:/.test(l));
    fmLines.push(line);
    return `---${eol}${fmLines.join(eol)}${eol}---` + raw.slice(m[0].length);
}

function removeIndexLines(raw, file) {
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const re = new RegExp(`\\]\\((?:\\./)?${escapeRe(file)}\\)`);
    const kept = raw.split(/\r?\n/).filter((l) => !re.test(l));
    return kept.join(eol);
}

function applyReport(opts) {
    let report;
    try { report = JSON.parse(fs.readFileSync(opts.apply, 'utf8')); } catch (e) { return { code: 2, msg: `could not read report: ${e.message}` }; }
    if (report.tool !== TOOL || !report.memory_dir || !Array.isArray(report.findings)) return { code: 2, msg: 'not a memory-consolidate report' };
    const memDir = report.memory_dir;
    if (!fs.existsSync(memDir)) return { code: 2, msg: `memory dir ${memDir} does not exist` };
    const expectedDir = opts.memoryDir || opts.positional[0];
    if (expectedDir) {
        const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
        if (norm(realish(memDir)) !== norm(realish(expectedDir))) {
            return { code: 2, msg: 'refused: report memory_dir does not match --memory-dir' };
        }
    }
    const rootIndex = path.join(memDir, 'MEMORY.md');
    if (!fs.existsSync(rootIndex) || fs.lstatSync(rootIndex).isSymbolicLink()) {
        return { code: 2, msg: `refused: ${memDir} has no MEMORY.md index` };
    }
    if (!opts.rollbackDir) return { code: 2, msg: '--rollback-dir is required for --apply' };
    const auditLog = opts.auditLog || path.join(opts.rollbackDir, 'audit.jsonl');
    if (isInside(opts.rollbackDir, memDir)) return { code: 2, msg: 'refused: --rollback-dir is inside the memory folder' };
    if (isInside(auditLog, memDir)) return { code: 2, msg: 'refused: --audit-log is inside the memory folder' };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const runDir = path.join(opts.rollbackDir, stamp);
    const approved = report.findings.filter((f) => f.status === 'approved');
    const results = { applied: 0, skipped: 0, lines: [] };
    const audit = (entry) => {
        fs.mkdirSync(path.dirname(auditLog), { recursive: true });
        fs.appendFileSync(auditLog, JSON.stringify({ ts: new Date().toISOString(), report: path.basename(opts.apply), ...entry }) + '\n');
    };
    const backup = (file) => {
        const dest = path.join(runDir, file);
        if (fs.existsSync(dest)) return dest;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(memDir, file), dest);
        return dest;
    };
    const skip = (f, file, reason) => {
        results.skipped++;
        results.lines.push(`skip ${f.id} ${file || ''}: ${reason}`);
        audit({ finding: f.id, action: f.action && f.action.type, file, result: 'skipped', reason });
    };

    for (const f of approved) {
        const a = f.action || {};
        if (a.type === 'leave') { results.lines.push(`leave ${f.id}`); continue; }
        const file = a.type === 'merge' ? a.retire : a.file;
        const by = a.superseded_by;
        if (!file || path.basename(file) !== file || !file.endsWith('.md')) { skip(f, file, 'action names no memory file'); continue; }
        const full = path.join(memDir, file);
        if (!fs.existsSync(full)) { skip(f, file, 'file no longer exists'); continue; }
        if (fs.lstatSync(full).isSymbolicLink() || !isInside(full, memDir)) { skip(f, file, 'refused: symlink or path outside memory folder'); continue; }
        const raw = fs.readFileSync(full, 'utf8');
        const known = report.files && report.files[file];
        if (!known || known.sha256 !== sha256(raw)) { skip(f, file, 'file changed since the report'); continue; }
        if (STATED_RE.test(raw)) { skip(f, file, 'carries a [stated] tag: report only'); continue; }
        let next;
        if (a.type === 'mark-superseded' || a.type === 'merge') {
            if (!by || /[\r\n]/.test(by)) { skip(f, file, 'no superseded_by name'); continue; }
            next = addSupersededBy(raw, by);
        } else if (a.type === 'update') {
            if (typeof a.find !== 'string' || typeof a.replace !== 'string' || !a.find) { skip(f, file, 'update has no find/replace text'); continue; }
            const count = raw.split(a.find).length - 1;
            if (count !== 1) { skip(f, file, `find text occurs ${count} times, needs exactly 1`); continue; }
            next = raw.replace(a.find, () => a.replace);
            if (STATED_RE.test(next) && !STATED_RE.test(raw)) { skip(f, file, 'update would add a [stated] tag'); continue; }
        } else { skip(f, file, `unknown action ${a.type}`); continue; }

        const rollback = backup(file);
        writeAtomic(full, next);
        audit({ finding: f.id, action: a.type, file, result: 'applied', sha_before: sha256(raw), sha_after: sha256(next), rollback });
        results.applied++;
        results.lines.push(`apply ${f.id} ${a.type} ${file}`);

        if (a.type === 'mark-superseded' || a.type === 'merge') {
            for (const idx of ['MEMORY.md', ...Object.keys(report.files || {}).filter((k) => report.files[k].index && k !== 'MEMORY.md')]) {
                if (path.basename(idx) !== idx || (idx !== 'MEMORY.md' && !SUB_INDEX.test(idx))) {
                    skip(f, idx, 'refused: invalid index filename');
                    continue;
                }
                const ip = path.join(memDir, idx);
                if (!fs.existsSync(ip)) continue;
                if (fs.lstatSync(ip).isSymbolicLink() || !isInside(ip, memDir)) {
                    skip(f, idx, 'refused: index symlink or outside memory folder');
                    continue;
                }
                const iraw = fs.readFileSync(ip, 'utf8');
                const inext = removeIndexLines(iraw, file);
                if (inext === iraw) continue;
                const irb = backup(idx);
                writeAtomic(ip, inext);
                audit({ finding: f.id, action: 'index-remove', file: idx, result: 'applied', sha_before: sha256(iraw), sha_after: sha256(inext), rollback: irb, removed: file });
                results.lines.push(`apply ${f.id} index-remove ${idx} -> ${file}`);
            }
        }
    }
    results.lines.push(`${approved.length} approved of ${report.findings.length} findings: ${results.applied} applied, ${results.skipped} skipped. Audit log ${auditLog}.`);
    return { code: results.skipped ? 1 : 0, msg: results.lines.join('\n') };
}

// ---------------------------------------------------------------- main

function main(argv) {
    const o = parseArgs(argv);
    if (o.help) { process.stdout.write(USAGE + '\n'); return 0; }
    if (o.error) { process.stderr.write(`${o.error}\n${USAGE}\n`); return 2; }
    if (o.apply) {
        const r = applyReport(o);
        (r.code === 2 ? process.stderr : process.stdout).write(r.msg + '\n');
        return r.code;
    }
    const memDir = o.positional[0];
    if (!memDir) { process.stderr.write(USAGE + '\n'); return 2; }
    let prState = {};
    if (o.prState) {
        try { prState = JSON.parse(fs.readFileSync(o.prState, 'utf8')); } catch (e) { process.stderr.write(`could not read --pr-state: ${e.message}\n`); return 2; }
    }
    if (o.sessions && !fs.existsSync(o.sessions)) { process.stderr.write(`could not read --sessions ${o.sessions}: no such directory\n`); return 2; }
    let report;
    try {
        if (!fs.statSync(memDir).isDirectory()) throw new Error('not a directory');
        report = buildReport({ memDir, sessions: o.sessions, repos: o.repos, home: o.home, prState });
    } catch (e) {
        process.stderr.write(`could not read memory dir ${memDir}: ${e.message}\n`);
        return 2;
    }
    const json = JSON.stringify(report, null, 2) + '\n';
    if (o.out) { fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true }); fs.writeFileSync(o.out, json); }
    if (o.summary) { fs.mkdirSync(path.dirname(path.resolve(o.summary)), { recursive: true }); fs.writeFileSync(o.summary, renderSummary(report, o.top)); }
    const total = report.findings.length + report.hygiene.length;
    if (o.json) process.stdout.write(json);
    else {
        const p = report.population;
        process.stdout.write(`read ${p.md_files_read} md files, ${p.memories} memories, ${p.pairs_compared} pairs, ` +
            `${p.session_files_read} session files; checked ${p.paths_checked} paths, ${p.flags_checked} flags, ${p.prs_checked} PRs; ${p.unresolved} unresolved\n`);
        for (const [k, v] of Object.entries(report.counts)) process.stdout.write(`${k}: ${v}\n`);
        process.stdout.write(`hygiene: ${report.hygiene.length}\n`);
        if (!p.memories) process.stdout.write('read 0 memories, so nothing was compared\n');
        process.stdout.write(total ? 'findings reported. Nothing was changed.\n' : 'clean. Nothing was changed.\n');
    }
    return total ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
    parseArgs, parseFrontmatter, memoryDate, tokens, overlap, loadStore, buildReport, renderSummary,
    applyReport, addSupersededBy, removeIndexLines, isInside, opposition, main,
};
