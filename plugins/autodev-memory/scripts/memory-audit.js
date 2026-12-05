#!/usr/bin/env node
// memory-audit.js — inventory every project's memory store and report what needs
// maintenance. Read-only: it never edits or deletes a memory file.
//
// The mechanical half of nightly memory upkeep. It finds the things a machine
// can decide (oversized index, duplicate slugs, near-identical bodies, dead
// [[links]], memories for projects that no longer exist). Merging and rewriting
// stay with Claude, because deciding which of two overlapping memories is right
// is a judgement call and deleting the wrong one is unrecoverable.
//
// Usage: node memory-audit.js [--json] [--stale-days N] [--all]
//   --all         include projects with no recent activity
//   --stale-days  how many days of inactivity marks a project inactive (default 30)
//
// Account-agnostic: every path derives from CLAUDE_CONFIG_DIR or $HOME.

const fs = require('fs');
const path = require('path');
const { configDir } = require('./config-dir');
const { execFileSync } = require('child_process');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const includeAll = args.includes('--all');
const staleDays = Number((args.find((a) => a.startsWith('--stale-days=')) || '').split('=')[1]) || 30;

const CONFIG_DIR = configDir();
const PROJECTS = path.join(CONFIG_DIR, 'projects');

// Names in the global store (<config>/memory), so a project memory's link to a
// global memory resolves. A missing or unreadable store yields no names, which
// only means fewer links resolve: every one of them is still reported.
const GLOBAL_NAMES = (() => {
    const dir = path.join(CONFIG_DIR, 'memory');
    const out = new Set();
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return out; }
    for (const f of files) {
        out.add(f.replace(/\.md$/, ''));
        try {
            const { fm } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
            if (fm.name) out.add(fm.name);
            for (const a of aliasesOf(fm)) out.add(a);
        } catch { /* unreadable file: its basename still counts */ }
    }
    return out;
})();

// A renamed memory keeps its old names, so links written before the rename
// still resolve: `aliases: old-name, older-name` (or `[old-name]`), one line.
// From the Second Brain OS study (2026-11, F11).
function aliasesOf(fm) {
    return String(fm.aliases || '').replace(/^\[|\]$/g, '').split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}

// Rule files (<config>/rules/*.md): memories cite a rule as [[backup-protocol]].
const RULE_NAMES = (() => {
    try {
        return new Set(fs.readdirSync(path.join(CONFIG_DIR, 'rules'))
            .filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)));
    } catch { return new Set(); }
})();

// MEMORY.md is loaded into context every session. Claude Code warns past these.
const INDEX_MAX_LINES = 200;
const INDEX_MAX_BYTES = 25 * 1024;

// A second index page, linked from MEMORY.md (MEMORY-archive.md and the like).
const SUB_INDEX = /^MEMORY-[^/\\]+\.md$/;

// Markdown link targets ending in .md: `[Title](file.md)`.
function linksIn(text) {
    return [...text.matchAll(/\]\(([^)]+\.md)\)/g)].map((m) => m[1]);
}

function decodeProjectDir(slug) {
    // Claude encodes an absolute path by replacing separators with '-'. That is
    // lossy (a real '-' in a directory name is indistinguishable), so treat the
    // decoded path as a best guess and verify it exists before acting on it.
    //
    // A POSIX slug carries a leading '-' ('/home/x' -> '-home-x'); a Windows
    // one starts at the drive instead ('C:\Users\x' -> 'C--Users-x'). Put the
    // drive letter back rather than emitting a rooted path without one — on
    // Windows '/Users/x' is drive-relative and resolves against whichever drive
    // the process happens to be on, so the same slug resolves differently from
    // a D: workspace than from a C: one. Mirrors pathFromSlug in
    // autodev-core/scripts/drift-audit.js; keep the two in step.
    const drive = /^([A-Za-z])--(.*)$/.exec(slug);
    if (drive) return drive[1] + ':/' + drive[2].replace(/-/g, '/');
    return '/' + slug.replace(/^-/, '').replace(/-/g, '/');
}

// THE PROJECTS ARE UNTRUSTED. Each one is a repository the user opened, so its
// files are whatever that repository shipped. Running `git` by bare name with
// the project as the working directory lets the project choose which program
// runs: a shell looks in the current directory first on stock Windows, and a
// PATH entry can point into a project too. Every scanned project is untrusted,
// not only the one being asked about, so git is resolved once per run to an
// absolute path from PATH entries that are absolute and outside every project,
// run without a shell, from this script's own directory, and pointed at the
// project with -C. The call reads the commit time with rev-list, which never
// verifies a signature, so log.showSignature and gpg.program have nothing to
// start. core.fsmonitor is overridden, paging is off, and GIT_NO_LAZY_FETCH
// stops a partial clone fetching a missing HEAD through the repository's
// sshCommand or uploadpack. Measured against fsmonitor, pager, alias, sshCommand,
// hooksPath, diff.external, textconv, uploadpack, credential helper, include and
// includeIf, showSignature with gpg.program, and a promisor lazy fetch.
const IS_WIN = process.platform === 'win32';
// Only real executables: a .cmd or .bat needs a shell to run, which is the
// thing being avoided.
const EXE_SUFFIXES = IS_WIN ? ['.exe', '.com'] : [''];

function isUnder(dir, root) {
    const rel = path.relative(root, dir);
    return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function resolveGit(untrustedDirs) {
    const realOf = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
    const untrusted = untrustedDirs.map((d) => realOf(d) || path.resolve(d));
    const pathVar = process.env[Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH'] || '';
    for (const raw of pathVar.split(path.delimiter)) {
        const entry = raw.replace(/^"|"$/g, '');
        if (!entry || !path.isAbsolute(entry)) continue;
        const dir = realOf(entry);
        if (!dir || untrusted.some((u) => isUnder(dir, u))) continue;
        for (const suffix of EXE_SUFFIXES) {
            const candidate = path.join(dir, 'git' + suffix);
            try {
                const st = fs.statSync(candidate);
                if (st.isFile() && (IS_WIN || (st.mode & 0o111))) return candidate;
            } catch { /* not here */ }
        }
    }
    return null;
}

// Seconds since the epoch of the project's last commit, or null when there is
// no repository, no trusted git, or git fails.
function lastCommitSeconds(projectPath, git) {
    if (!git) return null;
    try {
        const out = execFileSync(git, [
            '-C', projectPath, '--no-pager',
            '-c', 'core.fsmonitor=false',
            'rev-list', '-1', '--timestamp', 'HEAD',
        ], {
            cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
            shell: false, windowsHide: true, timeout: 15000,
            env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
        }).trim();
        const n = Number(out.split(' ')[0]);
        return Number.isFinite(n) && n > 0 ? n : null;
    } catch { return null; /* not a git repo */ }
}

function daysSince(ms) {
    return Math.floor((Date.now() - ms) / 86400000);
}

function newestMtime(dir) {
    let newest = 0;
    const walk = (d) => {
        let entries;
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const p = path.join(d, e.name);
            try {
                const st = fs.statSync(p);
                if (e.isDirectory()) walk(p);
                else if (st.mtimeMs > newest) newest = st.mtimeMs;
            } catch { /* unreadable */ }
        }
    };
    walk(dir);
    return newest;
}

function parseFrontmatter(text) {
    const m = text.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---\n?/);
    if (!m) return { fm: {}, body: text };
    const fm = {};
    for (const line of m[1].split('\n')) {
        const kv = line.match(/^([a-zA-Z][\w-]*):\s*(.*)$/);
        if (kv) fm[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
    return { fm, body: text.slice(m[0].length) };
}

// Cheap similarity: shared word ratio over the smaller body. Good enough to
// surface "these two say the same thing" without pulling in a dependency.
function similarity(a, b) {
    const wa = new Set(a.toLowerCase().match(/[a-z0-9]{4,}/g) || []);
    const wb = new Set(b.toLowerCase().match(/[a-z0-9]{4,}/g) || []);
    if (!wa.size || !wb.size) return 0;
    let shared = 0;
    for (const w of wa) if (wb.has(w)) shared++;
    return shared / Math.min(wa.size, wb.size);
}

// Audit one memory directory: index health, frontmatter, duplicates, index
// drift and wiki links. Shared by the project stores and the global store.
function auditStore(memDir) {
    const files = fs.readdirSync(memDir).filter((f) => f.endsWith('.md'));
    const findings = [];

    // --- index health
    const indexPath = path.join(memDir, 'MEMORY.md');
    let indexLinks = [];
    const indexSource = new Map(); // link -> sub-index it came from, when not MEMORY.md
    if (fs.existsSync(indexPath)) {
        const raw = fs.readFileSync(indexPath, 'utf8');
        const lines = raw.split('\n').length;
        const bytes = Buffer.byteLength(raw);
        if (lines > INDEX_MAX_LINES) findings.push({ kind: 'index-too-long', detail: `${lines} lines (max ${INDEX_MAX_LINES})` });
        if (bytes > INDEX_MAX_BYTES) findings.push({ kind: 'index-too-large', detail: `${(bytes / 1024).toFixed(1)}KB (max 25KB)` });
        indexLinks = linksIn(raw);
    } else if (files.length > 1) {
        findings.push({ kind: 'index-missing', detail: `${files.length} memories with no MEMORY.md index` });
    }

    // --- sub-indexes: a MEMORY-*.md that MEMORY.md links to is part of the index.
    // Stores outgrow the 200-line budget and move old pointers into a second
    // page (MEMORY-archive.md). Those memories are indexed, one hop down, so
    // reading MEMORY.md alone reported every archived memory as unindexed.
    // One hop only: an unlinked MEMORY-*.md is an ordinary memory.
    const subIndexes = new Set();
    for (const link of indexLinks) {
        const base = path.basename(link);
        if (SUB_INDEX.test(base) && files.includes(base)) subIndexes.add(base);
    }
    for (const sub of subIndexes) {
        for (const link of linksIn(fs.readFileSync(path.join(memDir, sub), 'utf8'))) {
            indexLinks.push(link);
            indexSource.set(link, sub);
        }
    }

    // --- per-file parse + duplicate detection
    const memories = [];
    for (const f of files) {
        if (f === 'MEMORY.md' || subIndexes.has(f)) continue;
        const raw = fs.readFileSync(path.join(memDir, f), 'utf8');
        const { fm, body } = parseFrontmatter(raw);
        memories.push({ file: f, name: fm.name || f.replace(/\.md$/, ''), aliases: aliasesOf(fm), type: fm.type || '(none)', body: body.trim() });
        if (!fm.name) findings.push({ kind: 'missing-frontmatter', detail: `${f} has no name:` });
        if (!fm.description) findings.push({ kind: 'missing-frontmatter', detail: `${f} has no description:` });
    }

    const byName = {};
    for (const m of memories) (byName[m.name] = byName[m.name] || []).push(m.file);
    for (const [name, fs_] of Object.entries(byName)) {
        if (fs_.length > 1) findings.push({ kind: 'duplicate-name', detail: `"${name}" in ${fs_.join(', ')}` });
    }

    for (let i = 0; i < memories.length; i++) {
        for (let j = i + 1; j < memories.length; j++) {
            const sim = similarity(memories[i].body, memories[j].body);
            if (sim >= 0.7) {
                findings.push({
                    kind: 'near-duplicate',
                    detail: `${memories[i].file} ~ ${memories[j].file} (${Math.round(sim * 100)}% shared vocabulary)`,
                });
            }
        }
    }

    // --- index/file drift
    const fileSet = new Set(files);
    for (const link of indexLinks) {
        // A link that leaves the store (../rules/x.md) is live if its file exists.
        if (!fileSet.has(path.basename(link)) && !fs.existsSync(path.resolve(memDir, link))) {
            const from = indexSource.get(link);
            findings.push({ kind: 'dead-index-link', detail: from ? `${link} (in ${from})` : link });
        }
    }
    const linked = new Set(indexLinks.map((l) => path.basename(l)));
    for (const m of memories) {
        if (!linked.has(m.file)) {
            const where = subIndexes.size ? `MEMORY.md or ${[...subIndexes].join(', ')}` : 'MEMORY.md';
            findings.push({ kind: 'unindexed', detail: `${m.file} is not listed in ${where}` });
        }
    }

    // --- wiki links pointing at nothing
    // A project memory may link a global one (~/.claude/memory), so a name
    // found there resolves. What is left is a gap: a memory the store keeps
    // referring to and nobody has written. Ranked by how many memories cite it,
    // the gap list is the plan for what to write next, not a list to delete.
    const names = new Set(memories.map((m) => m.name));
    for (const m of memories) {
        for (const a of m.aliases) {
            const owner = memories.find((o) => o !== m && o.name === a);
            if (owner) findings.push({ kind: 'alias-collision', detail: `${m.file} aliases "${a}", the name of ${owner.file}` });
        }
    }
    for (const m of memories) for (const a of m.aliases) names.add(a);
    const gapRefs = new Map();
    for (const m of memories) {
        for (const l of [...m.body.matchAll(/\[\[([^\]]+)\]\]/g)].map((x) => x[1])) {
            if (names.has(l) || GLOBAL_NAMES.has(l) || RULE_NAMES.has(l)) continue;
            findings.push({ kind: 'dangling-link', detail: `${m.file} → [[${l}]]` });
            if (!gapRefs.has(l)) gapRefs.set(l, new Set());
            gapRefs.get(l).add(m.file);
        }
    }
    const gaps = [...gapRefs]
        .map(([name, from]) => ({ name, refs: from.size, from: [...from].sort() }))
        .sort((a, b) => b.refs - a.refs || a.name.localeCompare(b.name));
    return { findings, memoryCount: memories.length, subIndexes: [...subIndexes], gaps };
}

const report = [];
const SLUGS = (fs.existsSync(PROJECTS) ? fs.readdirSync(PROJECTS) : [])
    .filter((slug) => fs.existsSync(path.join(PROJECTS, slug, 'memory')));
const GIT = resolveGit(SLUGS.map(decodeProjectDir));

for (const slug of SLUGS) {
    const memDir = path.join(PROJECTS, slug, 'memory');
    if (!fs.existsSync(memDir)) continue;

    const projectPath = decodeProjectDir(slug);
    const projectExists = fs.existsSync(projectPath);

    const lastTouched = newestMtime(memDir);
    const idleDays = lastTouched ? daysSince(lastTouched) : null;

    // "Active" = memory touched recently, or the repo itself has recent commits.
    let repoIdleDays = null;
    if (projectExists) {
        const ts = lastCommitSeconds(projectPath, GIT);
        if (ts) repoIdleDays = daysSince(ts * 1000);
    }
    const active = (idleDays !== null && idleDays <= staleDays) ||
                   (repoIdleDays !== null && repoIdleDays <= staleDays);

    if (!active && !includeAll) continue;

    const { findings, memoryCount, subIndexes, gaps } = auditStore(memDir);

    if (!projectExists) findings.push({ kind: 'project-gone', detail: `${projectPath} no longer exists on disk` });

    report.push({
        slug, projectPath, projectExists, active,
        memoryCount, subIndexes,
        idleDays, repoIdleDays,
        findings,
        gaps,
    });
}

// The global store (<config>/memory) is loaded in every session, so it gets the
// same audit as a project store. It has no project path and is always active.
const GLOBAL_DIR = path.join(CONFIG_DIR, 'memory');
const globalStore = fs.existsSync(GLOBAL_DIR) ? { path: GLOBAL_DIR, ...auditStore(GLOBAL_DIR) } : null;

if (asJson) {
    console.log(JSON.stringify({ configDir: CONFIG_DIR, staleDays, global: globalStore, projects: report }, null, 2));
    process.exit(0);
}

const needsWork = [...(globalStore ? [globalStore] : []), ...report].filter((r) => r.findings.length);
console.log(`\nMemory audit — ${report.length} ${includeAll ? '' : 'active '}project(s) under ${CONFIG_DIR}\n`);

if (!report.length && !globalStore) {
    // "None found" and "could not look" print identically unless the config
    // directory is checked first. Only the second is a probe failure, and it
    // is the one that must not exit 0 and read as an all-clear.
    if (!fs.existsSync(CONFIG_DIR)) {
        console.log(`  COULD NOT AUDIT: ${CONFIG_DIR} does not exist.`);
        console.log('  The probe is blind, not the tree clean.\n');
        process.exit(1);
    }
    console.log(`  No project memory stores found. ${CONFIG_DIR} was read and holds none.\n`);
    process.exit(0);
}

function printFindings(r) {
    if (!r.findings.length) { console.log('    ✓ clean\n'); return; }
    const grouped = {};
    for (const f of r.findings) (grouped[f.kind] = grouped[f.kind] || []).push(f.detail);
    for (const [kind, details] of Object.entries(grouped)) {
        console.log(`    ${kind} (${details.length})`);
        details.slice(0, 4).forEach((d) => console.log(`      · ${d}`));
        if (details.length > 4) console.log(`      · …and ${details.length - 4} more`);
    }
    if (r.gaps.length) {
        const top = r.gaps.slice(0, 5).map((g) => `[[${g.name}]] ×${g.refs}`).join(', ');
        console.log(`    gaps to write, most cited first: ${top}${r.gaps.length > 5 ? `, …${r.gaps.length - 5} more` : ''}`);
    }
    console.log('');
}

if (globalStore) {
    console.log(`  global (${globalStore.path})`);
    console.log(`    ${globalStore.memoryCount} memories`);
    printFindings(globalStore);
}

for (const r of report) {
    const idle = r.idleDays === null ? 'never written' : `${r.idleDays}d since last write`;
    console.log(`  ${r.slug}`);
    console.log(`    ${r.memoryCount} memories · ${idle}${r.repoIdleDays !== null ? ` · repo ${r.repoIdleDays}d idle` : ''}`);
    printFindings(r);
}

console.log(needsWork.length
    ? `${needsWork.length} store(s) need attention. Nothing was modified — this tool only reports.\n`
    : 'All memory stores are clean.\n');
