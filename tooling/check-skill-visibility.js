#!/usr/bin/env node
'use strict';
/**
 * check-skill-visibility.js - does every own skill show its description to a session?
 *
 *   node tooling/check-skill-visibility.js --latest
 *   node tooling/check-skill-visibility.js --latest --project <folder name under projects>
 *   node tooling/check-skill-visibility.js --file <session.jsonl>
 *
 * WHY THIS EXISTS. The program that hosts a session keeps every skill's name in the list
 * but drops descriptions once the list is over its size limit, least used first. A skill
 * without a description is not matched to a request, and nothing says so. In December
 * 2026 a session listed 423 skills and 17 of our own 117 had a description.
 *
 * WHAT IT READS. The skill list recorded in a session's own transcript, so it grades what
 * that session was given and not what the settings intend. A session records the list again
 * after each compaction: the last full list counts, with later rows laid over it.
 *
 * OWN SKILLS are the autodev plugins' and the ones in the personal skills folder.
 *
 * NAME ONLY. `skillOverrides: { "x": "name-only" }` in settings excuses a personal skill.
 * It does not excuse a plugin skill: the program ignores that setting for plugins, so such
 * an entry would turn this check green and change nothing a session sees. Those entries
 * are printed.
 *
 * Exit 0 when every own skill that is not name only has a description, 1 when one lacks
 * it (each is named), 2 when there is no list, no own skill in it, or a source that cannot
 * be read. It writes nothing and prints skill names and counts only.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const USAGE = 'usage: node tooling/check-skill-visibility.js (--latest [--project NAME] | --file SESSION.jsonl)\n'
    + '  [--transcripts DIR] [--skills DIR] [--settings FILE] [--json]\n'
    + 'Exit 0 every own skill has a description, 1 one lacks it, 2 not known.';
const ROW = /^- ([\w-]+(?::[\w-]+)?)(?: \([^)]*\))?(: .+)?$/;
const isPlugin = (name) => /^autodev-[\w-]*:/.test(name);

function parseArgs(argv, home = os.homedir()) {
    const c = path.join(home, '.claude');
    const o = { latest: false, json: false, help: false, project: null, file: null, transcripts: path.join(c, 'projects'), skills: path.join(c, 'skills'), settings: path.join(c, 'settings.json') };
    for (let i = 0; i < argv.length; i++) {
        const name = argv[i].replace(/^--/, '');
        if (argv[i] === '-h') o.help = true;
        else if (argv[i].startsWith('--') && ['latest', 'json', 'help'].includes(name)) o[name] = true;
        else if (argv[i].startsWith('--') && ['project', 'file', 'transcripts', 'skills', 'settings'].includes(name)) {
            const value = argv[++i];
            if (!value || value.startsWith('--')) return { error: `--${name} needs a value` };
            o[name] = value;
        } else return { error: `unknown argument ${argv[i]}` };
    }
    if (!o.help && o.latest === Boolean(o.file)) return { error: 'give --latest or --file' };
    if (o.file && o.project) return { error: '--project goes with --latest' };
    return { opts: o };
}

// What a session was last shown, as name -> has a description, or null when it was given no
// full list. A later list that is not marked initial can add skills or repeat every one, so
// its rows replace the earlier rows of the same name. A record or a row that cannot be read
// throws: a list graded without it could pass on what is missing.
function lastListing(text) {
    let shown = null;
    for (const line of text.split('\n')) {
        if (!line.includes('"skill_listing"')) continue;
        let a;
        try { a = JSON.parse(line).attachment; } catch { throw new Error('a skill list record is not whole'); }
        if (!a || a.type !== 'skill_listing') continue;
        const t = a.content || a.text;
        if (typeof t !== 'string' || !t.trim()) continue;
        if (a.isInitial !== false) shown = new Map();
        else if (!shown) continue;
        for (const row of t.split(/\r?\n/)) {
            if (!row.startsWith('- ')) continue;
            const m = ROW.exec(row);
            if (!m) throw new Error('a skill list row has a shape this check does not know');
            shown.set(m[1], Boolean(m[2]));
        }
    }
    return shown;
}

// Session files, newest first: `<transcripts>/<project>/<session>.jsonl`.
function sessions(o) {
    const out = [];
    const projects = o.project ? [o.project] : fs.readdirSync(o.transcripts);
    for (const p of projects) {
        const dir = path.join(o.transcripts, p);
        let names;
        try { names = fs.readdirSync(dir); } catch (e) { if (o.project) throw e; continue; }
        for (const n of names) {
            if (!n.endsWith('.jsonl')) continue;
            const f = path.join(dir, n);
            try { out.push({ f, mtime: fs.statSync(f).mtimeMs }); } catch { /* removed while we looked */ }
        }
    }
    return out.sort((a, b) => b.mtime - a.mtime);
}

function grade(listing, personal, overrides) {
    const r = { listed: 0, own: 0, described: 0, nameOnly: 0, missing: [], ineffective: [] };
    for (const [name, described] of listing) {
        r.listed++;
        if (!isPlugin(name) && !personal.has(name)) continue;
        r.own++;
        const asked = overrides[name] === 'name-only';
        if (asked && isPlugin(name)) r.ineffective.push(name);
        if (described) r.described++;
        else if (asked && !isPlugin(name)) r.nameOnly++;
        else r.missing.push(name);
    }
    return r;
}

function main(argv) {
    const { opts: o, error } = parseArgs(argv);
    if (error) { console.error(`check-skill-visibility: ${error}\n${USAGE}`); return 2; }
    if (o.help) { console.log(USAGE); return 0; }
    const unknown = (why) => { console.error(`check-skill-visibility: NOT KNOWN, ${why}`); return 2; };

    let listing = null, skipped = 0, age = null;
    try {
        for (const s of o.file ? [{ f: o.file, mtime: fs.statSync(o.file).mtimeMs }] : sessions(o)) {
            listing = lastListing(fs.readFileSync(s.f, 'utf8'));
            if (listing) { age = Math.max(0, Math.round((Date.now() - s.mtime) / 6e4)); break; }
            skipped++;
        }
    } catch (e) { return unknown(`the session records cannot be read (${e.code || e.message})`); }
    if (!listing) return unknown(`no skill list in ${skipped} session record(s)`);

    let personal, overrides;
    try { personal = new Set(fs.readdirSync(o.skills)); } catch (e) { return unknown(`the personal skills folder cannot be read (${e.code || 'error'})`); }
    try { overrides = JSON.parse(fs.readFileSync(o.settings, 'utf8')).skillOverrides || {}; } catch (e) { return unknown(`the settings cannot be read (${e.code || 'not JSON'})`); }

    const r = grade(listing, personal, overrides);
    if (!r.own) return unknown(`${r.listed} skill(s) listed, none of them ours`);
    const exit = r.missing.length ? 1 : 0;
    if (o.json) { console.log(JSON.stringify({ ...r, ageMinutes: age, skipped, exit })); return exit; }
    console.log(`listed ${r.listed}, own ${r.own}, own described ${r.described}, own name only by setting ${r.nameOnly}`);
    console.log(`session record last written ${age} minute(s) ago, ${skipped} newer record(s) without a list skipped`);
    if (r.ineffective.length) console.log(`name-only has no effect on a plugin skill, remove from skillOverrides: ${r.ineffective.join(', ')}`);
    if (exit) console.log(`FAIL  ${r.missing.length} own skill(s) without a description: ${r.missing.join(', ')}`);
    else console.log('PASS  every own skill that is not name only has a description');
    return exit;
}

module.exports = { main, parseArgs, lastListing, grade };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
