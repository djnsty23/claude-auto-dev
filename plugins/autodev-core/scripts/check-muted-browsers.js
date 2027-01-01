#!/usr/bin/env node
'use strict';
/**
 * check-muted-browsers.js - fails when a script starts a browser that can be heard.
 *
 * WHY. [measured 2027-01-01] songs from test browsers played over a person's game
 * several times in one afternoon. A headless browser has no window but has sound.
 *
 * WHAT IT READS: every script git does not ignore (js, ts, mjs, cjs, jsx, tsx, py, sh,
 * ps1) and the fenced code of every Markdown file, since agents copy it. Comments count
 * for nothing. What it cannot tell to be muted is reported as loud, apart from the cases below.
 *   - Chromium and Puppeteer: the call itself names `--mute-audio`, or a variable that
 *     holds it wherever this file assigns it. `ignoreDefaultArgs` naming it takes it away.
 *   - Firefox: the preference `media.volume_scale` is "0.0".
 *   - WebKit: it has no switch, so the file calls `silence(`, the page helper.
 *   - A browser held in a variable: judged as Chromium, and reported when the file also
 *     names Firefox or WebKit, since one flag does not mute all three.
 *   - Options for a library that starts the browser itself: `puppeteer: {`, `launchOptions: {`.
 *   - A Playwright config that runs tests: the same, for each kind of browser it names and
 *     for each `launchOptions` in it, because a project's own replace the shared ones.
 *   - A flag that is only set under a condition, or compared, or filtered, is not set,
 *     apart from the cases named below.
 *   - A command line or argument list with `--headless` or `--remote-debugging-port`
 *     beside a Chrome program: `--mute-audio` in the same call, list or command.
 *   - Lighthouse `--chrome-flags`: the flag inside them.
 * A line with `sound-ok: <reason>`, on the call or just above it, is an exception.
 *
 * WHAT IT CANNOT SEE: a browser started by a program that is not in the repository. A
 * variable is followed by its name alone, so a parameter that shares the name of a muted
 * list reads as that list. And it reads text, it runs nothing, so these read as muted:
 *   - a project of a Playwright config kept in a constant: its `use` counts as the shared one
 *   - a list that is filtered on the line below the one it ends on
 *   - a muted list emptied inside an expression: `loud && (args = [])`
 *
 *   node check-muted-browsers.js [--root DIR] [--json]
 *   exit 0 every start is muted, 1 one is not, 2 not run: bad arguments, nothing to read, a file unreadable
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const CODE = /\.(?:[cm]?[jt]sx?|py|sh|ps1)$/i;
const LAUNCH = /(?:\b([A-Za-z_$][\w$]*)|([\])]))\s*(?:\?\.|\.|\[\s*['"])\s*(launch|launchServer|launchPersistentContext|launch_persistent_context)(?:['"]\s*\])?\s*\(/g;
const NOT_A_BROWSER = /^(?:app|electron|_electron|worker|rocket|task|job|process|emulator|device|this|self)$/i;
const MUTE = '--mute-audio';
const QUIET_FIREFOX = /media\.volume_scale['"]?\s*[:,]\s*['"]0(?:\.0+)?['"]/;
const OTHER_BROWSER = /\b(?:firefox|webkit)\b/i;

/** The same text with every comment blanked, so that positions and lines stay. */
function code(text, file) {
    const hash = /\.(?:py|sh|ps1)$/i.test(file);
    const out = text.split('');
    let quote = null;
    const blank = (from, to) => { for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '; return to - 1; };
    const end = (mark, from) => { const e = text.indexOf(mark, from); return e < 0 ? text.length : e; };
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quote) {
            if (c === '\\' && !/\.ps1$/i.test(file)) i++;
            else if (text.startsWith(quote, i)) { i += quote.length - 1; quote = null; } else if (c === '\n' && quote.length === 1 && quote !== '`' && !hash) quote = null; // an apostrophe in a regular expression
            continue;
        }
        if (hash && (c === '"' || c === "'") && text.startsWith(c.repeat(3), i)) { quote = c.repeat(3); i += 2; continue; }
        if (c === '"' || c === "'" || (c === '`' && !hash)) { quote = c; continue; }
        if (hash && text.startsWith('<#', i)) i = blank(i, Math.min(text.length, end('#>', i) + 2));
        else if (hash && c === '#' && (i === 0 || /\s|[;(){}]/.test(text[i - 1]))) i = blank(i, end('\n', i));
        else if (!hash && c === '/' && text[i + 1] === '/') i = blank(i, end('\n', i));
        else if (!hash && c === '/' && text[i + 1] === '*') i = blank(i, Math.min(text.length, end('*/', i + 2) + 2));
        else if (!hash && c === '/' && /(?:^|[(,=:[!&|?{};+\n]|=>|\b(?:return|typeof|case|of|in))\s*$/.test(text.slice(Math.max(0, i - 40), i))) {
            // A regular expression: a quote in it opens no string.
            const m = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//.exec(text.slice(i, i + 2000));
            if (m) i += m[0].length - 1;
        }
    }
    return out.join('');
}

/** The text from the bracket at `open` to its partner, strings skipped. To the end when it never closes. */
function balanced(text, open) {
    let depth = 0;
    let quote = null;
    for (let i = open; i < text.length; i++) {
        const c = text[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
        if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
        if (c === '(' || c === '[' || c === '{') depth++;
        else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) return text.slice(open, i + 1); }
    }
    return text.slice(open);
}

/** Without what is taken away from the browser's own flags: a flag named there is not set. */
function withoutIgnored(part) {
    let out = part;
    for (let m; (m = /\b(?:ignoreDefaultArgs|ignore_default_args)\s*[:=]\s*/.exec(out));) {
        const at = m.index + m[0].length;
        out = out.slice(0, m.index) + out.slice(at + (/[[({]/.test(out[at] || '') ? balanced(out, at).length : 0));
    }
    return out;
}

/** Is the assignment at `index` only made under a condition? */
function sometimes(text, index) {
    const lines = text.slice(0, index).split('\n');
    const own = lines.pop();
    const indent = /^\s*/.exec(text.slice(index - own.length))[0].length;
    if (own.trim()) return true; // behind something on its own line: if (x) name = ...
    for (let depth = indent, k = lines.length - 1; k >= 0 && depth > 0; k--) {
        if (!lines[k].trim()) continue;
        const d = /^\s*/.exec(lines[k])[0].length;
        if (d >= depth) continue;
        if (/^\s*(?:\}\s*)?(?:else|elif|elseif|if|for|foreach|while|do|try|except|catch|finally|switch|case|with)\b/i.test(lines[k])) return true;
        depth = d;
    }
    return false;
}

/** Does this piece of code hold what `test` looks for, itself or through variables that hold it wherever they are assigned? */
function holds(part, text, test, depth = 0) {
    const own = withoutIgnored(part);
    if (test(own)) return true;
    if (depth > 2) return false;
    // Names that are read: no property names, no members, nothing inside a string. Same length, so places stay.
    const bare = own.replace(/(['"])(?:\\.|(?!\1).)*\1/g, (q) => q[0] + ' '.repeat(q.length - 2) + q[0]);
    for (const m of bare.matchAll(/(?<![\w$])(?<!(?<!\.\.)\.)([A-Za-z_$][\w$]*)(?![\w$])(?!\s*(?::|\?\.|\.|\[))/g)) {
        if (!certain(bare, m.index, m.index + m[1].length)) continue;
        const name = m[1].replace(/\$/g, '\\$');
        const declared = `\\b(?:const|let|var)\\s+${name}\\s*(?::[^=\\n]+)?=(?!=)`;
        const again = `(?:^|[;{)]|\\belse\\b)[ \\t]*\\$?${name}\\s*=(?!=)`;
        let always = false;
        const values = [...text.matchAll(new RegExp(`(?:(${declared})|${again})\\s*`, 'gm'))].map((a) => {
            const at = a.index + a[0].length;
            const eol = text.indexOf('\n', at);
            if (a[1] || !sometimes(text, a.index + (a[0].length - a[0].replace(/^\s+/, '').length))) always = true;
            return /[[({]/.test(text[at] || '') ? balanced(text, at) + text.slice(at + balanced(text, at).length, eol < 0 ? undefined : Math.max(eol, at + balanced(text, at).length)) : text.slice(at, eol < 0 ? undefined : eol);
        });
        if (always && values.every((v) => v !== part && holds(v, text, test, depth + 1))) return true;
    }
    return false;
}

/** Is the code just before a value the kind that may not use it: a condition, a comparison, a search? */
function unsure(before, after) {
    return /(?:[!=]==?|[<>?|&])\s*$/.test(before) || /\?(?![.?])[^,;{}]*:\s*$/.test(before) || /\b(?:else|if|or|and|not|in)\s*$/.test(before)
        || /\.\s*(?:filter|includes|indexOf|startsWith|endsWith|replace|replaceAll|split|remove|match|test)\s*\([^()]*$/.test(before)
        || /^\s*(?:if\b|\?|[!=]==?|\.\s*(?:filter|slice|includes)\b)/.test(after);
}

/** Set for certain: one mention of the flag that depends on nothing. */
function mutes(x) {
    for (let at = x.indexOf(MUTE); at >= 0; at = x.indexOf(MUTE, at + 1)) {
        let from = at;
        let to = at + MUTE.length;
        if (/[\w-]/.test(x[to] || '') || x[to] === '=') continue;
        if (/['"]/.test(x[from - 1] || '') && x[to] === x[from - 1]) { from--; to++; }
        if (certain(x, from, to)) return true;
    }
    return false;
}

/** Does nothing decide whether the piece from..to of `x` is used: not beside it, and not beside the lists and brackets it stands in? */
function certain(x, from, to) {
    if (unsure(x.slice(0, from), x.slice(to))) return false;
    for (let depth = 0, i = from - 1; i >= 0; i--) {
        if (/[)\]}]/.test(x[i])) depth++;
        else if (/[([{]/.test(x[i])) {
            if (depth) depth--;
            else if (unsure(x.slice(0, i), x.slice(i + balanced(x, i).length))) return false;
        }
    }
    return true;
}
const mutesFirefox = (x) => QUIET_FIREFOX.test(x);

/** The call, list or command around position `at`: up to the next round bracket, never out of a block. */
function around(text, at) {
    let depth = 0;
    let best = null;
    for (let i = at - 1; i >= 0 && at - i < 4000; i--) {
        const c = text[i];
        if (c === ')' || c === ']' || c === '}') depth++;
        else if (c === '(' || c === '[' || c === '{') {
            if (depth) { depth--; continue; }
            if (c === '{') break;
            best = i;
            if (c === '(') break;
        }
    }
    if (best !== null) return balanced(text, best);
    // A plain command: its line, with the lines it is continued on.
    const lines = text.split('\n');
    let k = text.slice(0, at).split('\n').length - 1;
    const more = (l) => /[\\`]\s*$/.test(l || '');
    while (k > 0 && more(lines[k - 1])) k--;
    let out = lines[k];
    while (more(lines[k]) && k + 1 < lines.length) out += `\n${lines[++k]}`;
    return out;
}

function excused(lines, line) { return [line, line - 1].some((n) => n >= 1 && /sound-ok:\s*\S/.test(lines[n - 1] || '')); }

/** Findings of one file: [{ line, what }]. `seen` counts the starts that were judged. */
function scan(raw, file, seen = { starts: 0 }) {
    const out = [];
    const lines = raw.split('\n');
    const text = code(raw, file);
    const lineAt = (i) => text.slice(0, i).split('\n').length;
    const add = (i, what) => { const line = lineAt(i); if (!excused(lines, line)) out.push({ file, line, what }); };
    const silenced = /\bsilence\s*\(/.test(text.replace(/\bfunction\s+silence\s*\(/g, ''));
    if (/playwright|puppeteer|chromium|webkit|firefox/i.test(text)) {
        for (const m of text.matchAll(LAUNCH)) {
            const who = m[1] || '';
            if (NOT_A_BROWSER.test(who)) continue;
            seen.starts++;
            const call = balanced(text, m.index + m[0].length - 1);
            if (/webkit/i.test(who)) { if (!silenced) add(m.index, 'WebKit has no mute switch: call silence(page) before the first page'); continue; }
            if (/firefox/i.test(who)) { if (!holds(call, text, mutesFirefox)) add(m.index, 'Firefox: set firefoxUserPrefs media.volume_scale to "0.0"'); continue; }
            if (!/chromium|puppeteer|chrome/i.test(who) && OTHER_BROWSER.test(text)) { add(m.index, 'a browser held in a variable, and this file names Firefox or WebKit: start each by its own name, or explain with sound-ok'); continue; }
            if (!holds(call, text, mutes)) add(m.index, `${m[3]} without ${MUTE}`);
        }
        for (const m of text.matchAll(/\bimport\b[^;'"]*\{[^{}]*\blaunch(?:Server|PersistentContext)?\b[^{}]*\}\s*from\s*['"][^'"]*(?:puppeteer|playwright)/g)) {
            seen.starts++;
            add(m.index, 'launch imported without its browser: call it on the browser by name, so that it can be judged');
        }
        for (const m of text.matchAll(/\{[^{}]*\blaunch(?:Server|PersistentContext)?\b[^{}]*\}\s*=\s*(?:await\s+import\s*\(|require\s*\(|chromium\b|firefox\b|webkit\b|puppeteer\b|playwright\b)/g)) {
            seen.starts++;
            add(m.index, 'launch taken out of its browser: call it on the browser by name, so that it can be judged');
        }
    }
    const config = /(?:^|[\\/])playwright[\w.-]*\.config\.[cm]?[jt]s$/i.test(file);
    // Options handed to a library that starts the browser itself: puppeteer: { executablePath, args }.
    if (!config) for (const m of text.matchAll(/\b(?:puppeteer|launchOptions)\s*:\s*\{/g)) {
        const options = balanced(text, m.index + m[0].length - 1);
        if (!/headless|executablePath|args\s*:/.test(options)) continue;
        seen.starts++;
        if (!holds(options, text, mutes)) add(m.index, `browser options without ${MUTE}`);
    }
    if (config) {
        seen.starts++;
        const fox = /\bfirefox\b/i.exec(text);
        const list = /\bprojects\s*:\s*\[/.exec(text);
        const last = list ? list.index + list[0].length - 1 + balanced(text, list.index + list[0].length - 1).length : 0;
        const uses = [...text.matchAll(/\buse\s*:\s*\{/g)].filter((m) => !list || m.index < list.index || m.index > last).map((m) => [m.index, m.index + m[0].length - 1 + balanced(text, m.index + m[0].length - 1).length]);
        let shared = false; // options in a `use` outside the list of projects, taken to hold for every project
        for (const m of text.matchAll(/\blaunchOptions\b\s*(:\s*)?/g)) {
            const at = m.index + m[0].length;
            const part = !m[1] ? 'launchOptions' : /[[({]/.test(text[at] || '') ? balanced(text, at) : /^[^,}\n]*/.exec(text.slice(at))[0];
            if (uses.some(([a, b]) => m.index > a && m.index < b)) shared = true;
            if (!holds(part, text, mutes)) add(m.index, `launchOptions without ${MUTE}`);
            if (fox && !holds(part, text, mutesFirefox)) add(m.index, 'this config names Firefox: every launchOptions sets firefoxUserPrefs media.volume_scale to "0.0"');
        }
        if (!shared) add(0, `a Playwright config without shared launchOptions that hold ${MUTE}`);
        const kit = /\bwebkit\b|Desktop Safari|\biPhone\b|\biPad\b/i.exec(text);
        if (kit) add(kit.index, 'a WebKit project: no launch option mutes it. Silence its pages, and explain with sound-ok');
    }
    // A browser program started directly, or Lighthouse, which starts one.
    const started = new Set();
    for (const m of text.matchAll(/--chrome-flags[= ]|--headless\b(?!-)|--remote-debugging-port/g)) { // sound-ok: looks for a start, is none
        const line = lineAt(m.index);
        const near = lines.slice(Math.max(0, line - 7), line + 6).join('\n').replace(/chrome-flags|agent-browser/g, '');
        const lighthouse = m[0].startsWith('--chrome-flags');
        if (!lighthouse && !/chrom(?:e|ium)|msedge/i.test(near)) continue;
        const part = around(text, m.index);
        const key = `${line}|${part}`;
        if (started.has(key)) continue;
        started.add(key);
        seen.starts++;
        if (!holds(part, text, mutes)) add(m.index, `${lighthouse ? 'Lighthouse' : 'a browser program'} started without ${MUTE}`);
    }
    return out;
}

/** The fenced code of a Markdown file, everything else blanked so line numbers stay. */
function fences(text) {
    let inside = false;
    return text.split('\n').map((l) => { if (/^\s*(```|~~~)/.test(l)) { inside = !inside; return ''; } return inside ? l : ''; }).join('\n');
}

function check(root) {
    const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true });
    if (r.error || r.status !== 0) return { files: 0, starts: 0, findings: [], unread: [], why: 'git could not list the files' };
    const seen = { starts: 0 };
    const findings = [];
    const unread = [];
    let files = 0;
    for (const f of new Set(r.stdout.split('\0').filter(Boolean))) {
        const md = /\.md$/i.test(f);
        if ((!md && !CODE.test(f)) || /(?:^|\/)(?:node_modules|vendor|dist|build)\//.test(f)) continue;
        let text;
        try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') unread.push(f); continue; } // deleted here, but not committed yet
        files++;
        findings.push(...scan(md ? fences(text) : text, f, seen));
    }
    return { files, starts: seen.starts, findings, unread };
}

function main(argv = process.argv.slice(2)) {
    if (argv.includes('--help')) { console.log('usage: node check-muted-browsers.js [--root DIR] [--json]\nexit 0 every browser start is muted, 1 one is not, 2 not run'); return; }
    const i = argv.indexOf('--root');
    if (i >= 0 && !fs.existsSync(argv[i + 1] || '')) { console.error('check-muted-browsers: --root needs a folder'); process.exitCode = 2; return; }
    const r = check(path.resolve(i >= 0 ? argv[i + 1] : '.'));
    if (argv.includes('--json')) console.log(JSON.stringify(r, null, 1));
    else {
        for (const f of r.findings) console.log(`${f.file}:${f.line}  ${f.what}`);
        for (const f of r.unread) console.log(`${f}  could not be read`);
        console.log(`check-muted-browsers: ${r.files} files read, ${r.starts} browser starts, ${r.findings.length} can be heard${r.why ? ` (${r.why})` : ''}`);
    }
    process.exitCode = r.findings.length ? 1 : !r.files || r.unread.length ? 2 : 0;
}

module.exports = { scan, check, fences, code };

if (require.main === module) main();
