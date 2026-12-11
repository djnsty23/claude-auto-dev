#!/usr/bin/env node
/**
 * agy-sync.js - push the fleet's condensed rules and model-neutral skills into
 * Antigravity (agy), and tell when the copy has drifted from its source.
 *
 * WHY. agy reads none of Claude Code's files: not CLAUDE.md, not rules/, not
 * plugin skills. Its global rules live at <gemini>/GEMINI.md and its global
 * skills at <gemini>/config/skills/<name>/SKILL.md. A hand copy goes stale the
 * first time a rule changes, so the copy is generated and checked instead.
 *
 * SOURCES.
 *   <source>/GEMINI.md     the condensed rules, written by a person, at most
 *                          8,192 bytes. Pushed verbatim.
 *   <source>/sources.json  optional. { "files": [paths or dir/*.md], "sha256" }
 *                          lists the rule files GEMINI.md was condensed from.
 *                          When their digest moves, `check` reports STALE: the
 *                          condensed text needs a person, not a copy.
 *   <plugin-root>/skills/<name>/  each skill named by --skills. Ported with
 *                          frontmatter cut to name + description, every
 *                          ${CLAUDE_PLUGIN_ROOT} replaced by the plugin root,
 *                          and a note on Claude-only tools. A skill whose body
 *                          needs a hard Claude-only tool is refused.
 *
 * SAFETY. A target this script did not write is never overwritten: GEMINI.md
 * must start with the managed heading line, a skill directory must hold the
 * .autodev-managed marker. Otherwise push refuses that target and exits 1.
 *
 * USAGE
 *   node agy-sync.js check [options]   exit 0 in sync, 1 drift/stale/refused, 2 indeterminate
 *   node agy-sync.js push  [options]   write what differs, then re-check
 *   node agy-sync.js --help
 * OPTIONS
 *   --source <dir>        default ~/.claude/autodev/agy (env AGY_SYNC_SOURCE)
 *   --gemini-home <dir>   default ~/.gemini (env AGY_GEMINI_HOME)
 *   --plugin-root <dir>   default: the installed autodev-core, else this script's plugin
 *   --skills a,b,c        default prove,unslop,design-review,review,thrift
 *   --ack-sources         push only: record the current digest of sources.json files
 *   --json                print the report as JSON
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_RULES_BYTES = 8192;
const MARKER = '.autodev-managed';
const MANAGED_HEAD = '# Fleet rules for agy (Antigravity)';
// The curated agy set: what the fleet's Brain and its helpers need, nothing else.
const DEFAULT_SKILLS = ['brain', 'auto', 'prove', 'review', 'autoreview', 'isolate', 'commit', 'rule-diagnosis',
    'rule-gate-integrity', 'rule-verification', 'unslop', 'design-review', 'thrift', 'writing-for-agents'];
// Global skills agy keeps loading from their own folder although this script does not ship them.
const DEFAULT_KEEP = ['motion-design'];
// A body that needs one of these cannot run in agy: refuse the skill, unless TOOL_MAP opts it in.
const HARD_CLAUDE_ONLY = [/\bmcp__[A-Za-z]/, /\bSendMessage\b/, /\bAskUserQuestion\b/, /\bupdate_plan\b/, /\bwrap_up\b/];
// Skills opted in despite Claude-only tools. Each gets TOOL_MAP_TEXT appended, plus its own note.
const TOOL_MAP = {
    brain: 'In agy this skill runs READ-ONLY: read fleet state (git, gh, prd.json, fleet-overlap.js) and report. Start, merge, deploy and message nothing.',
    auto: 'In agy, work one story at a time in the current worktree. Land nothing: merging is merge-lock.js, run by the fleet.',
    prove: '',
    commit: 'In agy, commit only. Pushing and pull requests are done by the fleet, never by agy.',
};
const TOOL_MAP_TEXT = '## Tool map for agy\n\nThis skill was written for Claude Code. In agy:\n\n'
    + '- SendMessage, AskUserQuestion: not available. Write the message or question into your result and stop there.\n'
    + '- mcp__ccd_pr__* (PR status): run `gh pr view <n> --json state,mergeable,headRefOid` and `gh pr checks <n>`.\n'
    + '- mcp__ccd_session*, mcp__scheduled*: not available. agy cannot start, message or schedule sessions: list that work in your result.\n'
    + '- mcp__Claude_Browser__* and other mcp__ tools: use your own browser or MCP tool if you have one, else skip the step and say so.\n'
    + '- update_plan, wrap_up: not available. Keep the plan and the recap in your result.\n';
// Where ported skills point for scripts: a directory link this script owns, repointed on every push.
const LINK_NAME = 'autodev-core';
const ROLLBACK_DIR = 'autodev-rollback';
const ROLLBACK_FILES = ['GEMINI.md', 'config/skills.json', 'config/config.json', 'antigravity-cli/settings.json'];
const AGY_NOTE = '> Ported for agy by autodev agy-sync.js. Where this skill names Claude Code tools (Agent, Task, subagents, '
    + 'Claude browser tools, WebFetch, WebSearch), use your own equivalent tool, or skip that step and say so in your result.';

const USAGE = 'usage: node agy-sync.js check|push|verify|install|uninstall [--source <dir>] [--gemini-home <dir>] [--plugin-root <dir>]\n'
    + '       [--skills a,b] [--keep a,b] [--skill-dirs d1,d2] [--ack-sources] [--json]';

function home(env) { return env.USERPROFILE || env.HOME || os.homedir(); }
function sha(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function fwd(p) { return p.replace(/\\/g, '/'); }

function parseArgs(argv, env = process.env) {
    const o = { cmd: null, source: env.AGY_SYNC_SOURCE || null, gemini: env.AGY_GEMINI_HOME || null, pluginRoot: null, skills: DEFAULT_SKILLS.slice(), keep: DEFAULT_KEEP.slice(), skillDirs: null, ackSources: false, json: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const next = () => { const v = argv[++i]; if (v == null) throw new Error(`${a} needs a value`); return v; };
        if (a === '--help' || a === '-h') o.help = true;
        else if (['check', 'push', 'verify', 'install', 'uninstall'].includes(a)) o.cmd = a;
        else if (a === '--keep') o.keep = next().split(',').map((x) => x.trim()).filter(Boolean);
        else if (a === '--skill-dirs') o.skillDirs = next().split(',').map((x) => x.trim()).filter(Boolean);
        else if (a === '--source') o.source = next();
        else if (a === '--gemini-home') o.gemini = next();
        else if (a === '--plugin-root') o.pluginRoot = next();
        else if (a === '--skills') o.skills = next().split(',').map((s) => s.trim()).filter(Boolean);
        else if (a === '--ack-sources') o.ackSources = true;
        else if (a === '--json') o.json = true;
        else throw new Error(`unknown argument: ${a}`);
    }
    const h = home(env);
    o.source = path.resolve(o.source || path.join(h, '.claude', 'autodev', 'agy'));
    o.gemini = path.resolve(o.gemini || path.join(h, '.gemini'));
    o.pluginRoot = path.resolve(o.pluginRoot || installedPluginRoot(h) || path.join(__dirname, '..'));
    o.link = path.join(o.gemini, LINK_NAME);
    // Every folder agy merges global skills from, by name.
    o.skillDirs = (o.skillDirs || [path.join(h, '.agents', 'skills'), path.join(h, '.claude', 'skills'), path.join(h, '.codex', 'skills'),
        path.join(o.gemini, 'config', 'skills')]).map((d) => path.resolve(d));
    return o;
}

/** The installPath of the user-scope autodev-core install, or null. */
function installedPluginRoot(h) {
    try {
        const j = JSON.parse(fs.readFileSync(path.join(h, '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
        const list = (j.plugins || j)['autodev-core@autodev'];
        const p = Array.isArray(list) && list[0] && list[0].installPath;
        return p && fs.existsSync(path.join(p, 'skills')) ? p : null;
    } catch { return null; }
}

/** Expands the sources.json file list: a plain path, or dir/*.md. Sorted, deduplicated. */
function expandSources(list, h) {
    const out = new Set();
    for (const raw of list || []) {
        const p = path.resolve(String(raw).replace(/^~(?=[\\/])/, h));
        const m = /^(.*)[\\/]\*(\.[A-Za-z0-9]+)$/.exec(p);
        if (m) {
            let names = [];
            try { names = fs.readdirSync(m[1]); } catch { /* a missing dir digests as empty */ }
            for (const n of names) if (n.endsWith(m[2])) out.add(path.join(m[1], n));
        } else out.add(p);
    }
    return [...out].sort();
}

function digestSources(files) {
    const h = crypto.createHash('sha256');
    for (const f of files) {
        h.update(fwd(f).toLowerCase() + '\0');
        try { h.update(fs.readFileSync(f)); } catch { h.update('<missing>'); }
        h.update('\0');
    }
    return h.digest('hex');
}

/** Splits a SKILL.md into { fields, body }. Top-level `key: value` lines only. */
function splitFrontmatter(text) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
    if (!m) return null;
    const fields = {};
    for (const line of m[1].split(/\r?\n/)) {
        const kv = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
        if (!kv) continue;
        let v = kv[2].trim();
        if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
        else if (v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/''/g, "'");
        fields[kv[1]] = v;
    }
    return { fields, body: text.slice(m[0].length) };
}

/** The agy form of one SKILL.md: { ok, text } or { ok: false, reason }. */
function portSkill(text, pluginRoot) {
    const fm = splitFrontmatter(text);
    if (!fm || !fm.fields.name || !fm.fields.description) return { ok: false, reason: 'no frontmatter with name and description' };
    const hard = HARD_CLAUDE_ONLY.find((re) => re.test(fm.body));
    const mapped = Object.prototype.hasOwnProperty.call(TOOL_MAP, fm.fields.name);
    if (hard && !mapped) return { ok: false, reason: `body needs a Claude-only tool (${hard.source})` };
    const tail = mapped ? `\n\n${TOOL_MAP_TEXT}${TOOL_MAP[fm.fields.name] ? '\n' + TOOL_MAP[fm.fields.name] + '\n' : ''}` : '\n';
    const desc = fm.fields.when_to_use ? `${fm.fields.description} ${fm.fields.when_to_use}` : fm.fields.description;
    const root = fwd(pluginRoot);
    const body = fm.body.split('${CLAUDE_PLUGIN_ROOT}').join(root);
    return { ok: true, text: `---\nname: ${fm.fields.name}\ndescription: ${JSON.stringify(desc)}\n---\n\n${AGY_NOTE}\n\n${body.replace(/^\n+/, '').replace(/\n+$/, '')}${tail}` };
}

function listFiles(dir, rel = '') {
    const out = [];
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        const r = rel ? path.join(rel, e.name) : e.name;
        if (e.isDirectory()) out.push(...listFiles(dir, r));
        else if (e.isFile()) out.push(r);
    }
    return out.sort();
}

/** What each skill target should hold: Map<relative path, text or Buffer>. */
/** Reads from pluginRoot; ${CLAUDE_PLUGIN_ROOT} becomes refRoot (the link), so a plugin upgrade never stales the text. */
function wantSkill(name, pluginRoot, refRoot = pluginRoot) {
    const dir = path.join(pluginRoot, 'skills', name);
    if (!fs.existsSync(path.join(dir, 'SKILL.md'))) return { ok: false, reason: `no skills/${name}/SKILL.md under the plugin root` };
    const files = new Map();
    for (const rel of listFiles(dir)) {
        const buf = fs.readFileSync(path.join(dir, rel));
        if (rel === 'SKILL.md') {
            const p = portSkill(buf.toString('utf8'), refRoot);
            if (!p.ok) return p;
            files.set(rel, Buffer.from(p.text, 'utf8'));
        } else if (/\.(md|txt|json|js|mjs|cjs|ya?ml)$/i.test(rel)) {
            files.set(rel, Buffer.from(buf.toString('utf8').split('${CLAUDE_PLUGIN_ROOT}').join(fwd(refRoot)), 'utf8'));
        } else files.set(rel, buf);
    }
    files.set(MARKER, Buffer.from(`managed by autodev agy-sync.js; scripts resolve through ${fwd(refRoot)}\n`, 'utf8'));
    return { ok: true, files };
}

/** The real directory a link (junction or symlink) points to, or null. */
function linkTarget(p) {
    try { return fs.lstatSync(p).isSymbolicLink() ? fs.realpathSync(p) : null; } catch { return null; }
}
function samePath(a, b) {
    const n = (x) => { try { return fwd(fs.realpathSync(x)); } catch { return fwd(path.resolve(x)); } };
    return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
}

/** Skill names on disk across agy's global skill folders. */
function skillsOnDisk(dirs) {
    const names = new Set();
    for (const d of dirs) {
        let ents = [];
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
        for (const e of ents) if ((e.isDirectory() || e.isSymbolicLink()) && fs.existsSync(path.join(d, e.name, 'SKILL.md'))) names.add(e.name);
    }
    return names;
}

/** Every path under the link root that the ported skills name, with whether it exists. */
function linkRefs(o) {
    const root = fwd(o.link);
    const re = new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[A-Za-z0-9_./-]+', 'gi');
    const refs = new Map();
    for (const name of o.skills) {
        const dir = path.join(o.gemini, 'config', 'skills', name);
        let files = [];
        try { files = listFiles(dir).filter((r) => /\.(md|txt|json|js|mjs|cjs|ya?ml)$/i.test(r)); } catch { continue; }
        for (const rel of files) {
            const text = fs.readFileSync(path.join(dir, rel), 'utf8');
            for (const m of text.match(re) || []) {
                const ref = m.replace(/[.,]+$/, '');
                if (!refs.has(ref)) refs.set(ref, { ref, from: `${name}/${fwd(rel)}`, exists: fs.existsSync(ref) });
            }
        }
    }
    return [...refs.values()];
}

/** Compares what is on disk with what is wanted. Returns the report rows. */
function plan(o) {
    const rows = [];
    const rulesSrc = path.join(o.source, 'GEMINI.md');
    const rulesDst = path.join(o.gemini, 'GEMINI.md');
    let rulesText = null;
    try { rulesText = fs.readFileSync(rulesSrc, 'utf8'); } catch { rows.push({ target: 'GEMINI.md', state: 'indeterminate', why: `source missing: ${rulesSrc}` }); }
    if (rulesText != null) {
        const bytes = Buffer.byteLength(rulesText);
        let cur = null;
        try { cur = fs.readFileSync(rulesDst, 'utf8'); } catch { /* absent */ }
        if (bytes > MAX_RULES_BYTES) rows.push({ target: 'GEMINI.md', state: 'refused', why: `source is ${bytes} bytes, over ${MAX_RULES_BYTES}` });
        else if (!rulesText.startsWith(MANAGED_HEAD)) rows.push({ target: 'GEMINI.md', state: 'refused', why: `source must start with "${MANAGED_HEAD}"` });
        else if (cur == null) rows.push({ target: 'GEMINI.md', state: 'missing', write: [[rulesDst, Buffer.from(rulesText, 'utf8')]], bytes });
        else if (cur === rulesText) rows.push({ target: 'GEMINI.md', state: 'in-sync', bytes });
        else if (!cur.startsWith(MANAGED_HEAD)) rows.push({ target: 'GEMINI.md', state: 'refused', why: 'the existing GEMINI.md was not written by this script' });
        else rows.push({ target: 'GEMINI.md', state: 'drift', write: [[rulesDst, Buffer.from(rulesText, 'utf8')]], bytes });
    }
    const srcList = path.join(o.source, 'sources.json');
    if (fs.existsSync(srcList)) {
        let j = null;
        try { j = JSON.parse(fs.readFileSync(srcList, 'utf8')); } catch { rows.push({ target: 'sources.json', state: 'indeterminate', why: 'sources.json does not parse' }); }
        if (j) {
            const files = expandSources(j.files, home(process.env));
            const now = digestSources(files);
            rows.push({ target: 'sources.json', state: j.sha256 === now ? 'in-sync' : 'stale', why: j.sha256 === now ? `${files.length} source files unchanged` : `${files.length} source files changed since GEMINI.md was condensed: re-condense, then push --ack-sources`, ack: { file: srcList, json: { ...j, sha256: now } } });
        }
    }
    // The link ported skills resolve scripts through.
    if (!fs.existsSync(path.join(o.pluginRoot, 'scripts'))) rows.push({ target: LINK_NAME, state: 'indeterminate', why: `no scripts/ under the plugin root ${fwd(o.pluginRoot)}` });
    else {
        const tgt = linkTarget(o.link);
        let present = false;
        try { fs.lstatSync(o.link); present = true; } catch { /* absent */ }
        if (!present) rows.push({ target: LINK_NAME, state: 'missing', link: true, why: `-> ${fwd(o.pluginRoot)}` });
        else if (!tgt) rows.push({ target: LINK_NAME, state: 'refused', why: `${fwd(o.link)} is a real directory or file, not a link this script made` });
        else if (samePath(tgt, o.pluginRoot)) rows.push({ target: LINK_NAME, state: 'in-sync', why: `-> ${fwd(tgt)}` });
        else rows.push({ target: LINK_NAME, state: 'drift', link: true, why: `points at ${fwd(tgt)}, want ${fwd(o.pluginRoot)}` });
    }
    // The exclude list: every global skill on disk that is neither shipped here nor kept.
    {
        const file = path.join(o.gemini, 'config', 'skills.json');
        const shipped = new Set([...o.skills, ...o.keep]);
        const want = [...skillsOnDisk(o.skillDirs)].filter((n) => !shipped.has(n)).sort();
        let cur = null;
        let bad = false;
        try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { bad = e.code !== 'ENOENT'; }
        if (bad || (cur && (typeof cur !== 'object' || Array.isArray(cur)))) rows.push({ target: 'skills.json', state: 'refused', why: 'the existing skills.json does not parse as an object' });
        else {
            const have = cur && Array.isArray(cur.exclude) ? cur.exclude.slice().sort() : null;
            const next = Object.assign({}, cur || {}, { entries: (cur && cur.entries) || [], exclude: want });
            const same = have && have.length === want.length && have.every((n, i) => n === want[i]);
            rows.push({ target: 'skills.json', state: !cur ? 'missing' : same ? 'in-sync' : 'drift', why: `${want.length} global skills excluded, ${o.skills.length} shipped, ${o.keep.length} kept`,
                write: [[file, Buffer.from(JSON.stringify(next, null, 2) + '\n', 'utf8')]], excluded: want.length });
        }
    }
    for (const name of o.skills) {
        const target = `skills/${name}`;
        const dst = path.join(o.gemini, 'config', 'skills', name);
        const want = wantSkill(name, o.pluginRoot, o.link);
        if (!want.ok) { rows.push({ target, state: 'refused', why: want.reason }); continue; }
        if (fs.existsSync(dst) && !fs.existsSync(path.join(dst, MARKER))) { rows.push({ target, state: 'refused', why: 'the existing directory was not written by this script' }); continue; }
        const write = [];
        for (const [rel, buf] of want.files) {
            let cur = null;
            try { cur = fs.readFileSync(path.join(dst, rel)); } catch { /* absent */ }
            if (!cur || !cur.equals(buf)) write.push([path.join(dst, rel), buf]);
        }
        const extra = fs.existsSync(dst) ? listFiles(dst).filter((r) => !want.files.has(r)) : [];
        const state = !fs.existsSync(dst) ? 'missing' : write.length || extra.length ? 'drift' : 'in-sync';
        rows.push({ target, state, write, remove: extra.map((r) => path.join(dst, r)), files: want.files.size });
    }
    return rows;
}

function atomicWrite(file, buf) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
}

function removeLink(p) {
    try { fs.unlinkSync(p); } catch { fs.rmdirSync(p); }
}

function apply(rows, o) {
    for (const r of rows) {
        if (r.link && (r.state === 'missing' || r.state === 'drift')) {
            if (r.state === 'drift') removeLink(o.link);
            fs.mkdirSync(path.dirname(o.link), { recursive: true });
            fs.symlinkSync(o.pluginRoot, o.link, 'junction');
            continue;
        }
        if (r.state === 'missing' || r.state === 'drift') {
            for (const [f, buf] of r.write || []) atomicWrite(f, buf);
            for (const f of r.remove || []) fs.rmSync(f, { force: true });
        }
        if (r.state === 'stale' && o.ackSources) atomicWrite(r.ack.file, Buffer.from(JSON.stringify(r.ack.json, null, 2) + '\n', 'utf8'));
    }
}

function verdict(rows) {
    if (rows.some((r) => r.state === 'indeterminate')) return 2;
    return rows.every((r) => r.state === 'in-sync' || r.state === 'note') ? 0 : 1;
}

function report(rows, o) {
    if (o.json) return JSON.stringify({ rows: rows.map(({ write, remove, ack, ...r }) => r), exit: verdict(rows) }, null, 2) + '\n';
    const lines = rows.map((r) => `${r.state.padEnd(13)} ${r.target}${r.why ? '  ' + r.why : ''}`);
    const bad = rows.filter((r) => r.state !== 'in-sync' && r.state !== 'note').length;
    lines.push(`checked ${rows.length} targets (rules, sources, link, exclude, ${o.skills.length} skills) under ${fwd(o.gemini)}: ${bad} not in sync`);
    return lines.join('\n') + '\n';
}

/** verify: plan rows plus what only an installed copy can show. */
function verifyRows(o) {
    const rows = plan(o);
    const refs = linkRefs(o);
    const broken = refs.filter((r) => !r.exists);
    rows.push({ target: 'script refs', state: refs.length === 0 ? 'indeterminate' : broken.length ? 'broken' : 'in-sync',
        why: refs.length === 0 ? 'the ported skills name no path under the link: nothing was checked'
            : `${refs.length - broken.length}/${refs.length} paths under ${LINK_NAME} resolve${broken.length ? '; missing: ' + broken.slice(0, 5).map((b) => `${b.ref.slice(fwd(o.link).length + 1)} (${b.from})`).join(', ') : ''}` });
    // A shipped name also present in another skill folder: agy merges by name, so which copy loads is unknown.
    const own = path.resolve(path.join(o.gemini, 'config', 'skills'));
    const others = skillsOnDisk(o.skillDirs.filter((d) => !samePath(d, own)));
    const shadowed = o.skills.filter((n) => others.has(n));
    rows.push({ target: 'shadowing', state: shadowed.length ? 'note' : 'in-sync', why: shadowed.length ? `also in another skill folder, agy's own folder wins [measured 2026-12-12]: ${shadowed.join(', ')}` : `no shipped name found in ${o.skillDirs.length - 1} other folders` });
    return rows;
}

/** The first install's copy of each config file agy-sync may touch; later installs keep it. */
function snapshot(o) {
    const base = path.join(o.gemini, ROLLBACK_DIR);
    const existing = fs.existsSync(base) ? fs.readdirSync(base).filter((n) => fs.existsSync(path.join(base, n, 'manifest.json'))).sort() : [];
    if (existing.length) return { dir: path.join(base, existing[0]), created: false };
    const dir = path.join(base, new Date().toISOString().replace(/[:.]/g, '-'));
    const manifest = { at: new Date().toISOString(), files: {} };
    for (const rel of ROLLBACK_FILES) {
        const src = path.join(o.gemini, rel);
        const ok = fs.existsSync(src);
        manifest.files[rel] = ok;
        if (ok) atomicWrite(path.join(dir, rel), fs.readFileSync(src));
    }
    atomicWrite(path.join(dir, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'));
    return { dir, created: true };
}

/** Removes what this script installed and restores GEMINI.md and skills.json from the first snapshot. */
function uninstall(o) {
    const lines = [];
    for (const name of o.skills) {
        const dir = path.join(o.gemini, 'config', 'skills', name);
        if (fs.existsSync(path.join(dir, MARKER))) { fs.rmSync(dir, { recursive: true, force: true }); lines.push(`removed skills/${name}`); }
        else if (fs.existsSync(dir)) lines.push(`kept skills/${name}: not written by this script`);
    }
    if (linkTarget(o.link)) { removeLink(o.link); lines.push(`removed link ${LINK_NAME}`); }
    const base = path.join(o.gemini, ROLLBACK_DIR);
    const snaps = fs.existsSync(base) ? fs.readdirSync(base).filter((n) => fs.existsSync(path.join(base, n, 'manifest.json'))).sort() : [];
    if (!snaps.length) { lines.push('no snapshot: GEMINI.md and skills.json left as they are'); return { code: 1, lines }; }
    const snap = path.join(base, snaps[0]);
    const manifest = JSON.parse(fs.readFileSync(path.join(snap, 'manifest.json'), 'utf8'));
    for (const rel of ['GEMINI.md', 'config/skills.json']) {
        const dst = path.join(o.gemini, rel);
        if (manifest.files[rel]) { atomicWrite(dst, fs.readFileSync(path.join(snap, rel))); lines.push(`restored ${rel} from ${snaps[0]}`); }
        else if (fs.existsSync(dst)) { fs.rmSync(dst, { force: true }); lines.push(`removed ${rel}: absent before the first install`); }
    }
    return { code: 0, lines };
}

function main(argv = process.argv.slice(2)) {
    let o;
    try { o = parseArgs(argv); } catch (e) { process.stderr.write(`agy-sync: ${e.message}\n${USAGE}\n`); return 2; }
    if (o.help || !o.cmd) { process.stdout.write(USAGE + '\n'); return o.help ? 0 : 2; }
    if (o.cmd === 'uninstall') {
        const u = uninstall(o);
        process.stdout.write(u.lines.join('\n') + '\n');
        return u.code;
    }
    let rows = plan(o);
    if (o.cmd === 'install') {
        const s = snapshot(o);
        process.stdout.write(`${s.created ? 'snapshot written' : 'snapshot kept'}: ${fwd(s.dir)}\n`);
    }
    if (o.cmd === 'push' || o.cmd === 'install') {
        apply(rows, o);
        rows = plan(o);
    }
    if (o.cmd === 'verify' || o.cmd === 'install') rows = verifyRows(o);
    process.stdout.write(report(rows, o));
    return verdict(rows);
}

if (require.main === module) process.exitCode = main();

module.exports = { parseArgs, splitFrontmatter, portSkill, expandSources, digestSources, plan, verifyRows, verdict, main, skillsOnDisk, linkRefs,
    MAX_RULES_BYTES, MANAGED_HEAD, MARKER, DEFAULT_SKILLS, DEFAULT_KEEP, TOOL_MAP, LINK_NAME, ROLLBACK_DIR };
