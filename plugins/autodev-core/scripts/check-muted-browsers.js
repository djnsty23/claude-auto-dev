#!/usr/bin/env node
'use strict';
/**
 * check-muted-browsers.js - fails when a script starts a browser that can be heard.
 *
 * WHY. [measured 2027-01-01] songs from test browsers played over a person's game
 * several times in one afternoon. A headless browser has no window but has sound.
 *
 * WHAT IT READS: every tracked script (js, ts, mjs, cjs, jsx, tsx, py, sh, ps1)
 * and the fenced code of every tracked Markdown file, since agents copy it.
 *   - Playwright and Puppeteer: `.launch(`, `.launchServer(`, `.launchPersistentContext(`
 *     on chromium, puppeteer or a browser held in a variable. The call itself must
 *     name `--mute-audio`, or a variable that this file fills with it.
 *   - Firefox: the call must set the preference `media.volume_scale` to "0.0".
 *   - WebKit: it has no switch, so the file must call `silence(`, the page helper.
 *   - Options for a library that starts the browser itself: `puppeteer: {`, `launchOptions: {`.
 *   - A Playwright config that runs tests: `--mute-audio` in its launch options.
 *   - A command line or argument list with `--headless` or `--remote-debugging-port`
 *     beside a Chrome program: `--mute-audio` within the same statement.
 *   - Lighthouse `--chrome-flags`: the flag inside them.
 * A line with `sound-ok: <reason>`, on the call or just above it, is an exception.
 *
 * WHAT IT CANNOT SEE: a browser started by a program that is not in the repository.
 *
 *   node check-muted-browsers.js [--root DIR] [--json]
 *   exit 0 every start is muted, 1 one is not, 2 nothing could be read
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CODE = /\.(?:[cm]?[jt]sx?|py|sh|ps1)$/i;
const LAUNCH = /\b([A-Za-z_$][\w$]*|\]|\))\s*(?:\?\.|\.)\s*(launch|launchServer|launchPersistentContext|launch_persistent_context)\s*\(/g;
const NOT_A_BROWSER = /^(?:app|electron|_electron|worker|rocket|task|job|process|emulator|device|this|self)$/i;
const MUTE = '--mute-audio';

/** The text from the bracket at `open` to its partner, strings skipped. To the end when it never closes. */
function balanced(text, open) {
    let depth = 0;
    let quote = null;
    for (let i = open; i < text.length; i++) {
        const c = text[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
        if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
        if (c === '/' && text[i + 1] === '/' && text[i - 1] !== ':') { const e = text.indexOf('\n', i); if (e < 0) break; i = e; continue; }
        if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); if (e < 0) break; i = e + 1; continue; }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return text.slice(open, i + 1); }
    }
    return text.slice(open);
}

/** The code without comments: a note that names the flag mutes nothing. */
function withoutComments(s) { return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1'); }

/** Names in `call` that this file assigns a value holding `needle`. */
function throughVariable(call, text, needle) {
    const names = new Set(call.match(/[A-Za-z_$][\w$]*/g) || []);
    for (const n of names) {
        const re = new RegExp(`(?:\\b(?:const|let|var)\\s+${n.replace(/\$/g, '\\$')}\\s*(?::[^=\\n]+)?=|^\\s*${n.replace(/\$/g, '\\$')}\\s*=)\\s*`, 'gm');
        for (const m of text.matchAll(re)) {
            const at = m.index + m[0].length;
            const value = /[[({]/.test(text[at]) ? balanced(text, at) : text.slice(at, text.indexOf('\n', at) < 0 ? undefined : text.indexOf('\n', at));
            if (withoutComments(value).includes(needle)) return true;
        }
    }
    return false;
}

function excused(lines, line) { return [line, line - 1].some((n) => n >= 1 && /sound-ok:\s*\S/.test(lines[n - 1] || '')); }

/** Findings of one file: [{ line, what }]. `seen` counts the starts that were judged. */
function scan(text, file, seen = { starts: 0 }) {
    const out = [];
    const lines = text.split('\n');
    const lineAt = (i) => text.slice(0, i).split('\n').length;
    const add = (i, what) => { const line = lineAt(i); if (!excused(lines, line)) out.push({ file, line, what }); };
    const browsers = /playwright|puppeteer|chromium|webkit|firefox/i.test(text);
    if (browsers) for (const m of text.matchAll(LAUNCH)) {
        if (NOT_A_BROWSER.test(m[1])) continue;
        const before = text.slice(text.lastIndexOf('\n', m.index - 1) + 1, m.index);
        if (/^\s*(?:\/\/|\*|#)/.test(before)) continue;
        seen.starts++;
        const call = balanced(text, m.index + m[0].length - 1);
        const code = withoutComments(call);
        if (/webkit/i.test(m[1])) { if (!/\bsilence\s*\(/.test(withoutComments(text))) add(m.index, 'WebKit has no mute switch: call silence(page) before the first page'); continue; }
        if (/firefox/i.test(m[1])) { if (!/media\.volume_scale['"]?\s*:\s*['"]0(?:\.0)?['"]/.test(code) && !throughVariable(call, text, 'media.volume_scale')) add(m.index, 'Firefox: set firefoxUserPrefs media.volume_scale to "0.0"'); continue; }
        if (!code.includes(MUTE) && !throughVariable(call, text, MUTE)) add(m.index, `${m[2]} without ${MUTE}`);
    }
    // Options handed to a library that starts the browser itself: puppeteer: { executablePath, args }.
    for (const m of text.matchAll(/\b(?:puppeteer|launchOptions)\s*:\s*\{/g)) {
        const options = balanced(text, m.index + m[0].length - 1);
        if (!/headless|executablePath|args\s*:/.test(options)) continue;
        seen.starts++;
        if (!withoutComments(options).includes(MUTE) && !throughVariable(options, text, MUTE)) add(m.index, `browser options without ${MUTE}`);
    }
    if (/(?:^|[\\/])playwright[\w.-]*\.config\.[cm]?[jt]s$/i.test(file)) {
        seen.starts++;
        if (!withoutComments(text).includes(MUTE)) out.push({ file, line: 1, what: `a Playwright config without ${MUTE} in its launch options` });
    }
    // A browser program started directly: the flags stand near each other, in one list or one command.
    lines.forEach((l, k) => {
        if (/^\s*(?:\/\/|\*|#(?!!))/.test(l)) return;
        const lighthouse = /--chrome-flags[= ]/.test(l);
        const near = lines.slice(Math.max(0, k - 6), k + 7).join('\n');
        const direct = /--headless\b(?!-)|--remote-debugging-port/.test(l) && /chrom(?:e|ium)(?!-flags)|msedge/i.test(near.replace(/chrome-flags|agent-browser/g, ''));
        if (!lighthouse && !direct) return;
        seen.starts++;
        if (!withoutComments(near).includes(MUTE) && !excused(lines, k + 1)) out.push({ file, line: k + 1, what: `${lighthouse ? 'Lighthouse' : 'a browser program'} started without ${MUTE}` });
    });
    return out;
}

/** The fenced code of a Markdown file, everything else blanked so line numbers stay. */
function fences(text) {
    let inside = false;
    return text.split('\n').map((l) => { if (/^\s*(```|~~~)/.test(l)) { inside = !inside; return ''; } return inside ? l : ''; }).join('\n');
}

function check(root) {
    const r = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true });
    if (r.error || r.status !== 0) return { files: 0, starts: 0, findings: [], why: 'git could not list the files' };
    const seen = { starts: 0 };
    const findings = [];
    let files = 0;
    for (const f of r.stdout.split('\0').filter(Boolean)) {
        const md = /\.md$/i.test(f);
        if ((!md && !CODE.test(f)) || /(?:^|\/)(?:node_modules|vendor|dist|build)\//.test(f)) continue;
        let text;
        try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
        files++;
        findings.push(...scan(md ? fences(text) : text, f, seen));
    }
    return { files, starts: seen.starts, findings };
}

function main(argv = process.argv.slice(2)) {
    if (argv.includes('--help')) { console.log('usage: node check-muted-browsers.js [--root DIR] [--json]\nexit 0 every browser start is muted, 1 one is not, 2 nothing could be read'); return; }
    const i = argv.indexOf('--root');
    const r = check(path.resolve(i >= 0 ? argv[i + 1] : '.'));
    if (argv.includes('--json')) console.log(JSON.stringify(r, null, 1));
    else {
        for (const f of r.findings) console.log(`${f.file}:${f.line}  ${f.what}`);
        console.log(`check-muted-browsers: ${r.files} files read, ${r.starts} browser starts, ${r.findings.length} can be heard${r.why ? ` (${r.why})` : ''}`);
    }
    process.exitCode = !r.files ? 2 : r.findings.length ? 1 : 0;
}

module.exports = { scan, check, fences };

if (require.main === module) main();
