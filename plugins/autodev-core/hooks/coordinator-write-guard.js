#!/usr/bin/env node
// PreToolUse hook on Bash (and Monitor since Claude Code 2.1.314) — the coordinator-write ban, as a mechanism, and
// since 2026-09-08 the `--no-verify` ask (second header, further down).
// Exit 2 = block, exit 0 = allow; exit 0 with a JSON decision on stdout = ask.
//
// WHY THIS EXISTS. `[measured 2026-09-01]` A coordinator session told to run the
// fleet with no way to start a worker had two doors: ignore the repo, or work it
// itself. It worked four — five PRs retargeted onto the wrong base, a branch
// merged into a base a briefed session was landing PRs into forty seconds later,
// and a pre-push guard that reported the base had moved and pushed anyway
// because the shell chain used `;` where it needed `&&`. The ban that would have
// stopped all of it existed only as prose in a skill file. `[measured
// 2026-09-02]`, with a control: PreToolUse carried `Read|Write|Edit` and
// `AskUserQuestion`, and `git grep -c "Bash" -- plugins/*/hooks/hooks.json`
// returned 0 against a control returning 1. Unenforced by construction.
//
// THE HISTORY THIS HAS TO ANSWER TO. A Bash command denylist lived in
// pre-tool-filter.js and was deleted on 2026-08-17 on measurement: 57,599 Bash
// calls, 807 blocks, ZERO of them a destructive command. It blocked read-only
// inspection instead. Its header says why, and the reason is structural — a
// denylist over command TEXT cannot tell executing a thing from mentioning one.
//
// This is not that, and the difference is the population rather than the
// cleverness of the regex:
//
//   * The BAN is INERT unless a role file exists. In every session without one
//     — the overwhelming majority, including every user who installs this
//     plugin and never coordinates anything — it reads one path that is not
//     there and exits 0 with zero bytes on both streams. (The --no-verify ASK
//     added 2026-09-08 is always on, and is a question, never a block; its own
//     header below carries its population and its cost.)
//   * It does not judge danger. It enforces a structural fact the model cannot
//     see from inside a single tool call: which repo it is standing in, versus
//     which repo it is the coordinator OF. That is the same frame as the two
//     blocks that survived in pre-tool-filter.js.
//   * The policy is not held here. The role file declares its own home repos,
//     so this hook has no opinion about anyone's directory layout and ships
//     safely to a machine whose paths it has never seen.
//
// ERRORS FAIL OPEN except a recognised subagent payload containing push: an
// uncheckable subagent push exits 2. This ships INSTALLED and runs inside
// other people's sessions on every Bash call: a throw kills their turn, and a
// defect survives until they reinstall. A rail that occasionally misses is
// recoverable; one that bricks a stranger's Bash tool is not. The backstop for
// a miss is the transcript ledger C7 scores against, which runs after the fact
// and does not need this hook to be perfect.
//
// THE ROLE FILE. Default `~/.claude/brain-role.json`, overridable with
// AUTODEV_BRAIN_ROLE_FILE (which is how the suite drives it):
//
//     { "session_id": "<the coordinator's session>",
//       "home_repos":  ["/home/you/claude-auto-dev"],
//       "claimed_at":  "2026-09-02T18:00:00Z" }
//
// `home_repo` as a bare string is accepted too. A missing `session_id` means the
// claim is machine-wide rather than session-scoped. Removing the file disarms
// the guard entirely, which is what the mutation test does.
//
// SCOPE: FOUR VERBS, and the list is a decision rather than a default.
// `commit`, `push`, `merge`, `rebase`.
//
// It shipped as two — commit and push, which is what the plan's probe names —
// and merge and rebase were added on 2026-09-02 because S5's measured damage
// was not only the five retargeted PRs. It was also *a branch merged into a
// base a briefed session was landing PRs into forty seconds later*. A guard
// that stops the commit and allows the merge is guarding the half of the
// incident that was cheaper to undo.
//
// `pull` is EXCLUDED, and that is the line worth holding. It merges, so a
// mechanical reading of "block what writes" catches it — but a coordinator
// updating a local clone in order to READ it is the job, and blocking that
// pushes the role back toward guessing at state it could have measured. Same
// reasoning excludes `fetch`. Both are asserted as allowed in the suite, so
// removing the exemption is a visible decision rather than a drift.
//
// `gh pr merge` is out of scope for THIS ban: it parses `git`, and a GitHub-side
// merge is the transcript ledger's to catch. A separate, opt-in rule further
// down blocks raw `gh pr merge` for every session once the merge-lock marker
// exists (THE THIRD GUARD). Every one of these exclusions has a
// passing test case, because the failure mode of a blocking hook is silent
// growth — that is how the 2026-08-17 denylist became something that had to be
// deleted rather than trimmed.
//
// WHAT IT CANNOT SEE, collected here so a quiet run is not over-read. cwd is
// not where a write lands, so `-C`, `--work-tree` and `--git-dir` are followed,
// and `cd` is tracked across command segments, inside its own subshell only.
// `cd -` and `pushd`/`popd` are not, and a path built from a variable is not.
// A `cd` is taken to run and to succeed, also after `&&`.
// Each of those leaves the guard at its last known-good directory rather than at
// a guess, which is the fail-open direction. Silence from this hook is NOT
// evidence that a write was checked; only a block is a positive signal.
//
// The subagent push check reads quotes, substitutions, heredocs, variables,
// branch switches and files the same call writes. A push it finds but cannot
// follow is refused, so a few harmless commands are refused too. It reads one
// command text and no more: a program in another language that starts git, an
// encoded command, a command sent to another machine, an alias or script made
// by an earlier call are out of its reach. Branch rules on the server and the
// pre-push hook are the checks for those.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
// A broken install is quiet, never loud: no helper, no opinion.
let configDir;
try { ({ configDir } = require('../scripts/claude-paths.js')); } catch { process.exit(0); }

if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('usage: coordinator-write-guard.js  (PreToolUse hook on Bash; reads hook JSON on stdin)\n'
        + 'Refuses git commit / push / merge / rebase when a Brain role file names this session\n'
        + 'and the work tree or --git-dir is outside the home repos that role file declares.\n'
        + 'pull and fetch are excluded: a coordinator updating a clone to READ it is the job.\n'
        + 'One product push is allowed: `git push [-u] origin claude/<slug>` from the worktree of a CLOSED\n'
        + 'unattended-worker ledger record ($CLAUDE_CONFIG_DIR/autodev/unattended-workers.json) naming that branch.\n'
        + 'Role file: $AUTODEV_BRAIN_ROLE_FILE, else ~/.claude/brain-role.json. Absent = inert.\n'
        + 'Also ASKS (permissionDecision: ask on stdout) before git commit/push/merge/rebase/cherry-pick/am, but only\n'
        + 'when a bypass flag is present: --no-verify, commit/am -n, or -c core.hooksPath=. In an unattended run\n'
        + '(AI_AGENT ends _harness, or CLAUDE_CODE_ENTRYPOINT starts sdk-) the same text is a note, not a gate.\n'
        + 'Either way the justification belongs in the commit or PR body.\n'
        + 'In every session, refuses a SUBAGENT (agent_id in the payload) `git push` that updates main or master:\n'
        + 'a refspec destination, HEAD or no refspec on a checked-out default branch, --all, --mirror or --branches.');
    process.exit(0);
}

const BLOCKED_SUBCOMMANDS = new Set(['commit', 'push', 'merge', 'rebase']);

/**
 * WHO IS ASKING. `[measured 2026-10-14]` this ban blocked two of the Brain's own
 * dispatched workers committing in throwaway repos they had built under
 * ~/.claude/autodev/reports/<run>/<code>/ to test their change. A subagent's
 * hook payload carries the PARENT's session_id, so the role file's claim
 * matched and the worker was judged as the coordinator.
 *
 * A dispatched subagent is the "session that owns that repo" the block message
 * tells the coordinator to brief, so it is not the coordinator. The Claude Code
 * hooks reference: `agent_id` is present only when the hook fires inside a
 * subagent call, and is the field for telling subagent calls from main-thread
 * calls. `agent_type` is NOT the signal, because it is also present on the main
 * thread of a session started with `--agent`. The harness writes the payload,
 * so nothing in the command text can forge this field.
 */
const isSubagent = (data) => typeof data.agent_id === 'string' && data.agent_id.length > 0;

/**
 * Directories that hold scratch repos, never product repos: the autodev reports
 * dir that fleet briefs name for scratch output, and Claude Code's session
 * scratchpad root under the OS temp dir. A commit, merge or rebase in a repo
 * there writes nothing anyone else reads.
 *
 * PUSH IS NOT EXEMPT. A scratch clone of a product repo pushes to the product's
 * remote, which is the incident this rail exists for, so a push from scratch is
 * judged like any other.
 */
const SCRATCH_LOCAL_VERBS = new Set(['commit', 'merge', 'rebase']);
function scratchRoots() {
    return [path.join(configDir(), 'autodev', 'reports'), path.join(os.tmpdir(), 'claude')];
}

/** The role file this run consults. Env first so the suite can point it at a fixture. */
function roleFilePath() {
    return process.env.AUTODEV_BRAIN_ROLE_FILE
        || path.join(configDir(), 'brain-role.json');
}

/** A space inside a word: quoted or escaped, so it does not end the word. */
const ESCAPED_SPACE = '\u0000';
/** Stands for a process substitution, `<(...)`, which is one argument. */
const PROCESS_SUB = '\u0001';

/** Whether `push` comes anywhere after the first `git`. Two searches: one pattern would start again at every `git`. */
function gitThenPush(text) {
    const at = text.search(/\bgit\b/);
    return at >= 0 && /\bpush\b/.test(text.slice(at));
}

/**
 * Read a command line the way the shell splits it, and return its simple commands in the
 * order they run: `{ text, group, writes, reads, stdin, pipes, braced, lines }`. `pipes` says that a
 * pipe follows, `braced` that it stands in `{ }`, `lines` that a quoted word held a line break.
 *
 * `text` is the words with quotes removed. A space, tab or newline that was quoted or
 * escaped is ESCAPED_SPACE, so a word stays one word: `echo "git push"` is one command,
 * echo, with one argument, and `git -C "<path with a space>"` keeps its whole path.
 *
 * It is one pass over the characters because each thing below decides how the next
 * character reads, and a rewrite of the text in steps lost one to another:
 * - A redirection is not a word. `git push>log origin main` has the words git, push,
 *   origin, main. The files it names are in `writes` and `reads`. A quoted `>` is text.
 * - `$(...)` and backticks run, inside double quotes too, and leave `$` in the word that
 *   holds them. So does `${...}` when it is more than a name, and `{a,b}`.
 * - A heredoc body is not a command. It is in `stdin`, with here-strings.
 * - A comment is not a command, and a quote inside one opens nothing.
 *
 * Commands joined by a pipe share a `group`. A subshell or a substitution is a `scope` with
 * the scope around it (`parent`) and the command that holds it (`owner`). `first` says that it
 * opens that command. The result's `open` is true when the text ended inside a quote, a
 * substitution or a bracket: the split is then a guess, and a caller that blocks must refuse.
 */
function scanCommand(command) {
    let s = String(command);
    let i = 0;
    let groups = 0;
    const out = [];
    out.open = false;
    // The text of each `${...}` and each brace list that became a `$`.
    out.lost = '';
    out.functions = false;
    let depth = 0;
    let heredocs = [];
    let scope = { parent: null, owner: null, first: false };
    let current = null;
    const lineStarts = new Map();
    const opaque = (text) => { if (current && text.includes('\n')) current.lines = true; return text.replace(/\s/g, ESCAPED_SPACE); };

    /** Scan `text` with `read`, then carry on where this one stopped. */
    const inside = (text, read) => {
        const saved = [s, i, heredocs];
        s = text; i = 0; heredocs = [];
        while (i < s.length) read();
        [s, i, heredocs] = saved;
    };
    /** Run `read` in a scope of its own: a `cd` in there ends with it. */
    const subshell = (read) => {
        const saved = [scope, current];
        scope = { parent: scope, owner: current, first: !!current && startsCommand(current) };
        read();
        [scope, current] = saved;
    };

    /** `${...}` at i, to its own `}`. A `{` in there opens nothing. In double quotes a `'` is text, except in a pattern. */
    const parameter = (quoted) => {
        const from = i;
        depth++;
        i += 2;
        const pattern = /[#!]?(?:\w+|[@*?$!-])(?:\[[^\]]*\])?[#%/^,]/y;
        pattern.lastIndex = i;
        const quotes = !quoted || pattern.test(s);
        while (i < s.length && s[i] !== '}') {
            const c = s[i];
            if (c === '\\') i += 2;
            else if (c === '"') { i++; doubleQuoted(false); }
            else if (c === "'" && quotes) {
                const end = s.indexOf("'", i + 1);
                if (end < 0) out.open = true;
                i = end < 0 ? s.length : end + 1;
            } else if (c === '$') dollar(quoted);
            else if (c === '`') backtick(quoted);
            else i++;
        }
        if (i >= s.length) out.open = true;
        i++;
        if (--depth === 0) out.lost += s.slice(from, i) + '\n';
        // The words after `:-` can be the command itself.
        if (gitThenPush(s.slice(from, i)) && !/\$\(|`/.test(s.slice(from, i))) out.open = true;
        return '$';
    };
    /** `$...` at i, in a word or in double quotes. */
    const dollar = (quoted) => {
        if (s[i + 1] === '(') { i += 2; subshell(() => list(')')); return '$'; }
        if (s[i + 1] !== '{') { i++; return '$'; }
        const name = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/y;
        name.lastIndex = i;
        const m = name.exec(s);
        if (m) { i += m[0].length; return '$' + m[1]; }
        return parameter(quoted);
    };
    /** A backtick at i. The shell finds the closing one first and reads the text between after that. */
    const backtick = (quoted) => {
        let end = i + 1;
        while (end < s.length && s[end] !== '`') end += s[end] === '\\' ? 2 : 1;
        if (end >= s.length) out.open = true;
        const body = s.slice(i + 1, end).replace(quoted ? /\\([\\$`"])/g : /\\([\\$`])/g, '$1');
        i = end + 1;
        subshell(() => inside(body, () => list(null)));
        return '$';
    };

    /** Text up to an unescaped `"`, or to the end when `open` (a heredoc body). */
    const doubleQuoted = (open) => {
        let text = '';
        for (;;) {
            if (i >= s.length) { if (!open) out.open = true; break; }
            const c = s[i];
            if (c === '"' && !open) { i++; break; }
            if (c === '\\' && s[i + 1] === '\n') i += 2;
            else if (c === '\\' && /["\\$`]/.test(s[i + 1] || '')) { text += s[i + 1]; i += 2; }
            else if (c === '$') text += dollar(true);
            else if (c === '`') text += backtick(true);
            else { text += c; i++; }
        }
        return text;
    };

    /** One piece of a word at i. Always moves on. */
    const plain = /[^\s'"\\$`{};&|()<>]+/y;
    const piece = () => {
        plain.lastIndex = i;
        const run = plain.exec(s);
        if (run) { i += run[0].length; return run[0]; }
        const c = s[i];
        const next = s[i + 1];
        if (c === '"') { i++; return opaque(doubleQuoted(false)); }
        if (c === "'" || (c === '$' && next === "'")) {
            // $'...' has backslash escapes. Its value is not worked out here: the `$` marks it.
            const ansi = c === '$';
            let j = i + (ansi ? 2 : 1);
            const from = j;
            while (j < s.length && s[j] !== "'") j += ansi && s[j] === '\\' ? 2 : 1;
            if (j >= s.length) out.open = true;
            i = j + 1;
            return (ansi ? '$' : '') + opaque(s.slice(from, j));
        }
        if (c === '$') {
            // Unquoted, the field separator ends the word.
            const separator = /\$(?:IFS\b|\{IFS\b[^}]*\})/y;
            separator.lastIndex = i;
            const m = separator.exec(s);
            if (m) { i += m[0].length; return ' '; }
            return dollar(false);
        }
        if (c === '`') return backtick(false);
        if (c === '\\') {
            i += 2;
            if (next === undefined || next === '\n') return '';
            if (next === ' ' || next === '\t') return ESCAPED_SPACE;
            // Any other backslash stays: `C:\repo` is a path, and unescapeWord reads `ma\in`.
            return /["'\\;&|()<>]/.test(next) ? next : c + next;
        }
        if (c === '{') {
            const braces = /\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/y;
            braces.lastIndex = i;
            const m = braces.exec(s);
            if (m) {
                const alone = /^(?:$|[\s;&|()<>])/;
                const whole = alone.test(s[i - 1] || '') && alone.test(s[i + m[0].length] || '');
                if (!whole) out.lost += s.slice(Math.max(0, i - 8), i + m[0].length + 8).replace(/\s+/g, ' ') + '\n';
                i += m[0].length;
                // A whole word of plain items is those words. Any other expansion is not worked out.
                return whole && /,/.test(m[0]) && !/[$`]/.test(m[0]) ? m[0].slice(1, -1).replace(/["'\\]/g, '').replace(/,/g, ' ') : '$';
            }
        }
        i++;
        return c;
    };
    const word = () => {
        while (s[i] === ' ' || s[i] === '\t') i++;
        let text = '';
        while (i < s.length && !/[\s;&|()<>]/.test(s[i])) text += piece();
        return text;
    };

    /** Where the first line that is exactly `text` starts, at or after `at`, or -1. `<<-` drops leading tabs. */
    const lineFrom = (text, tabs, at) => {
        const key = (tabs ? '-' : '=') + s;
        let lines = lineStarts.get(key);
        if (!lines) {
            lineStarts.set(key, lines = new Map());
            let from = 0;
            for (const line of s.split('\n')) {
                const name = tabs ? line.replace(/^\t+/, '') : line;
                if (!lines.has(name)) lines.set(name, []);
                lines.get(name).push(from);
                from += line.length + 1;
            }
        }
        const starts = lines.get(text) || [];
        let low = 0;
        for (let high = starts.length; low < high;) {
            const mid = (low + high) >> 1;
            if (starts[mid] < at) low = mid + 1; else high = mid;
        }
        return low < starts.length ? starts[low] : -1;
    };
    /** The bodies of the heredocs opened on the line that ends at i. */
    const readHeredocs = () => {
        const open = heredocs;
        heredocs = [];
        for (const h of open) {
            const end = lineFrom(h.delimiter, h.tabs, i);
            // No end line: read on, so what follows is judged as commands.
            if (end < 0) continue;
            const body = s.slice(i, end);
            h.segment.stdin += body;
            const eol = s.indexOf('\n', end);
            i = eol < 0 ? s.length : eol + 1;
            if (!h.quoted && /\$[({]|`/.test(body)) inside(body, () => doubleQuoted(true));
        }
    };

    /** Commands up to `end`: `)`, a backtick, or null for all of the text. */
    function list(end) {
        let group = ++groups;
        let cur;
        // Where the commands joined by && and || that are being read started.
        let chain = out.length;
        // Whether && or || or | was read last, so that the command goes on after a newline.
        let joined = false;
        /** `a && b &` runs in a shell of its own, so a `cd` in it ends there. */
        const ownShell = () => {
            const own = { ...scope, parent: scope };
            const segs = out.slice(chain);
            if (segs.some((seg) => /^(?:fi|done|esac)\b/.test(seg.text))) return;
            const moved = new Set([own]);
            for (const seg of segs) {
                if (seg.scope === scope) { seg.scope = own; continue; }
                // Up to the outermost subshell in here. One in between may hold no command itself.
                for (let at = seg.scope; at && !moved.has(at); at = at.parent) {
                    moved.add(at);
                    if (at.parent === scope) at.parent = own;
                }
            }
        };
        // In a substitution, the `)` after a `case` pattern does not close it.
        let cases = 0;
        const caseStep = () => (/^\s*(?:(?:do|then|else|if|while|until|!)\s+)*case\s/.test(cur.text) ? 1 : /^\s*esac\b/.test(cur.text) ? -1 : 0);
        let braces = 0;
        const fresh = () => { current = cur = { text: '', wordAt: 0, group, scope, writes: [], reads: [], stdin: '', pipes: false, braced: braces > 0, lines: false }; };
        const flush = () => {
            if (end) cases += caseStep();
            cur.text = cur.text.trim();
            if (cur.text || cur.writes.length || cur.reads.length || cur.stdin) out.push(cur);
            fresh();
        };
        fresh();
        while (i < s.length) {
            const c = s[i];
            const next = s[i + 1];
            const atStart = cur.wordAt === cur.text.length;
            if (c === end && cases + caseStep() <= 0) { i++; flush(); return; }
            if (c === '\n') { i++; const goesOn = joined && !cur.text.trim(); const { length } = heredocs; if (length) readHeredocs(); if (!goesOn) group = ++groups; flush(); cur.group = group; if (!goesOn) chain = out.length; continue; }
            if (/\s/.test(c)) { i++; cur.text += ' '; cur.wordAt = cur.text.length; continue; }
            if (c === '#' && atStart) { while (i < s.length && s[i] !== '\n') i++; continue; }
            if (c === '<' || c === '>' || (c === '&' && next === '>')) {
                if (c !== '&' && next === '(') { i += 2; subshell(() => list(')')); cur.text += PROCESS_SUB; continue; }
                // A number, or {name}, touching the operator is a file descriptor.
                if (/^(?:\d+|\{\w+\})$/.test(cur.text.slice(cur.wordAt))) cur.text = cur.text.slice(0, cur.wordAt);
                cur.text += ' ';
                cur.wordAt = cur.text.length;
                const operator = /&>>?|<<<|<<-?|>>|>\||>&|<&|<>|>|</y;
                operator.lastIndex = i;
                const op = operator.exec(s)[0];
                i += op.length;
                if (op === '<<' || op === '<<-') {
                    while (s[i] === ' ' || s[i] === '\t') i++;
                    const from = i;
                    const name = unwrap(word());
                    const raw = s.slice(from, i);
                    // `<<\EOF` ends at EOF.
                    heredocs.push({ delimiter: /["']/.test(raw) ? name : unescapeWord(name), tabs: op === '<<-', quoted: /["'\\]/.test(raw), segment: cur });
                    continue;
                }
                const target = word();
                if (op === '<<<') cur.stdin += unwrap(target) + '\n';
                else if (op === '<') cur.reads.push(target);
                else if (op.includes('>') && !(op === '>&' && /^(?:\d+-?|-)$/.test(target)) && target !== '/dev/null') cur.writes.push(target);
                continue;
            }
            if (c === '|' || c === '&' || c === ';' || c === ')') {
                i++;
                if (c === '|' && next !== '|') { if (next === '&') i++; } else group = ++groups;
                const joins = c === '|' || (c === '&' && (next === '&' || s[i - 2] === '&'));
                cur.pipes = c === '|' && next !== '|';
                flush();
                if (c === '&' && !joins) ownShell();
                if (!joins) chain = out.length;
                joined = joins;
                continue;
            }
            joined = joined && !cur.text.trim() && c !== '(';
            if (c === '(') {
                i++;
                // `f()`: what the commands of a function print goes where its caller sends it.
                if (cur.text.trim() && /^\s*\)/.test(s.slice(i, i + 20))) out.functions = true;
                flush();
                subshell(() => list(')'));
                continue;
            }
            // `{` and `}` group commands only as words of their own.
            if (atStart && ((c === '{' && /\s/.test(next || ' ')) || c === '}')) {
                i++;
                group = ++groups;
                flush();
                braces = Math.max(0, braces + (c === '{' ? 1 : -1));
                cur.braced = braces > 0;
                continue;
            }
            cur.text += piece();
        }
        if (end) out.open = true;
        flush();
    }
    while (i < s.length) list(null);
    return out;
}

/** More folders than this for one command are not followed: each block can double them. */
const MAX_FOLDERS = 20;
/** How often a `cd` may be followed from a folder beyond the first one possible. */
const MAX_MOVES = 5000;

/**
 * The folders each command of a scan can run in. A `cd` counts for the rest of its own scope, and
 * not from inside a pipe. Inside an `if` or a loop it is taken to run. After the block, both the
 * folder it moved to and the one before it are possible. `crowded` says that some were left out, so
 * what follows cannot be judged.
 */
function folders(segs, cwd) {
    const states = new Map();
    const sizes = new Map();
    for (const seg of segs) sizes.set(seg.group, (sizes.get(seg.group) || 0) + 1);
    const of = (scope) => {
        const chain = [];
        while (scope && !states.has(scope)) { chain.push(scope); scope = scope.parent; }
        const from = scope ? states.get(scope) : { dirs: [cwd], before: null };
        for (const s of chain) states.set(s, { dirs: from.dirs, before: from.before, blocks: [], cds: new Map(), count: 0 });
        return chain.length ? states.get(chain[0]) : from;
    };
    const union = (lists) => [...new Set(lists.flat())];
    let crowded = false;
    let moves = 0;
    /** What the commands other than a `cd` or a test say, and which words were looked up in it. */
    let others = null;
    const named = new Map();
    const namedElsewhere = (word) => {
        if (others === null) others = segs.map((seg) => seg.text).filter((text) => !/^(?:\S+\s+)*?(?:cd|test|\[\[?)\s/.test(text)).join('\n');
        if (!named.has(word)) named.set(word, others.includes(word));
        return named.get(word);
    };
    /** A folder that is not there and that nothing else in the command names: the `cd` in this block did not happen. */
    const absent = (dir, block, state) => {
        const cd = state.cds.get(dir);
        return cd !== undefined && cd.at >= block.from && !/[$`*?]/.test(cd.word) && !namedElsewhere(cd.word) && !fs.existsSync(dir);
    };
    const seen = new Set();
    /** Follow the keywords that open this command. */
    const enter = (seg) => {
        const state = of(seg.scope);
        if (seen.has(seg)) return state;
        seen.add(seg);
        for (const word of seg.text.split(/\s+/)) {
            const block = state.blocks[state.blocks.length - 1];
            if (/^(?:if|while|until|for|case|select)$/.test(word)) state.blocks.push({ entry: state.dirs, ends: [], other: false, from: state.count });
            else if (block && /^(?:else|elif)$/.test(word)) {
                block.ends.push(state.dirs);
                block.other = word === 'else';
                state.dirs = block.entry;
            } else if (block && /^(?:fi|done|esac)$/.test(word)) {
                state.blocks.pop();
                const after = union([state.dirs, ...block.ends, ...(block.other ? [] : [block.entry])]);
                const real = after.slice(0, 2 * MAX_FOLDERS).filter((dir) => !absent(dir, block, state));
                state.dirs = (real.length ? real : after).slice(0, MAX_FOLDERS);
                if (after.length > 2 * MAX_FOLDERS || real.length > MAX_FOLDERS || (!real.length && after.length > MAX_FOLDERS)) crowded = true;
            } else if (!/^(?:then|do|!|time)$/.test(word)) break;
        }
        return state;
    };
    return {
        at: (seg) => enter(seg).dirs[0],
        all: (seg) => enter(seg).dirs,
        crowded: () => crowded,
        /** Follow `seg` if it is a `cd`, and say whether it was. */
        move: (seg) => {
            const state = enter(seg);
            moves += state.dirs.length - 1;
            if (moves > MAX_MOVES) { crowded = true; state.dirs = state.dirs.slice(0, 1); }
            const back = /(?:^|\s)cd\s+-$/.test(seg.text) && cdTarget(seg.text.replace(/-$/, '.'), '/') !== null;
            const to = back ? state.before : union(state.dirs.map((dir) => cdTarget(seg.text, dir)).filter(Boolean));
            if (!to || !to.length) return false;
            if (sizes.get(seg.group) === 1) {
                const cd = { word: seg.text.split(/\s+/).pop(), at: state.count++ };
                for (const dir of to) state.cds.set(dir, cd);
                state.before = state.dirs;
                state.dirs = to;
            }
            return true;
        },
    };
}

const unwrap = (tok) => tok.split(ESCAPED_SPACE).join(' ');

/**
 * Prefixes that NAME the home directory without being a directory called that.
 *
 * `path.resolve` has no notion of any of them, so `~/Downloads/code/product`
 * resolved against a cwd inside the home repo lands at
 * `<home-repo>/~/Downloads/code/product` -- which `isInside` then reports as
 * INSIDE the home repo. The guard allowed it. `[measured 2026-09-05]` against
 * this hook, with controls: the absolute and relative spellings of the same
 * command both blocked, and `cd ~/Downloads/code/product && git commit` and
 * `git -C ~/Downloads/code/product commit` were both permitted.
 *
 * This is the 2026-09-02 backslash defect arriving through a different
 * character, and the comment above `stripArgumentText` describes its shape
 * exactly: a path collapses to something shorter, and the shorter thing
 * resolves under the home repo. There it failed in both directions; here it
 * fails only OPEN, which is worse, because a fail-closed guard announces
 * itself the first time it is wrong and this one does not.
 *
 * Anchored at the start, because none of these mean home anywhere else. The
 * bare form (`~`, `$HOME`) must be the WHOLE token or be followed by a
 * separator, or `~foo` (another user's home, which is not ours to expand) and
 * `$HOMEBREW` would be rewritten into paths nobody typed.
 */
const HOME_PREFIXES = [
    /^~(?=$|[/\\])/,
    /^\$HOME(?=$|[/\\])/,
    /^%USERPROFILE%/i,
    /^\$env:USERPROFILE/i,
];

/** Replace a leading home-naming prefix with the real home directory. */
function expandHome(raw) {
    for (const re of HOME_PREFIXES) {
        if (re.test(raw)) return os.homedir() + raw.replace(re, '');
    }
    return raw;
}

/**
 * Git Bash spells drive C as `/c`. `path.resolve` on win32 reads `/c/Users/me`
 * as ROOT-RELATIVE on the base path's drive, so it produces `C:\c\Users\me`.
 * `[measured 2026-09-13]` plugin 8.168.0: `cd /c/Users/<u>/<home-repo> && ...
 * && git merge` was BLOCKED from the coordinator's own home repo, with a
 * message naming `C:\c\Users\...`, while the `~/` spelling of the same command
 * was allowed. Third arrival of the backslash and `~` defect family: a path
 * the shell understands, which Node resolves to a different directory.
 *
 * win32 only. On POSIX `/c/x` is an ordinary absolute path and must stay one.
 * A single letter followed by `/` or the end of the token, so `/cache` and
 * `/tmp` are untouched.
 */
const MSYS_DRIVE = /^\/([A-Za-z])(?=$|\/)/;
function msysDrive(raw) {
    if (process.platform !== 'win32') return raw;
    return raw.replace(MSYS_DRIVE, (_, d) => `${d.toUpperCase()}:/`);
}

/** Every spelling this guard translates into a path Node resolves the same way the shell does. */
const nativePath = (raw) => msysDrive(expandHome(raw));

/**
 * Unwrap, translate, then resolve. Every path this guard derives from a
 * command string goes through here, so a new prefix is handled at one site
 * rather than at the six that previously called `path.resolve` directly.
 */
const resolveArg = (base, raw) => path.resolve(base, nativePath(unwrap(raw)));

/**
 * Commands that run the command after them unchanged, with the options that
 * take a separate value. `env` applies assignments first; the others change
 * priority, timing, the user or the lookup, never which git subcommand runs.
 */
const WRAPPERS = new Map([
    ['env', new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string'])],
    ['command', new Set()],
    ['exec', new Set(['-a'])],
    ['time', new Set(['-f', '--format', '-o', '--output'])],
    ['nice', new Set(['-n', '--adjustment'])],
    ['nohup', new Set()],
    ['sudo', new Set(['-u', '--user', '-g', '--group', '-C', '--close-from', '-D', '--chdir', '-h', '--host',
        '-p', '--prompt', '-r', '--role', '-t', '--type', '-U', '--other-user', '-T', '--command-timeout'])],
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// String.match, not RegExp.exec: validate.js reads `.exec(` in a hook as a child_process spawn site.
const commandName = (tok) => ((tok || '').match(/^(?:.*[/\\])?([^/\\]+?)(?:\.(?:exe|cmd|bat))?$/) || [])[1]?.toLowerCase() || '';

/** The index of the first word that is neither an assignment nor a wrapper or its options. */
function skipWrappers(toks, i = 0) {
    for (;;) {
        // Leading environment assignments: FOO=bar git commit
        while (i < toks.length && ASSIGNMENT.test(toks[i])) i++;
        const valued = WRAPPERS.get(commandName(toks[i]));
        if (!valued) return i;
        i++;
        while (i < toks.length && toks[i].startsWith('-')) {
            const t = toks[i++];
            if (t === '--') break;
            if (valued.has(t)) i++;
        }
    }
}

/** A shell's backslash escape outside quotes: `pu\sh` runs as `push`. */
const unescapeWord = (tok) => tok.replace(/\\(.)/g, '$1');

/** Programs that hand the text after their -c to a shell. */
const STRING_RUNNERS = /^(?:flock|script|su|runuser|npm|npx)$/;
const NPM_VALUED = /^(?:-p|--package|-w|--workspace|--prefix|--registry|--cache|--userconfig|--loglevel)$/;

/** Where npm or npx, at `k`, takes a command string, or -1. After the name of a tool, `-c` is that tool's.
 *  `tried` keeps the words an earlier call read in vain: reading on from one again ends the same way. */
function npmCall(toks, k, tried) {
    let i = k + 1;
    for (let sub = commandName(toks[k]) === 'npm'; i < toks.length && toks[i] !== '--'; i++) {
        const at = sub ? -i : i;
        if (tried.has(at)) return -1;
        tried.add(at);
        if (/^(?:-c$|--call(?:=|$))/.test(toks[i])) return i;
        if (NPM_VALUED.test(toks[i])) i++;
        else if (!toks[i].startsWith('-')) {
            if (!sub || !/^(?:exec|x)$/.test(toks[i])) return -1;
            sub = false;
        }
    }
    return -1;
}

/** The string a shell in this command runs with -c, or null. The shell may be started by
 *  another command, as in `find -exec sh -c` or `timeout 60 bash -c`, so any word counts. */
function shellCommandString(toks) {
    const RUNNER_FLAG = /^(?:-[A-Za-z]*c|--command|--call)$/;
    const RUNNER_GLUED = /^--(?:command|call)=/;
    let noRunnerFlag = false;
    let starts = null;
    const tried = new Set();
    for (let k = 0; k < toks.length; k++) {
        const name = commandName(toks[k]);
        if (STRING_RUNNERS.test(name)) {
            let at = -1;
            if (/^np[mx]$/.test(name)) at = npmCall(toks, k, tried);
            // `python script -c x`: a file of that name is no runner.
            else if (!noRunnerFlag && (name !== 'script' || (starts = starts || commandStarts(toks)).includes(k))) {
                at = toks.findIndex((t, i) => i > k && (RUNNER_FLAG.test(t) || RUNNER_GLUED.test(t)));
                noRunnerFlag = at < 0;
            }
            if (at < 0) continue;
            return unescapeWord(RUNNER_GLUED.test(toks[at]) ? unwrap(toks[at].slice(toks[at].indexOf('=') + 1))
                : toks.slice(at + 1).map(unwrap).join(' '));
        }
        const flag = /^(?:ba|z|da|k)?sh$/.test(name) ? /^-[A-Za-z]*c[A-Za-z]*$/
            : /^(?:pwsh|powershell)$/.test(name) ? /^[-/]c(?:o(?:m(?:m(?:a(?:nd?)?)?)?)?)?$/i
                : name === 'cmd' ? /^\/{1,2}[ck]$/i : null;
        if (!flag) continue;
        // These take options with values first, so the flag may come after a plain word.
        const plainWords = /^(?:pwsh|powershell)$/.test(name);
        for (let i = k + 1; i < toks.length && (plainWords || /^[-/]/.test(toks[i])); i++) {
            if (flag.test(toks[i])) return unescapeWord(toks.slice(i + 1).map(unwrap).join(' '));
        }
        if (plainWords) return null;
    }
    return null;
}

function parseGitSegment(segment, cwd) {
    const toks = segment.split(/\s+/).filter(Boolean);
    // Wrappers and shell control words are open-ended. Quoted argument spaces
    // remain opaque, so an echo of a quoted command is still one argument.
    let i = toks.findIndex((t) => commandName(t) === 'git' || commandName(unescapeWord(t)) === 'git');
    if (i < 0) return null;
    let envCount = i;
    i++;

    /** Where `env -C` starts it. */
    const start = () => {
        let at = cwd;
        for (let j = 0; j < envCount; j++) {
            if (commandName(toks[j]) !== 'env') continue;
            for (j++; j < envCount && (toks[j].startsWith('-') || ASSIGNMENT.test(toks[j])); j++) {
                const glued = toks[j].match(/^--chdir=(.+)$/);
                if (glued) at = resolveArg(at, glued[1]);
                else if (/^(?:-C|--chdir)$/.test(toks[j]) && toks[j + 1]) at = resolveArg(at, toks[++j]);
                else if (/^(?:-u|--unset)$/.test(toks[j])) j++;
            }
        }
        return at;
    };
    // The options that move it, in order. Worked out once, at the end.
    let moves = [];
    // Global options other than -C, kept so closedRunPush can refuse any that
    // could send a push somewhere its arguments do not name (-c url.*.insteadOf).
    let globals = [];
    // The -c values, so an alias defined on the command line can be expanded.
    let configs = [];
    for (; i < toks.length; i++) {
        const t = toks[i];
        // `sudo -u git git push`: the first git was a value, not the command.
        // An option is not one, whatever its path ends in.
        if (!t.startsWith('-') && commandName(t) === 'git') { envCount = i; moves = []; globals = []; configs = []; continue; }
        if (t === '-C') { moves.push(['dir', toks[++i]]); continue; }
        if (t.startsWith('--work-tree=')) { globals.push(t); moves.push(['dir', t.slice(12)]); continue; }
        if (t === '--work-tree') { globals.push(t); moves.push(['dir', toks[++i]]); continue; }
        if (t.startsWith('--git-dir=')) { moves.push(['gitDir', t.slice(10)]); continue; }
        if (t === '--git-dir') { moves.push(['gitDir', toks[++i]]); continue; }
        if (t === '-c') { globals.push(t); const v = toks[++i]; if (v) configs.push(unwrap(v)); continue; }
        if (t === '--config-env') { globals.push(t); const v = toks[++i]; if (v) globals.push(unwrap(v)); continue; }
        if (t === '--exec-path' || t === '--namespace' || t === '--attr-source') { globals.push(t); i++; continue; }
        if (t.startsWith('-')) { globals.push(t); continue; }   // any other global flag
        // First non-flag word is the subcommand.
        let dir = start();
        let gitDir = null;
        for (const [kind, v] of moves) {
            if (!v) continue;
            if (kind === 'dir') dir = resolveArg(dir, v); else gitDir = resolveArg(dir, v);
        }
        return { sub: unescapeWord(t).toLowerCase(), dir, gitDir, envCount, globals, configs,
            env: toks.slice(0, envCount).map(unwrap), args: toks.slice(i + 1).map(unwrap) };
    }
    return null;
}

// ===========================================================================
// THE ONE PRODUCT WRITE THE COORDINATOR MAKES: pushing a closed worker's branch.
// Added 2026-10-25. docs/decisions.md, "the Brain pushes a closed worker's branch".
//
// `[measured 2026-10-25]` worker v-li-caption-614b gated vistek 10d8e2c5 green
// and stopped unpushed. A headless builder may not push (worker-authority.js:
// "git push belongs to the Brain"), and this rail refused the Brain the same
// push, so no queued product task could land. The broker the worker authority
// names has to be able to broker.
//
// The exemption is as narrow as the handoff: a `git push` whose effective
// directory is the worktree of an unattended-worker ledger record, where the
// NEWEST record for that worktree is `closed` (its run has ended, so no worker
// is still writing there), with exactly `origin` and that record's branch as
// arguments. No force of any spelling (a `+` refspec, --force*, --mirror,
// --all, --tags, --delete), no `-c`, --git-dir, --work-tree or leading env
// assignment that could send the push somewhere its arguments do not name, and
// no other refspec. Every other product write still blocks. `gh pr create` and
// `node merge-lock.js` were never in this rail's scope: it parses `git`.
//
// The ledger is read only after a push has already been judged foreign, so the
// quiet path does not pay for it. Any failure to read it means no exemption,
// and the block stands: this is the one place in the file that fails CLOSED,
// because failing open here would turn a read error into a product push.
// ===========================================================================

const PUSH_FLAGS_OK = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--porcelain',
    '--dry-run', '--progress', '--no-progress']);

/** The ledger unattended-worker.js writes. Same default it uses. */
const ledgerPath = () => path.join(configDir(), 'autodev', 'unattended-workers.json');

/** The closed ledger record whose branch this push sends, or null. Never throws. */
function closedRunPush(g) {
    try {
        if (g.sub !== 'push' || g.gitDir || g.envCount || g.globals.length) return null;
        const positional = [];
        for (let i = 0; i < g.args.length; i++) {
            const a = g.args[i];
            if (/^\d*[<>]/.test(a)) { if (/^\d*[<>]+$/.test(a)) i++; continue; }
            if (a.startsWith('-')) { if (!PUSH_FLAGS_OK.has(a)) return null; continue; }
            positional.push(a);
        }
        if (positional.length !== 2 || positional[0] !== 'origin') return null;
        const ledger = JSON.parse(fs.readFileSync(ledgerPath(), 'utf8'));
        if (!ledger || !Array.isArray(ledger.records)) return null;
        // Records are appended, so the last one naming a worktree is the current
        // claim on it. A reused slug with a live run behind it is not closed.
        const named = ledger.records.filter((r) => r && typeof r.worktree === 'string' && path.isAbsolute(r.worktree)
            && typeof r.branch === 'string' && isInside(r.worktree, g.dir));
        const rec = named[named.length - 1];
        // enqueue names every branch claude/<slug>: a record naming a default
        // branch was not written by it, and never licenses a push to one.
        if (!rec || rec.state !== 'closed' || !/^claude\/[a-z0-9][a-z0-9-]*$/.test(rec.branch)) return null;
        const b = rec.branch;
        const spellings = [b, `refs/heads/${b}`, `${b}:${b}`, `refs/heads/${b}:refs/heads/${b}`];
        return spellings.includes(positional[1]) ? rec : null;
    } catch {
        return null;
    }
}

/**
 * The directory a `cd` segment moves to, or null if the segment is not a cd.
 *
 * Tracked for the same reason as `-C`, and it matters more: `cd <repo> && git
 * commit` is the ordinary idiom, and the incident this hook exists for was
 * itself a shell chain. A guard that reads only the payload's cwd is defeated
 * by the first `&&`, which would be fixing the path in front of it rather than
 * the event.
 *
 * `cd -` returns null deliberately: OLDPWD is not knowable from here, and
 * guessing would be worse than declining. `pushd`/`popd` are the same case and
 * are not tracked either. Both leave the running directory where it was, so the
 * guard stays at its last known-good answer rather than inventing one.
 */
function cdTarget(segment, cwd) {
    const toks = segment.split(/\s+/).filter(Boolean);
    let i = 0;
    // Only what runs `cd` in this shell. `env cd` changes the folder of a child.
    while (i < toks.length && (ASSIGNMENT.test(toks[i]) || SHELL_KEYWORDS.has(toks[i]) || /^(?:builtin|command|time|-p|--)$/.test(toks[i]))) i++;
    if (toks[i] !== 'cd') return null;
    const args = toks.slice(i + 1).filter((t) => !t.startsWith('-'));
    if (!args.length) return toks.includes('-') ? null : os.homedir();
    return resolveArg(cwd, args[0]);
}

/** True when `child` is `root` or lives under it. Case-insensitive on win32. */
function isInside(root, child) {
    let rel = path.relative(path.resolve(root), path.resolve(child));
    if (process.platform === 'win32') rel = rel.toLowerCase();
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// ===========================================================================
// THE THIRD GUARD IN THIS FILE: raw merges, opt-in. Added 2026-10-02.
//
// The merge bar is one gate on the frozen candidate, merged by
// scripts/merge-lock.js under a per-repo lock that refuses a moved base and
// reads the merged tree back. A raw `gh pr merge` skips all of that. This rule
// is INERT unless <home>/.claude/autodev/merge-lock.enforce exists, and the
// marker is read only when the command text holds both `gh` and `merge`, so
// the quiet path costs two regex tests. Armed, it blocks (exit 2) a segment that
// runs `gh pr merge`, or `gh api` with a PUT to a `pulls/<n>/merge` path.
// merge-lock.js spawns gh itself, with no shell, so this hook never sees it.
// ===========================================================================

const MERGE_MARKER_PARTS = ['.claude', 'autodev', 'merge-lock.enforce'];

// gh options that take a value. A value is never the subcommand or the endpoint:
// `gh api --input x/pulls/1/merge -X PUT repos/o/n/actions/permissions` is not a merge.
const GH_VALUE_OPTS = new Set(['-R', '--repo', '--hostname']);
const API_VALUE_OPTS = new Set(['-X', '--method', '-H', '--header', '-f', '--raw-field', '-F', '--field',
    '--input', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache', '--hostname', '-R', '--repo']);

/** The first segment that merges a PR through gh, as a short label, or null. */
function rawMergeSegment(segments, depth = 0) {
    if (depth > 8) return 'gh pr merge';
    for (const seg of segments) {
        const toks = seg.split(/\s+/).filter(Boolean).map((t) => unwrap(t).replace(/["']/g, ''));
        const first = commandStart(toks, 0);
        const name = commandName(toks[first]);
        // `echo bash -c "gh pr merge 5"` only prints it.
        const inner = PLAIN_DASHES.test(name) ? null : name === 'eval' ? toks.slice(first + 1).join(' ')
            : shellCommandString(seg.split(/\s+/).filter(Boolean));
        const nested = inner && /merge/.test(inner) && rawMergeSegment(scanCommand(inner).map((s) => s.text), depth + 1);
        if (nested) return nested;
        // `xargs gh pr merge` and `flock <file> gh pr merge` run it too. `xargs echo gh pr merge` does not.
        const later = /^(?:xargs|flock|npx|watch)$/.test(name) ? toks.findIndex((t, k) => k > first && (commandName(t) === 'gh' || PLAIN_DASHES.test(commandName(t)))) : -1;
        const i = commandStarts(toks).concat(later < 0 ? [] : later).find((k) => commandName(toks[k]) === 'gh');
        if (i === undefined) continue;
        const rest = toks.slice(i + 1);
        // The subcommand words, skipping gh's own options and their values.
        const words = [];
        let k = 0;
        for (; k < rest.length && words.length < 2; k++) {
            if (GH_VALUE_OPTS.has(rest[k])) { k++; continue; }
            if (rest[k].startsWith('-')) continue;
            words.push(rest[k]);
        }
        if (words[0] === 'pr' && words[1] === 'merge') {
            // Help and cancelling auto-merge do not merge anything.
            if (rest.some((t) => t === '--help' || t === '-h' || t === '--disable-auto')) continue;
            return 'gh pr merge';
        }
        if (words[0] !== 'api') continue;
        let method = null;
        let endpoint = null;
        for (let j = rest.indexOf('api') + 1; j < rest.length; j++) {
            const t = rest[j];
            if (t === '-X' || t === '--method') { method = rest[j + 1] || ''; j++; continue; }
            if (API_VALUE_OPTS.has(t)) { j++; continue; }
            const glued = t.match(/^(?:-X|--method=)(.+)$/);
            if (glued) { method = glued[1]; continue; }
            if (t.startsWith('-')) continue;
            if (endpoint === null) endpoint = t;
        }
        if (!method || !/^put$/i.test(method) || !endpoint) continue;
        const ep = endpoint.replace(/^https?:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
        if (/(?:^|\/)pulls\/[^/]+\/merge\/?$/.test(ep)) return 'gh api -X PUT .../pulls/<n>/merge';
    }
    return null;
}

// ===========================================================================
// THE FOURTH GUARD IN THIS FILE: a subagent never pushes a default branch.
// Added 2026-10-28, from a colleague's as-built redline (Δ9) that denies every
// subagent push while a mission runs.
//
// `[measured 2026-10-28]` over 30 days, 618 subagent transcripts ran 80 `git
// push` calls: 61 to claude/*, 18 to other feature branches, 1 bare, 0 to main
// or master. The redline as written would have refused all 80, so this keeps
// only the hazard: a push that updates main or master. On a product repo that
// push is a production deploy, and main moves only by PR through merge-lock.js.
//
// Every session, role file or not, because a dispatched subagent is not the
// coordinator (isSubagent above) and the role check exempts it. The main
// thread is not touched: deploy-identity names repos where a required merge
// commit is made locally. A refspec's destination decides, after `+` and
// `refs/heads/`; `HEAD` and a push with no refspec resolve to the current
// branch, read with one `git symbolic-ref` only on that path. --all, --mirror
// and --branches push main too. An unresolved destination fails closed.
// ===========================================================================

const DEFAULT_BRANCHES = new Set(['main', 'master']);
const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

/** The branch `dir` has checked out, or null. Never throws. */
const currentBranch = (dir) => askGit(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);

const answers = new Map();
/** What git prints for `args` in `dir`, or null. One process per question. */
function askGit(dir, args) {
    const key = [dir, ...args].join('\n');
    if (!answers.has(key)) {
        let answer = null;
        try {
            // trusted-git.js, never `git` by bare name: this hook's cwd is the
            // session's folder, which is untrusted.
            const r = require(path.join(__dirname, '..', 'scripts', 'trusted-git.js'))
                .spawnGit(dir, args, { encoding: 'utf8', timeout: 3000, maxBuffer: 1 << 25 });
            if (r.status === 0) answer = r.stdout.trim() || null;
        } catch { /* unknown */ }
        answers.set(key, answer);
    }
    return answers.get(key);
}

/** Whether git knows a branch of this name, here or on a remote. One process for all names. */
const branchNames = new Map();
function knowsBranch(dir, name) {
    const root = workTree(dir);
    if (!branchNames.has(root)) {
        const refs = askGit(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']) || '';
        branchNames.set(root, new Set(refs.split(/\r?\n/).map((r) => r.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, ''))));
    }
    return branchNames.get(root).has(name);
}

/** The work tree `dir` belongs to, by its .git entry, or `dir`. */
function workTree(dir) {
    for (let d = path.resolve(dir); ; d = path.dirname(d)) {
        if (fs.existsSync(path.join(d, '.git'))) return process.platform === 'win32' ? d.toLowerCase() : d;
        if (d === path.dirname(d)) return path.resolve(dir);
    }
}

/** More branches than this are not followed: what is left out counts as unknown. */
const MAX_BRANCHES = 200;

/**
 * The branches HEAD can name after the git commands seen so far. `git checkout main && git push`
 * pushes main, whatever is checked out when the hook runs. `names` holds every possible branch,
 * and null for one that cannot be read. Nothing is asked of git until a push needs the answer.
 */
function headTracker(valuesOf) {
    const trees = new Map();
    const once = (f) => { let v; return () => (v === undefined ? (v = f()) : v); };
    const stateOf = (dir) => {
        const root = workTree(dir);
        if (!trees.has(root)) {
            trees.set(root, { names: once(() => [currentBranch(dir)]), before: once(() => [askGit(dir, ['rev-parse', '--abbrev-ref', '@{-1}'])]) });
        }
        return [root, trees.get(root)];
    };
    const short = (name) => name.replace(/^refs\/heads\//, '');
    const VALUED = { checkout: /^--(?:conflict|pathspec-from-file)$/, switch: /^--conflict$/, rebase: /^(?:--onto|-s|--strategy|-X|--strategy-option|-x|--exec|--whitespace|-C)$/ };
    // Set when the config now says where a push with no refspec goes.
    let redirected = false;
    return {
        names: (dir) => stateOf(dir)[1].names(),
        redirected: () => redirected,
        see: (g) => {
            if (g.sub === 'config') {
                const at = g.args.findIndex((a) => /^(?:remote\..+\.(?:push|mirror)|push\.default|branch\..+\.(?:merge|remote|pushremote))$/i.test(a));
                const value = g.args[at + 1];
                // A branch that tracks its own name on origin goes where it went before.
                const own = (g.args[at] || '').match(/^branch\.(.+)\.(merge|remote|pushremote)$/i);
                const plain = own ? value === (/^merge$/i.test(own[2]) ? `refs/heads/${own[1]}` : 'origin')
                    : /^push\.default$/i.test(g.args[at]) && /^(?:current|simple|nothing)$/.test(value);
                if (at >= 0 && value && !plain) redirected = true;
                return;
            }
            if (!/^(?:checkout|switch|branch|symbolic-ref|rebase)$/.test(g.sub)) return;
            const plain = [];
            let made = null;       // the value of -b, -B, -c, -C or --orphan
            let forced = false;
            let track = false;
            let rename = false;
            let paths = false;
            for (let i = 0; i < g.args.length; i++) {
                const a = g.args[i];
                if (a === '--') { paths = i < g.args.length - 1; break; }
                if (VALUED[g.sub] && VALUED[g.sub].test(a)) { i++; continue; }
                // `-B main`, `-Bmain`, `--force-create=main` and any shorter form git accepts.
                const maker = /^(?:checkout|switch)$/.test(g.sub)
                    && (a.match(/^-[a-zA-Z]*?([bBcC])(.*)$/) || a.match(/^--(or[a-z]*|cr[a-z]*|force-c[a-z]*)(?:=(.*))?$/));
                if (maker) {
                    forced = /^(?:[BC]|force)/.test(maker[1]);
                    made = maker[2] || g.args[++i] || null;
                    continue;
                }
                if (/^(?:-t|--track(?:=.*)?)$/.test(a)) track = true;
                if (g.sub === 'branch' && /^(?:-[a-zA-Z]*[mM]|--move)$/.test(a)) rename = true;
                if (a.startsWith('-') && a !== '-') continue;
                plain.push(a);
            }
            const [root, state] = stateOf(g.dir);
            const go = (names) => trees.set(root, { names: once(names), before: state.names });
            /** Every value a branch word can have. An expansion with no known value is null. */
            const read = (word) => valuesOf(word).map((v) => (/[$`*?]/.test(v) ? null : short(unescapeWord(v))));
            // `-b` fails on a branch that exists, so a name it cannot read is still not main.
            if (made !== null) return go(() => read(made).map((n) => (n === null && !forced ? '(new branch)' : n)));
            if (g.sub === 'symbolic-ref') { if (plain[0] === 'HEAD' && plain[1]) go(() => read(plain[1])); return; }
            if (g.sub === 'branch') {
                if (!rename || !plain.length) return;
                const to = plain[plain.length - 1];
                return go(() => (plain.length === 1 || state.names().includes(short(plain[0])) ? read(to) : state.names()));
            }
            if (g.sub === 'rebase') { if (plain.length === 2) go(() => read(plain[1])); return; }
            // `git checkout <tree> <path>` restores files.
            if (paths || plain.length !== 1) return;
            const [name] = plain;
            if (name === '-' || name === '@{-1}') return go(state.before);
            if (track) return go(() => read(name.replace(/^[^/]*\//, '')));
            if (g.sub === 'switch') return go(() => read(name));
            // One word after checkout is a branch or a file. When git knows no such branch, HEAD may not have moved.
            go(() => {
                const words = read(name);
                const moves = (n) => n === null || DEFAULT_BRANCHES.has(n) || knowsBranch(g.dir, n);
                const all = [...new Set(words.every(moves) ? words : words.concat(state.names()))];
                return all.length > MAX_BRANCHES ? all.slice(0, MAX_BRANCHES).concat(null) : all;
            });
        },
    };
}

/** What a parsed `git push` sends to a default branch, as a short label, or null. */
function defaultBranchPush(g, heads) {
    const positional = [];
    let repoOption = false;
    let options = true;
    let tags = false;
    for (let i = 0; i < g.args.length; i++) {
        const a = g.args[i];
        if (options && a === '--') { options = false; continue; }
        if (!options) { positional.push(a); continue; }
        // git accepts a shortened option: --al, --mir.
        if (/^--(?:all?|m[a-z]*|b[a-z]*)$/.test(a)) return a;
        if (a === '--tags') { tags = true; continue; }
        if (/^--repo?(?:=|$)/.test(a)) {
            const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : g.args[++i];
            if (!value || value.startsWith('-')) return 'an unknown destination (missing --repo value)';
            repoOption = true;
            continue;
        }
        if (PUSH_VALUE_OPTS.has(a)) { i++; continue; }
        if (a.startsWith('-')) continue;
        // A ref name holds no backslash, so one here is a shell escape: `ma\in` is main.
        positional.push(unescapeWord(a));
    }
    // --repo already supplied the remote: the first positional is a refspec.
    const refspecs = positional.slice(repoOption ? 0 : 1);
    // Of the branches HEAD can name, the one that decides: a default branch, then an unknown one.
    const branchOf = (name) => {
        if (name !== 'HEAD' && name !== '@') return name;
        const names = heads.names(g.dir);
        return names.find((n) => DEFAULT_BRANCHES.has(n)) || (names.includes(null) ? null : names[0]);
    };
    for (const r of refspecs) {
        const dst = branchOf((r.includes(':') ? r.slice(r.indexOf(':') + 1) : r).replace(/^\+/, '').replace(/^(?:refs\/)?heads\//, ''));
        if (!dst) return 'an unknown destination (matching refspec or unresolved HEAD)';
        // A pattern can update any matching default branch. Keep feature-only
        // patterns and explicitly qualified tags working.
        if (dst.includes('*')) {
            const pattern = new RegExp('^' + dst.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*') + '$');
            if ([...DEFAULT_BRANCHES].some((b) => pattern.test(b) || pattern.test(`refs/heads/${b}`))) return `main/master (refspec ${r})`;
        }
        if (DEFAULT_BRANCHES.has(dst)) return r === dst ? dst : `${dst} (refspec ${r})`;
    }
    if (refspecs.length) return null;
    if (heads.redirected()) return 'an unknown destination (the push target is set by git config)';
    if (tags) return null; // --tags alone does not send the current branch.
    const head = branchOf('HEAD');
    if (!head) return 'an unknown destination (current branch unreadable)';
    return DEFAULT_BRANCHES.has(head) ? `${head} (the branch checked out in ${g.dir})` : null;
}

const CURRENT_BRANCH = /\$\(\s*git (?:branch --show-current|(?:rev-parse --abbrev-ref|symbolic-ref --short) HEAD)\s*\)/g;
const PUSH_WORD = /\bpush\b|\bsend-pack\b/;
const SHELL = /^(?:(?:ba|z|da|k)?sh|pwsh|powershell|cmd)$/;
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', 'coproc']);
// Commands that run the rest of their words, with the options of theirs that take a value.
const LAUNCHERS = new Map([
    ['timeout', ['-s', '--signal', '-k', '--kill-after']], ['gtimeout', ['-s', '--signal', '-k', '--kill-after']],
    ['setsid', []], ['stdbuf', ['-i', '-o', '-e']], ['ionice', ['-c', '-n', '-p']], ['doas', ['-u', '-C']],
    ['winpty', []], ['unbuffer', []], ['caffeinate', ['-t', '-w']], ['chronic', []],
]);
// Variables named after a tool whose own `push` is not git's.
const OTHER_PUSHERS = /docker|podman|adb|helm|oras|skopeo|crane|npm|yarn|dotnet|nuget|fly|heroku|firebase/i;
// Commands whose `--` only ends their own options. After any other, a command may follow.
const PLAIN_DASHES = /^(?:git|gh|printf|echo|e?grep|fgrep|rg|sed|awk|cat|ls|cp|mv|rm|mkdir|rmdir|touch|head|tail|sort|test|cd|set|node|basename|dirname)$/;
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// Commands that read or label a file and leave no copy of it under another name.
const NO_COPY = new Set(['cat', 'chmod', 'rm', 'ls', 'wc', 'head', 'tail', 'grep', 'gh', 'git', 'test', '[', '[[', 'echo', 'printf']);

/** Where the command word is, from `i` on, past keywords, wrappers and launchers. */
function commandStart(toks, i) {
    for (;;) {
        i = skipWrappers(toks, i);
        if (SHELL_KEYWORDS.has(toks[i])) { i++; continue; }
        const valued = LAUNCHERS.get(commandName(toks[i]));
        if (!valued) return i;
        for (i++; i < toks.length && (toks[i].startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(toks[i])); i++) {
            if (valued.includes(toks[i])) i++;
        }
    }
}

/** Every place in these words where a command starts: the first, and each one `find` runs. */
function commandStarts(toks) {
    const starts = [commandStart(toks, 0)];
    const name = commandName(toks[starts[0]]);
    if (name === 'find') {
        toks.forEach((t, k) => { if (FIND_RUNS.has(t)) starts.push(commandStart(toks, k + 1)); });
    } else if (!PLAIN_DASHES.test(name) && toks.indexOf('--') > starts[0]) {
        // `doppler run -- <command>`
        starts.push(commandStart(toks, toks.indexOf('--') + 1));
    }
    return starts.filter((k) => k < toks.length);
}

/** Whether the next word of `seg` is the command: only assignments, keywords and wrappers come before it. */
function startsCommand(seg) {
    // A command that has its word keeps it, so a long text is split only until then.
    if (seg.named || /\S/.test(seg.text.slice(-1))) return false;
    const toks = seg.text.split(/\s+/).filter(Boolean);
    seg.named = commandStart(toks, 0) < toks.length;
    return !seg.named;
}

/** Whether this command is itself a git push. It is judged where it stands, and what it prints is no script. */
function isGitPush(seg) {
    const toks = seg.text.split(/\s+/).filter(Boolean);
    const at = commandStart(toks, 0);
    if (commandName(toks[at]) !== 'git') return false;
    const g = parseGitSegment(toks.slice(at).join(' '), '/');
    return !!g && g.sub === 'push';
}

/** Whether `text` can be a git push that is read later: git, or an expansion or '%s' that may be git, a few
 *  words before `push`. `list.push(x)` and "then push it" are not. */
const writesPush = (text) => {
    let git = -Infinity;
    return unescapeWord(unwrap(text)).replace(/["',\[\]()]/g, ' ').replace(/\.push\b/g, '').split(/\s+/).some((word, i) => {
        if (i - git <= 13 && /^(?:push|send-pack)\b/.test(word)) return true;
        if (/\bgit\b|[$`]|%s/.test(word)) git = i;
        return false;
    });
};
/** Characters written as hex or octal, which 'printf' and $'...' turn into text. */
const decodeEscapes = (text) => (!text.includes('\\') ? text
    : text.replace(/\\(?:(?:x|u0{0,6})([0-9a-f]{1,2})|0?([0-7]{3}))/gi, (_, x, o) => String.fromCharCode(parseInt(x || o, x ? 16 : 8))));
const saysPush = (text) => {
    const plain = unescapeWord(unwrap(text)).replace(/["']/g, '');
    if (PUSH_WORD.test(plain)) return true;
    // cmd drops a caret inside a word, PowerShell a backtick.
    if (/[\^`]/.test(plain) && PUSH_WORD.test(plain.replace(/[\^`]/g, ''))) return true;
    return text.includes('\\') && PUSH_WORD.test(decodeEscapes(unwrap(text)).replace(/["']/g, ''));
};

// ---------------------------------------------------------------------------
// WHICH SHELLS CAN BE RUNNING A PUSH. Added 2026-12-31.
//
// [measured 2026-12-22] 145 of 153 refusals in 30 days were a shell, a pipe and
// the WORD push somewhere in one command: a script's list.push(x) beside
// pwsh -File check.ps1 | tail. Now a shell that names its script file is let
// through when each push in the command is one of the few harmless kinds in
// strayPush. Any other mention, a new spelling included, is refused as before.
// Add a kind only for a mention that cannot reach the script.
// ---------------------------------------------------------------------------
/** Commands that only read or print the words they are given. */
const READERS = /^(?:e?grep|fgrep|rg|findstr|select-string|sls|cat|get-content|gc|ls|wc|head|tail|echo|printf|write-output|write-host|measure-object|sort|uniq|cut)$/i;
const wordsOf = (text) => text.split(/\s+/).filter(Boolean);
/** Whether a redirect to `target` leaves a file. */
const keeps = (target) => !/^\/dev\/(?:null|stdout|stderr)$/.test(target);
/** Whether this command only reads or prints, and to nothing but its output. */
function onlyReads(seg) {
    const toks = wordsOf(seg.text);
    const at = commandName(toks[0] || '') === 'xargs' ? xargsCommandAt(toks, 0) : 0;
    const name = commandName(toks[at] || '');
    // `sed 's/^/  /'` on its input. Any other sed can write a file or edit one.
    const indents = name === 'sed' && !seg.lines && toks.length > 1 && toks.slice(1).every((t) => /^(?:-[nEr]|["']?s\/[^/\\]*\/[^/\\]*\/g?["']?)$/.test(t));
    if (at < 0 || !(READERS.test(name) || indents) || seg.scope.parent || seg.braced || seg.writes.some(keeps) || seg.text.includes(PROCESS_SUB)) return false;
    // These name a file to write, a program to run or a variable to set.
    const has = (option) => toks.some((t) => option.test(unescapeWord(t).replace(/["']/g, '')));
    return !(name === 'sort' && has(/^(?:-[a-zA-Z]*o|--[oc])/)) && !(name === 'uniq' && toks.slice(at + 1).some((t) => !t.startsWith('-')))
        && !(name === 'rg' && has(/^--(?:pre|hostname-bin)/)) && !(name === 'printf' && has(/^-v/));
}
/** Whether the text of a shell string only searches for or prints the word: nothing in it can become git. */
function onlyMentionsPush(text) {
    if (/git|[$`%&<>\\^{\n]|alias|send-pack/i.test(text)) return false;
    const segs = scanCommand(text);
    return !segs.open && segs.every(onlyReads);
}
/** Words that stand before a command and do not change where it prints. */
const BEFORE = '(?:(?:if|then|elif|else|do|while|until|time|!)\\s+)*';
const DEFINES = new RegExp(`^${BEFORE}(?:function|coproc)\\s`);
const bareWords = (text) => wordsOf(text).map((t) => unescapeWord(unwrap(t)).replace(/["']/g, ''));
/** Whether a loop, an `if`, a function or an `exec` can send what the commands here print somewhere else.
 *  Any function counts, and `exec`, `eval` or a sourced file wherever it stands: each can move the output. */
function printsElsewhere(segs) {
    if (segs.functions) return true;
    const sizes = new Map();
    for (const seg of segs) sizes.set(seg.group, (sizes.get(seg.group) || 0) + 1);
    return segs.some((seg) => (/^(?:done|fi|esac)\b/.test(seg.text) && (seg.writes.some(keeps) || sizes.get(seg.group) > 1))
        || DEFINES.test(seg.text)
        || (!onlyReads(seg) && !/^git (?:commit|log|grep|status)\b/.test(seg.text) && bareWords(seg.text).some((word) => /^(?:exec|eval|source|script|\.)$/.test(word))));
}
/** Whether what `segs[i]` prints goes to the terminal: every command it pipes on to only reads. */
function endsInReaders(segs, i) {
    if (segs[i].writes.some(keeps) || segs[i].scope.parent || segs[i].braced) return false;
    // Worked out once from the end, so a long pipeline is not walked again for each command in it.
    if (!segs.quiet) {
        const elsewhere = printsElsewhere(segs);
        segs.quiet = [];
        for (let k = segs.length - 1; k >= 0; k--) segs.quiet[k] = !elsewhere && (!segs[k].pipes || (k + 1 < segs.length && segs.quiet[k + 1] && onlyReads(segs[k + 1])));
    }
    return segs.quiet[i];
}
/** Whether `text` holds a brace list, read once however long it is. */
const hasBraceList = (text) => (text.match(/\{[^{}\s]*\}/g) || []).some((list) => /,|\.\./.test(list));
/** Whether a brace list can spell the word: `pu{sh,}`, `{o..q}ush`. */
const bracesSpellPush = (text) => hasBraceList(text)
    && wordsOf(text).some((w) => /\{[^{}]*[,.]/.test(w) && (/\{[a-z]\.\.[a-z]/i.test(w) || /^(?=.*p)(?=.*u)(?=.*s)(?=.*h)/.test(w)));
/** Whether `text` says push. With `methods`, a call on a list is not one: `list.push(x)`, but not `git.push('origin')`. */
function saysStray(text, methods) {
    const joined = text.replace(/\\\r?\n/g, '');
    const rest = !methods || /git\b|\brepo|remote|['"`]origin/i.test(joined) ? joined : joined.replace(/([\w$\])])\.push\(/g, '$1 ');
    // The scanner leaves `pu$'sh'` as `pu$sh`.
    return saysPush(rest) || bracesSpellPush(rest) || (rest.includes('$') && saysPush(rest.replace(/\$/g, '')));
}
/** Whether a push stands anywhere in this command other than in the harmless kinds. */
function strayPush(segs) {
    // A commit keeps its message, and `git log` or a file below .git can hand it on. So a message counts
    // only when every command that names git prints to the terminal and no pipe here feeds anything but a reader.
    const told = segs.some((seg, i) => (seg.pipes && !(i + 1 < segs.length && onlyReads(segs[i + 1])))
        || (/git/i.test(unescapeWord(unwrap(seg.text)).replace(/["']/g, '')) && (!endsInReaders(segs, i) || /--out/.test(seg.text)))
        || (!/^git commit\b/.test(seg.text) && /COMMIT_E|\.g\S*\/|\.gi/i.test(seg.text)));
    return saysStray(segs.lost) || segs.some((seg, i) => {
        if (seg.reads.some((name) => saysStray(name))) return true;
        const methods = !runsShell(seg);
        if (!saysStray(seg.text, methods) && !saysStray(seg.stdin, methods)) return false;
        const toks = wordsOf(seg.text);
        if (endsInReaders(segs, i)) {
            if (onlyReads(seg)) return false;
            // A git push is judged where it stands. The others name one in a message or a search.
            const g = commandName(toks[0] || '') === 'git' ? parseGitSegment(seg.text, '/') : null;
            if (g && !(told && g.sub === 'commit') && /^(?:push|commit|log|grep|status)$/.test(g.sub) && !g.args.some((a) => /^-(?:O|-output|-open)/.test(a))) return false;
            const inner = shellCommandString(toks);
            if (inner !== null && runsShell(seg) && !saysStray(seg.stdin) && onlyMentionsPush(inner)) return false;
        }
        return !isNote(segs, seg);
    });
}
/** Whether this is `cat > note.md <<EOF` with a text that holds no git push, and no command that could run it names the file
 *  or its folder. A script may read a .txt on its own, so that one counts only as the message of a commit here. */
function isNote(segs, seg) {
    const file = seg.writes.length === 1 ? unwrap(seg.writes[0]).replace(/\\/g, '/').toLowerCase() : '';
    const name = (file.match(/[\w.-]+\.(?:md|txt|log)$/) || [])[0];
    if (!name || seg.text.trim() !== 'cat' || seg.scope.parent || seg.pipes || saysStray(seg.writes[0]) || writesPush(seg.stdin)) return false;
    const folder = file.slice(0, -name.length).replace(/^(?:\.\/)+|\/$/g, '');
    const last = folder.split('/').pop();
    // A backslash is a folder mark in one shell and nothing in the other, so both readings count.
    const readings = (text) => { const t = text.toLowerCase().replace(/["']/g, ''); return [t.replace(/\\/g, '/'), t.replace(/\\/g, '')]; };
    const says = (text) => readings(text).some((t) => t.includes(name));
    // Any word with the last folder in it, or one above it, can lead to the note: `--dir=steps`, `../feat/steps`, `..`.
    const holds = (word) => readings(word).some((t) => {
        const at = t.replace(/^(?:\.\/)+(?=.)|\/$/g, '');
        return /(?:^|[\/=])\.{1,2}$/.test(at) || (last !== '' && t.includes(last)) || (at !== '' && folder.startsWith(`${at}/`));
    });
    if (name.endsWith('.txt') && !segs.some((other) => /^git commit\b/.test(other.text) && says(other.text))) return false;
    return segs.every((other, k) => {
        if (other === seg || /^git (?:commit|add)\b/.test(other.text)) return true;
        const names = says(other.text) || other.reads.length > 0 || other.writes.some(says) || /[*?[$`]/.test(other.text) || wordsOf(other.text).some(holds);
        // A command that only reads may name the note, as long as what it prints goes to the terminal.
        return !names || ((onlyReads(other) || /^git (?:log|status|diff|push)\b/.test(other.text)) && endsInReaders(segs, k));
    });
}
/** Whether the command word is a shell: `A=1 timeout 60 bash x.sh`. */
const runsShell = (seg) => { const toks = wordsOf(seg.text); return SHELL.test(commandName(toks[commandStart(toks, 0)] || '')); };
/** Answers whether a command here other than a reader names the script `tok`, and so may have written it. */
function scriptWriters(segs) {
    const named = segs.filter((seg) => !onlyReads(seg) && !runsShell(seg)
        && !/^(?:git (?:add|commit|log|status)|chmod) /.test(seg.text)).map((seg) => seg.text).join('\n');
    const written = segs.flatMap((seg) => seg.writes).join('\n');
    const known = new Map();
    return (tok) => {
        const name = unwrap(tok).split(/[/\\]/).pop();
        if (!known.has(name)) known.set(name, named.includes(name) || written.includes(name));
        return known.get(name);
    };
}

const PWSH_FLAGS = /^-(?:nop|noprofile|nologo|noni|noninteractive|noexit|sta|mta|login)$/i;
const PWSH_VALUES = /^-(?:executionpolicy|ep|ex|windowstyle|w|inputformat|outputformat|workingdirectory|wd|version)$/i;
/** Where the script file is in "shell [options] file [words]", or -1 when the program may come from stdin.
 *  An option this does not know leaves it unknown. */
function scriptFileAt(toks, k) {
    const name = commandName(toks[k]);
    const file = (i) => (i < toks.length && toks[i] !== '-' && !/[$`*?]|^\/+(?:dev|proc)\//.test(unwrap(toks[i])) && !toks[i].includes(PROCESS_SUB) ? i : -1);
    for (let i = k + 1; i < toks.length; i++) {
        const t = toks[i];
        if (/^(?:pwsh|powershell)$/.test(name)) {
            if (/^-(?:file|f)$/i.test(t)) return file(i + 1);
            if (PWSH_FLAGS.test(t)) continue;
            if (PWSH_VALUES.test(t)) { i++; continue; }
            // Windows PowerShell runs a bare word as a command, pwsh as a file.
            return t.startsWith('-') || name === 'powershell' ? -1 : file(i);
        }
        if (name === 'cmd') return -1;
        if (/^--(?:rcfile|init-file)$/.test(t)) { i++; continue; }
        if (/^--(?:noprofile|norc|posix|login|verbose)$/.test(t)) continue;
        // In "-euo pipefail" the letter o takes the next word. "-s" reads stdin.
        if (/^[-+][abefhiklmnprtuvxBCEHPT]*[oO]?$/.test(t) && t.length > 1) { if (/[oO]$/.test(t)) i++; continue; }
        return /^[-+]/.test(t) ? -1 : file(i);
    }
    return -1;
}
/** Where the command that xargs runs starts, or -1 when an option here is not known. */
function xargsCommandAt(toks, k) {
    for (let i = k + 1; i < toks.length; i++) {
        if (!toks[i].startsWith('-')) return i;
        if (/^-[InPLdasE]$/.test(toks[i])) i++;
        else if (!/^-(?:[0rtx]+|[InPLdsE].+|-null|-no-run-if-empty|-verbose)$/.test(toks[i])) return -1;
    }
    return -1;
}

/** The commands that hold a substitution whose text can print a push: `eval "$(echo git push)"`. */
function printedInto(segs) {
    const all = new Set();
    const first = new Set();
    const seen = new Set();
    for (const seg of segs) {
        if (!seg.scope.parent || !(saysPush(seg.text) || saysPush(seg.stdin)) || isGitPush(seg)) continue;
        for (let s = seg.scope; s && !seen.has(s); s = s.parent) {
            seen.add(s);
            if (s.owner) { all.add(s.owner); if (s.first) first.add(s.owner); }
        }
    }
    return { all, first };
}

/** An assignment that can point git at another repository or config. Leaving a config file out cannot. */
const setsGit = (tok) => /^GIT_(?:DIR|WORK_TREE|CONFIG_[A-Z0-9_]+)=/i.test(tok)
    && !/^GIT_CONFIG_(?:NOSYSTEM=|(?:GLOBAL|SYSTEM)=\/dev\/null$)/i.test(tok);
/** Every value this command gives each variable, whether it sets git's repository for later commands, and the variables whose value can hold a push. */
function assignedValues(segs, printed) {
    const values = new Map();
    const usedBy = new Map();
    const queue = [];
    // A variable reaches git only when it is exported.
    const gitNames = new Set();
    const exported = new Set(Object.keys(process.env));
    let exportsAll = false;
    const give = (name, value) => {
        if (!values.has(name)) values.set(name, []);
        values.get(name).push(value);
        if (saysPush(value)) queue.push(name);
        for (const [, used] of value.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
            if (!usedBy.has(used)) usedBy.set(used, []);
            usedBy.get(used).push(name);
        }
    };
    // `read` takes its value from text that another command prints.
    const fromInput = segs.some((seg) => gitThenPush(seg.text + seg.stdin) && !isGitPush(seg));
    for (const seg of segs) {
        const toks = seg.text.split(/\s+/);
        let i = 0;
        while (SHELL_KEYWORDS.has(toks[i])) i++;
        if (toks[i] === 'for' && toks[i + 2] === 'in') { toks.slice(i + 3).forEach((v) => give(toks[i + 1], v)); continue; }
        const reader = skipWrappers(toks, i);
        if (/^(?:read|mapfile|readarray)$/.test(toks[reader])) {
            for (const name of toks.slice(reader + 1).filter((t) => /^[A-Za-z_]\w*$/.test(t)).concat('REPLY', 'MAPFILE')) {
                give(name, '$');
                if (fromInput) queue.push(name);
            }
            continue;
        }
        if (toks[i] === 'set' && toks.slice(i + 1).some((t) => /^(?:-[a-z]*a[a-z]*|allexport)$/.test(t))) exportsAll = true;
        const declares = /^(?:export|declare|local|readonly|typeset)$/.test(toks[i]);
        const exports = toks[i] === 'export' || (declares && toks.slice(i + 1).some((t) => /^-[a-zA-Z]*x/.test(t)));
        if (declares) i++;
        // With a command after it, an assignment is for that command only.
        if (declares || toks.slice(i).every((t) => ASSIGNMENT.test(t))) {
            for (const t of toks.slice(i)) {
                const name = t.split('=')[0];
                if (setsGit(t)) gitNames.add(name);
                if (exports) exported.add(name);
            }
        }
        for (; i < toks.length; i++) {
            const m = toks[i].match(/^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/);
            if (!m) { if (toks[i].startsWith('-')) continue; break; }
            const [, name, appended, value] = m;
            give(name, value);
            if (appended) values.get(name).push('$');
            if (printed.all.has(seg)) queue.push(name);
        }
    }
    const pushes = new Set();
    while (queue.length) {
        const name = queue.pop();
        if (pushes.has(name)) continue;
        pushes.add(name);
        queue.push(...(usedBy.get(name) || []));
    }
    const movesGit = [...gitNames].some((name) => exportsAll || exported.has(name));
    return { values, movesGit, holdsPush: (text) => [...text.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)].some((m) => pushes.has(m[1])) };
}

/**
 * Whether this command writes a push into a file and also runs that file. The push is read
 * from what is written, not from the whole command: `bash build.sh > log; git push origin
 * claude/x` writes no push. A run of a different file counts only when a copy is possible.
 */
function runsWrittenPush(segs, cwd, depth, vars) {
    const files = new Set();
    const wordsOf = (seg) => seg.text.split(/\s+/).filter(Boolean);
    const commandOf = (toks) => commandName(toks[commandStart(toks, 0)]);
    const base = (file) => unwrap(file).split(/[/\\]/).pop();
    // `{ ...; } > file` and `done > file` hold their text in the commands before them.
    const block = (seg) => /^(?:done|fi|esac)?$/.test(seg.text);
    const holds = (seg) => ((writesPush(seg.text) || vars.holdsPush(seg.text)) && !isGitPush(seg))
        || (PUSH_WORD.test(unescapeWord(seg.stdin)) && !!subagentDefaultPush(seg.stdin, cwd, depth + 1));
    const pushGroups = new Set(segs.filter(holds).map((seg) => seg.group));
    if (!pushGroups.size) return false;
    for (const seg of segs) {
        if (!pushGroups.has(seg.group) && !block(seg)) continue;
        const toks = wordsOf(seg);
        for (const w of seg.writes) files.add(base(w));
        if (/^(?:tee|sponge)$/.test(commandOf(toks))) toks.slice(1).filter((t) => !t.startsWith('-')).forEach((t) => files.add(base(t)));
    }
    if (!files.size) return false;
    const unknown = (name) => /[$*?]/.test(name) || name.includes(PROCESS_SUB);
    const named = (toks) => toks.some((t) => files.has(base(t)));
    const copied = segs.some((seg) => {
        const toks = wordsOf(seg);
        return (seg.writes.length > 0 || !NO_COPY.has(commandOf(toks))) && toks.length > 1 && named(toks)
            && !/^(?:tee|sponge|\.|source)$/.test(commandOf(toks)) && !SHELL.test(commandOf(toks));
    });
    const anywhere = copied || [...files].some(unknown);
    const isRun = (file) => anywhere || unknown(base(file)) || files.has(base(file));
    const runs = (list) => list.some((seg) => {
        const toks = wordsOf(seg);
        const inner = shellCommandString(toks);
        if (inner !== null) return runs(scanCommand(inner));
        return commandStarts(toks).some((k) => {
            const name = commandName(toks[k]);
            const args = toks.slice(k + 1).filter((t) => !/^[-+]/.test(t));
            if (name === 'eval') return args.some((t) => unknown(t) || files.has(base(t)));
            if (toks[k] === '.' || name === 'source') return args.length > 0 && isRun(args[0]);
            if (SHELL.test(name)) return args.length ? args.some(isRun) : seg.reads.some(isRun);
            return files.has(base(toks[k])) || (/[/\\]/.test(toks[k]) && isRun(toks[k])) || (/^\$/.test(toks[k]) && toks.length === k + 1);
        });
    });
    return runs(segs);
}

/** What one git command in `text` sends to a default branch, or null. `guess`: its command word
 *  is an expansion with an unknown value, so only a push written beside it is judged. */
function judgeGit(text, here, mentionsPush, vars, heads, guess) {
    let g = parseGitSegment(text, here);
    if (!g) return null;
    if (guess && g.sub !== 'push') {
        return vars.holdsPush(text)
            ? { target: 'an unknown destination (shell expansion in a push)', dir: g.dir } : null;
    }
    // `v1^{commit}` names the commit of a tag. Its braces expand to nothing.
    const expands = (a) => /[${}`]/.test(a.replace(/\^\{\w*\}/g, '')) || a.includes(PROCESS_SUB);
    if (mentionsPush && (expands(g.sub) || (g.sub === 'push' && g.args.some(expands)))) {
        return { target: 'an unknown destination (shell expansion in a push)', dir: g.dir };
    }
    if (g.sub === 'send-pack') return { target: 'an unknown destination (git send-pack)', dir: g.dir };
    if (g.sub === 'subtree' && g.args.includes('push')) {
        // `push <repository> <refspec>`, with options anywhere.
        const words = g.args.filter((a, k) => !a.startsWith('-') && !/^(?:-P|--prefix|-m|--message|-b|--branch|--annotate|--onto)$/.test(g.args[k - 1] || ''));
        const to = (words[words.indexOf('push') + 2] || words[words.length - 1]).replace(/^.*:/, '').replace(/^\+?(?:refs\/heads\/)?/, '');
        return DEFAULT_BRANCHES.has(to) || expands(to) ? { target: `${to} (git subtree push)`, dir: g.dir } : null;
    }
    // An alias kept in the config runs push under a name no later check can know.
    if (g.sub === 'config' && g.args.some((a) => /^alias\./i.test(a)) && g.args.some((a) => PUSH_WORD.test(unescapeWord(a)))) {
        return { target: 'an unknown destination (a git alias that runs push)', dir: g.dir };
    }
    // xargs appends stdin to git's visible arguments. A here-string or
    // pipeline may therefore add a default-branch refspec to a bare push.
    if (g.sub === 'push' && g.env.some((a) => commandName(a) === 'xargs')) {
        return { target: 'an unknown destination (push arguments supplied by xargs)', dir: g.dir };
    }
    // These options change the repository or destinations independently of
    // the visible refspec. Only a plain, non-push alias is safe to retain.
    const unsafeConfig = g.configs.some((c) => {
        if (/^(?:remote|push)\./i.test(c)) return true;
        if (!/^alias\./i.test(c)) return false;
        const body = c.slice(c.indexOf('=') + 1).trim();
        return !c.includes('=') || !/^[a-z][\w-]*(?:\s+[^!$`;|&{}]*)?$/i.test(body) || PUSH_WORD.test(body);
    });
    const configEnv = g.globals.some((a) => a === '--config-env' || a.startsWith('--config-env='));
    const gitEnv = vars.movesGit || g.env.some(setsGit);
    const aliasInvocation = g.configs.some((c) => c.toLowerCase().startsWith(`alias.${g.sub}=`))
        || (configEnv && g.globals.some((a) => /alias\./i.test(a)))
        || (gitEnv && PUSH_WORD.test(text));
    if ((g.sub === 'push' || aliasInvocation) && (g.gitDir || g.globals.some((a) => /^--work-tree(?:=|$)/.test(a))
        || configEnv || gitEnv || unsafeConfig)) {
        return { target: 'an unknown destination (repository or push configuration override)', dir: g.dir };
    }
    // These run a command of their own, in places and on branches that are not worked out here.
    if (/^(?:submodule|rebase|bisect|for-each-repo|filter-branch)$/.test(g.sub)
        && (/\bgit(?:\s+-[cC]\s+\S+|\s+(?!-[cC]\s)-\S+)*\s+push\b/.test(unescapeWord(g.args.join(' '))) || (g.sub === 'for-each-repo' && g.args.includes('push')))) {
        return { target: `an unknown destination (a push that git ${g.sub} runs)`, dir: g.dir };
    }
    if (g.sub !== 'push') {
        // `git -c alias.p=push p ...` runs push. The last definition wins, as in git.
        const def = g.configs.filter((c) => c.toLowerCase().startsWith(`alias.${g.sub}=`)).pop();
        if (!def) return null;
        const body = unescapeWord(def.slice(def.indexOf('=') + 1)).trim();
        const words = body.split(/\s+/);
        if (words[0] === 'push') g = { ...g, sub: 'push', args: words.slice(1).concat(g.args) };
        else if (PUSH_WORD.test(body)) return { target: `an unknown destination (alias ${g.sub} runs ${body})`, dir: g.dir };
        else return null;
    }
    const hit = defaultBranchPush(g, heads);
    return hit ? { target: hit, dir: g.dir } : null;
}

/** The first place a subagent's command pushes a default branch, or null. Tracks `cd` like the role check. */
function subagentDefaultPush(command, cwd, depth = 0) {
    // Asking git for the checked-out branch gives the branch HEAD resolves to, in the same folder.
    if (!/\s(?:-C|--git-dir|--work-tree)\b/.test(command)) command = command.replace(CURRENT_BRANCH, 'HEAD');
    let here = cwd;
    const unreadable = (why) => ({ target: `an unknown destination (${why})`, dir: here });
    const joined = command.replace(/\\\r?\n/g, '');
    if (depth > 3) return unreadable('a push written several scripts deep');
    const mentionsPush = saysPush(joined) || command.includes("$'") || hasBraceList(command);
    // Every refusal below needs the word, an expansion that can spell it, or an alias read from the environment.
    if (!mentionsPush && !/push|send-pack|--config-env/.test(unescapeWord(joined).replace(/["']/g, ''))) return null;
    const segs = scanCommand(command);
    if (segs.open && writesPush(joined)) return unreadable('a command whose quotes or brackets do not close');
    const printed = printedInto(segs);
    const vars = assignedValues(segs, printed);
    const heads = headTracker((word) => {
        const name = (word.match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/) || [])[1];
        return (name && vars.values.get(name)) || [word];
    });
    const dirs = folders(segs, cwd);
    const pushIn = (text) => saysPush(text) || vars.holdsPush(text);
    // How often a git command was judged for a folder or a value beyond its first. Each one costs time.
    const MAX_CHECKS = 2000;
    let checks = 0;
    /** Judge one git command in every folder it can run in. */
    const judge = (seg, text, guess) => {
        checks += dirs.all(seg).length - 1;
        if (checks > MAX_CHECKS) return unreadable('too many folders or values in one command');
        for (const dir of dirs.all(seg)) {
            const hit = judgeGit(text, dir, mentionsPush, vars, heads, guess);
            if (hit) return hit;
        }
        return null;
    };
    const mayWrite = scriptWriters(segs);
    let stray = null;
    const strays = () => (stray === null ? (stray = strayPush(segs)) : stray);
    // The groups in which a command other than a push itself can print or hold one.
    const feeding = new Set(segs.filter((seg) => (pushIn(seg.text) && !isGitPush(seg)) || pushIn(seg.stdin)).map((seg) => seg.group));
    for (const seg of segs) {
        here = dirs.at(seg);
        if (dirs.move(seg)) continue;
        if (dirs.crowded()) return unreadable('too many folders in one command');
        const toks = seg.text.split(/\s+/).filter(Boolean);
        // The string a `bash -c` runs is not read for its destination: a push inside one fails closed.
        const inner = shellCommandString(toks);
        const fromStdin = inner !== null && inner.trim() === '-';
        if (inner !== null && ((pushIn(inner) && !(!seg.lines && onlyMentionsPush(inner) && endsInReaders(segs, segs.indexOf(seg)))) || printed.all.has(seg) || (/\$|\{\}/.test(inner) && feeding.has(seg.group)))) {
            return unreadable('a push inside a shell -c string');
        }
        if (printed.first.has(seg)) return unreadable('a command that a substitution prints');

        const starts = commandStarts(toks);
        if (starts.length > 200) return unreadable('too many commands in one');
        for (const k of starts) {
            const name = commandName(toks[k]);
            if (name !== 'git-push' && !/[$`*?]/.test(name) && !/^.*\[.+\]/.test(name)) continue;
            const rest = toks.slice(k + 1).join(' ');
            const before = toks.slice(0, k).join(' ');
            // git also runs `push` from a program of its own.
            if (name === 'git-push') {
                const hit = judge(seg, `${before} git push ${rest}`, false);
                if (hit) return hit;
                continue;
            }
            // A command word the shell fills in: judge each value this command gives it, or git when there is none.
            const variable = (toks[k].match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/) || [])[1];
            const known = vars.values.get(variable) || ['$'];
            // `$DOCKER push "$IMAGE"`: with no value to judge, the name says which tool it is.
            if (!vars.values.has(variable) && OTHER_PUSHERS.test(variable || '')) continue;
            if (vars.holdsPush(toks[k]) && known.some((v) => v.includes('$'))) return unreadable('shell expansion in a push');
            const values = new Set(known);
            checks += values.size - 1;
            for (const value of values) {
                // `$TOOLS/adb` is adb, wherever it is.
                const program = commandName(unwrap(value));
                const guess = /[$`]/.test(value) && (!program || /[$`*?]/.test(program));
                const hit = judge(seg, `${before} ${guess ? 'git' : /[$`]/.test(value) ? program : unwrap(value)} ${rest}`, guess);
                if (hit) return hit;
            }
        }

        const names = starts.map((k) => commandName(toks[k]));
        if (names.some((n) => /^git-(?:push|send-pack)$/.test(n))) return unreadable('git-push run by its file name');
        const g = parseGitSegment(seg.text, here);
        if (g) {
            const hit = judge(seg, seg.text, false);
            if (hit) return hit;
            for (const dir of dirs.all(seg)) heads.see(parseGitSegment(seg.text, dir));
            // `eval git status "$X"` and `trap 'git ...'` are still judged below.
            if (!names.some((n) => /^(?:eval|trap)$/.test(n))) continue;
        }
        if (inner !== null && !fromStdin) continue;
        const shells = starts.filter((k) => SHELL.test(commandName(toks[k])));
        const shell = shells.length > 0;
        // Every shell here runs a script file it names, and no push in this command can reach it.
        const files = shells.map((k) => scriptFileAt(toks, k));
        if (shell && !fromStdin && names.length === shells.length && files.every((at) => at > 0 && !mayWrite(toks[at]))
            && !seg.text.includes(PROCESS_SUB) && !printed.all.has(seg) && !vars.holdsPush(seg.text) && !strays()) continue;
        const sourced = starts.some((k) => toks[k] === '.' || toks[k] === 'source');
        const runs = names[0] === 'xargs' ? xargsCommandAt(toks, starts[0]) : -1;
        // "echo push origin main | xargs git": the words git gets come from the pipe.
        if (runs > 0 && commandName(toks[runs]) === 'git' && !(parseGitSegment(toks.slice(runs).join(' '), '/') || {}).sub && feeding.has(seg.group)) {
            return unreadable('a push passed to a shell or indirect command');
        }
        const reads = runs > 0 && onlyReads({ ...seg, text: toks.slice(runs).join(' ') });
        const SPLIT = /^(?:-[i0v]*S|--split-string(?:=|$))/;
        const split = commandName(toks[0]) === 'env' ? toks.findIndex((t) => SPLIT.test(t)) : -1;
        const indirect = shell || (names.some((n) => /^(?:eval|xargs|watch|trap)$/.test(n)) && !reads)
            || (split > 0 && (seg.lines || !endsInReaders(segs, segs.indexOf(seg)) || !onlyMentionsPush(unwrap(toks.slice(split).join(' ').replace(SPLIT, '')))));
        // A shell that opens the command is refused beside any pipe or heredoc. One that a keyword or a
        // launcher starts is refused only when a push is in its own pipeline or on its stdin.
        const opens = SHELL.test(commandName(toks[skipWrappers(toks)]));
        const fed = () => feeding.has(seg.group);
        if (indirect && (pushIn(seg.text) || printed.all.has(seg) || (opens && mentionsPush && /<<|\|/.test(command)) || (shell && fed()))) {
            return unreadable('a push passed to a shell or indirect command');
        }
        if (((shell || sourced) && seg.text.includes(PROCESS_SUB) && pushIn(command))
            || (sourced && (pushIn(seg.stdin) || (/(?:^|\s)\/(?:dev|proc)\//.test(seg.text) && fed())))) {
            return unreadable('a push passed to a shell or indirect command');
        }
    }
    if (mentionsPush && runsWrittenPush(segs, here, depth, vars)) return unreadable('a push written to a file that this command runs');
    return null;
}

// ===========================================================================
// THE SECOND GUARD IN THIS FILE: `--no-verify` ASKS. Added 2026-09-08.
//
// WHY IT LIVES HERE. `[measured 2026-09-08]` on this machine under load 38,
// interleaved medians of 7 on a no-op `ls -la` payload: a bare
// `process.exit(0)` subprocess 52.8 ms, pre-tool-filter.js on a Bash payload
// 58.5 ms, this hook with no role file 52.4 ms. Any new PreToolUse subprocess
// on Bash pays that floor on EVERY Bash call. A branch in the hook that already
// runs on Bash pays one regex on the quiet path and 10-50 µs of tokenising
// when the regex passes. Putting it in pre-tool-filter.js would also widen
// that hook's matcher to Bash and reverse the 2026-08-17 decision its suite
// asserts by name; this file is the one that already argued, at the top, why
// a narrow Bash guard is not that denylist.
//
// The recogniser, the reason, and the measurements behind both are in
// scripts/hook-bypass.js, shared with telemetry.js's PostToolUse rider, which
// asks for the RECORD after the command ran. An `ask` is a question, never a
// block, and with self-resolving panels it can be answered by nobody; the
// rider is what makes the recommended path the defensible one.
// ===========================================================================

let data;
try {
    try {
        data = JSON.parse(fs.readFileSync(0, 'utf8'));
    } catch {
        // Fail OPEN, silently. An unreadable payload is the harness's problem,
        // and this hook is a rail rather than the last line of defence. Note
        // the divergence from pre-tool-filter.js, which fails closed here: that
        // one is protecting a write it can see, this one is guessing at intent.
        process.exit(0);
    }

    if ((data.tool_name || '') !== 'Bash' && data.tool_name !== 'Monitor') process.exit(0);

    const command = (data.tool_input && data.tool_input.command) || '';
    if (!command) process.exit(0);

    const cwd = path.resolve(data.cwd || process.cwd());

    // The third guard, first: a block beats the ask and the role check.
    // Quotes are removed first: the shell joins `"g""h"` into gh.
    const unquoted = command.replace(/["']/g, '');
    if (/\bgh\b/.test(unquoted) && /merge/.test(unquoted)) {
        const marker = path.join(os.homedir(), ...MERGE_MARKER_PARTS);
        if (fs.existsSync(marker)) {
            // gh expands {owner}, {repo} and {branch} itself; the splitter reads braces as groups.
            const segs = scanCommand(command.replace(/\{(owner|repo|branch)\}/g, '$1'));
            const hit = rawMergeSegment(segs.map((seg) => seg.text))
                // The split is a guess when the text ended early, so the words alone decide.
                || (segs.open && /\bgh\b[\s\S]*\bpr\b[\s\S]*\bmerge\b/.test(unquoted) ? 'gh pr merge' : null);
            if (hit) {
                const tool = path.join(__dirname, '..', 'scripts', 'merge-lock.js');
                process.stderr.write(`Blocked: merge-lock enforcement is on (${marker}), and \`${hit}\` merges a PR `
                    + 'outside the per-repo merge lock.\n'
                    + `Merge with: node "${tool}" merge --repo OWNER/NAME --pr N --head SHA --gate-receipt FILE --review-receipt FILE\n`
                    + 'A sensitive or risk-class diff also needs --escalation-receipt FILE; --review-override "<reason>" replaces the review receipt only.\n'
                    + 'It refuses a head that is not the gated one or a base that moved, merges with '
                    + '--match-head-commit, and reads the merged tree back.\n'
                    + `To turn enforcement off, remove ${marker}.\n`);
                process.exit(2);
            }
        }
    }

    // The fourth guard: blocks before the ask, and before the role file, which exempts subagents.
    // Backslashes go too: the shell runs `pu\sh` as push.
    if (isSubagent(data)) {
        const hit = subagentDefaultPush(command, cwd);
        if (hit) {
            process.stderr.write(`Blocked: this subagent's \`git push\` would update ${hit.target} on the remote `
                + `of ${hit.dir}. A default branch moves only by PR through merge-lock.js, and on a product `
                + 'repo this push is a production deploy.\n'
                + 'Push a claude/<slug> branch instead and open a PR. The parent session merges it.\n');
            process.exit(2);
        }
    }

    // The ask is decided up front and DELIVERED at every allow below, so a
    // block (exit 2) still wins when both apply, and a session with no role
    // file, the common one, still gets asked. Quiet paths stay quiet: with no
    // bypass in the command, allow() writes nothing.
    const MAY_BYPASS = /no-verify|hookspath|(?:^|[\s"'=])-[A-Za-z]*n(?=[\s"']|$)/i;   // same as scripts/hook-bypass.js
    let bypass = null;
    let bypassReason = null;
    if (MAY_BYPASS.test(command)) {
        const lib = require(path.join(__dirname, '..', 'scripts', 'hook-bypass.js'));
        bypass = lib.findHookBypass(command, cwd);
        bypassReason = lib.bypassReason;
    }
    //
    // AN ASK NOBODY CAN ANSWER IS A DENIAL, and this repo has legitimate
    // bypasses, so an unattended session that cannot push is a stall, not a
    // save. [measured 2026-09-08] a hook under `claude -p` from a clean
    // environment sees CLAUDE_CODE_ENTRYPOINT=sdk-cli and AI_AGENT ending
    // _harness; this desktop session sees claude-desktop and _agent. A -p run
    // nested inside the desktop session INHERITS the entrypoint but the child
    // still sets its own AI_AGENT suffix, so both are read and either one means
    // unattended. There the same text goes out as additionalContext with no
    // permissionDecision: the model is told what it is skipping and where the
    // record goes, and is not gated on an answer nobody can give. An
    // interactive terminal session was not measured; if it were ever read as
    // unattended it would get the note instead of the prompt, which fails soft.
    const unattended = /_harness$/.test(process.env.AI_AGENT || '')
        || /^sdk-/.test(process.env.CLAUDE_CODE_ENTRYPOINT || '');
    const allow = () => {
        if (bypass) {
            const reason = bypassReason(bypass);
            const out = { hookEventName: 'PreToolUse' };
            if (unattended) {
                out.additionalContext = '[no-verify] Unattended run, so this is a note rather than a question: ' + reason;
            } else {
                out.permissionDecision = 'ask';
                out.permissionDecisionReason = reason;
            }
            process.stdout.write(JSON.stringify({ hookSpecificOutput: out }) + '\n');
        }
        process.exit(0);
    };

    // Cheapest discriminator first: no role file, no opinion, zero bytes. This
    // is the branch that runs in every session that is not coordinating, so it
    // must cost one failed stat and nothing else.
    const rolePath = roleFilePath();
    let roleRaw;
    try {
        roleRaw = fs.readFileSync(rolePath, 'utf8');
    } catch {
        allow();
    }

    let role;
    try {
        role = JSON.parse(roleRaw);
    } catch (err) {
        // Loud, because this is absent coverage that looks like coverage. A role
        // file the guard cannot read is a guard that is not running, and the
        // session holding it believes otherwise.
        process.stderr.write(`coordinator-write-guard: ${rolePath} is present but did not parse `
            + `(${err.message}); this session's git writes are NOT guarded.\n`);
        allow();
    }

    // Antigravity Brain claims carry runtime:"antigravity" and conversation_id
    // (no Claude session_id). Never treat an Antigravity Brain claim as a
    // machine-wide Claude worker ban on product repos.
    if (role && role.runtime === 'antigravity') allow();

    /* `expandHome` on the CONFIG side, not only the command side.
       #167 taught this guard that `~/product` and `$HOME/product` name a real
       directory rather than one called `~`, and applied it to paths parsed out
       of the command being judged. The role file's own `home_repos` never got
       the same treatment, so the trusted half could not be written portably.

       The consequence was not a missing feature, it was a fail-CLOSED trap.
       `isInside` calls `path.resolve(root)`, and `path.resolve('~/x')` resolves
       against the process cwd, so a role file declaring `~/claude-auto-dev`
       matched no real directory: `homes.some(isInside)` went false for the
       coordinator's own repo, every directory then counted as foreign, and the
       guard blocked the writes it exists to permit. Nothing said why, because a
       home_repo that matches nothing and a home_repo that is genuinely elsewhere
       produce the same verdict.

       This matters beyond tidiness: an absolute path carries a username and a
       drive letter, so a role file written on one machine is wrong on the next
       one in a way that survives a restore. Expanding here is what lets the
       record be device- and account-agnostic. */
    const homes = []
        .concat(Array.isArray(role.home_repos) ? role.home_repos : [])
        .concat(typeof role.home_repo === 'string' ? [role.home_repo] : [])
        .filter((h) => typeof h === 'string' && h.length)
        .map(nativePath);
    if (!homes.length) {
        process.stderr.write(`coordinator-write-guard: ${rolePath} declares no home_repo/home_repos, `
            + `so every directory would count as foreign; not guarding rather than blocking everything.\n`);
        allow();
    }

    const claimed = typeof role.session_id === 'string' && role.session_id.length
        ? role.session_id : null;
    const mine = data.session_id || null;

    const scanned = scanCommand(command).filter((seg) => seg.text);
    const segments = scanned.map((seg) => seg.text);

    // A role file with no session_id is a machine-wide claim and applies here.
    // One that names a DIFFERENT session is somebody else's role: exit quiet,
    // with ONE exception, and the exception is the whole reason this file is
    // read by a second checker.
    //
    // `[measured 2026-09-04]` the role file named a session archived the day
    // before, and later that day a fresh claim wrote the desktop uuid into
    // session_id. Both times `claimed !== mine` held for the live Brain, so this
    // branch exited quietly on every one of its git writes, and it worked for
    // hours believing its rail was armed. A rail that silently protects nobody
    // is worse than no rail, because it is believed.
    //
    // So when the claim names no LIVE session, say so, but only at the moment
    // it matters, the way the unconfirmable-holder warning below does: a
    // blocked verb, from a session standing inside the coordinator's own home
    // repo (the Brain itself, or a chip cut from its clone). A worker committing
    // in a product repo gains nothing from the line and would see it on every
    // commit. Liveness comes from scripts/check-brain-role.js reading
    // ~/.claude/sessions/<pid>.json; the desktop store is skipped here because
    // this runs on every git write and the sessions dir alone decides "live".
    // Everything about it fails OPEN: no sibling script, no warning.
    if (claimed && mine && claimed !== mine) {
        const writing = segments.some((seg) => {
            const g = parseGitSegment(seg, cwd);
            return !!(g && BLOCKED_SUBCOMMANDS.has(g.sub));
        });
        if (writing && homes.some((h) => isInside(h, cwd))) {
            let verdict = null;
            try {
                const { checkBrainRole } = require(path.join(__dirname, '..', 'scripts', 'check-brain-role.js'));
                verdict = checkBrainRole({ roleFile: rolePath, role, store: null });
            } catch { verdict = null; }
            /* READ THE FAULT, NOT THE STATE. This asked for `state === 'fault'`
               first, which coupled one question -- is the claimed session live,
               the only thing this rail turns on -- to a verdict that answers a
               different one: whether any ADDRESS in the record still reaches.
               `faults` is empty for `ok` and `absent`, so the find alone is the
               whole condition.

               ⚠️ THIS IS DEFENCE, NOT A FIX, and the comment said otherwise
               until 2026-09-09. It claimed a record "can now be `degraded` while
               `session_id` is dead and this rail is armed for nobody", which is
               UNREACHABLE THROUGH THIS CALL SITE and always was. The call below
               passes `store: null`, so `found.record` is null, so
               `desktop.resolves` is false and the peer/desktop corroboration
               anchor cannot form; a dead `session_id` kills the other anchor.
               `reach.usable` is therefore necessarily empty whenever
               `dead-session` fires, and the state is `fault` every time.
               `[measured 2026-09-09]` all 75 role shapes reachable here were
               enumerated: 30 `fault` with dead-session, 39 `fault` without, 2
               `degraded`, 4 `ok`, and ZERO where the two conditions differ.

               So the two expressions are equivalent at this call site, which is
               why no suite can tell them apart and why the case below asserts
               the equivalence rather than a behaviour change. The reason to
               keep this form is that the equivalence is a property of an
               argument passed twenty lines up: pass a store here one day and
               the old form starts answering the wrong question silently. A
               guard whose correctness depends on a caller's argument should not
               also depend on the reader noticing that. */
            const dead = verdict ? verdict.faults.find((f) => f.code === 'dead-session') : null;
            if (dead) {
                const sub = segments.map((seg) => parseGitSegment(seg, cwd)).find((g) => g && BLOCKED_SUBCOMMANDS.has(g.sub)).sub;
                process.stderr.write(`coordinator-write-guard: ${rolePath} names session ${claimed} as the coordinator, `
                    + `but no live session has that id (${dead.detail}). The rail is armed for NOBODY. `
                    + `Allowing \`git ${sub}\` in ${cwd} UNCHECKED; whoever holds the Brain role must rewrite the `
                    + `record from ~/.claude/sessions/<pid>.json (check: scripts/check-brain-role.js --status).\n`);
            }
        }
        allow();
    }

    // A dispatched worker is not the coordinator, even though it carries the
    // coordinator's session_id. See isSubagent above.
    if (isSubagent(data)) allow();

    const scratch = scratchRoots();
    const hits = [];
    const dirs = folders(scanned, cwd);   // moves with each `cd` segment
    for (const seg of scanned) {
        if (dirs.move(seg)) continue;
        for (const here of dirs.all(seg)) {
        const g = parseGitSegment(seg.text, here);
        if (!g || !BLOCKED_SUBCOMMANDS.has(g.sub)) break;
        if (dirs.crowded()) { hits.push({ ...g, at: 'one of too many possible folders' }); break; }
        // A git write touches the working tree AND the object store, and
        // --git-dir can point them at different repos. Either one landing
        // outside the declared homes makes this a foreign write; report the
        // one that was caught rather than a generic directory.
        const foreign = [g.dir, g.gitDir]
            .filter(Boolean)
            .filter((d) => !homes.some((h) => isInside(h, d)))
            .filter((d) => !(SCRATCH_LOCAL_VERBS.has(g.sub) && scratch.some((s) => isInside(s, d))));
        if (!foreign.length) continue;
        if (closedRunPush(g)) continue;
        hits.push({ ...g, at: foreign[0] });
        break;
        }
    }
    if (!hits.length) allow();

    // Would have blocked, but cannot confirm the holder is this session. Say so
    // HERE rather than on every call: a warning that fires constantly gets
    // muted, and a warning that fires only at the moment it matters does not.
    if (claimed && !mine) {
        process.stderr.write(`coordinator-write-guard: ${rolePath} claims session ${claimed}, but this `
            + `hook payload carries no session_id, so the holder could not be confirmed. `
            + `Allowing \`git ${hits[0].sub}\` in ${hits[0].at} UNCHECKED.\n`);
        allow();
    }

    // Population beside the verdict: a reader can tell a block that examined
    // four segments from one that examined the whole command as a single blob.
    const h = hits[0];
    process.stderr.write(
        `Blocked: this session holds the coordinator role (${rolePath}), and \`git ${h.sub}\` here `
        + `would write to ${h.at}, which is outside its home repo`
        + `${homes.length > 1 ? 's' : ''} (${homes.join(', ')}).\n`
        + `The coordinator does not write to product repos. Brief a session that owns that repo, or `
        + `hand the change over — an unattended coordinator retargeting five PRs is what this rail is for.\n`
        + `Scanned ${segments.length} command segment${segments.length === 1 ? '' : 's'}, `
        + `${hits.length} outside the home repo${homes.length > 1 ? 's' : ''}`
        + `${hits.length > 1 ? ` (${hits.map((x) => 'git ' + x.sub).join(', ')})` : ''}.\n`
        + (h.sub === 'push' ? `The one push allowed is a closed unattended-worker run's branch, from its worktree: `
            + `git -C <worktree> push [-u] origin <branch>, as its record in ${ledgerPath()} names them.\n` : '')
        + `To stand down the role deliberately, remove ${rolePath}.\n`);
    process.exit(2);
} catch (err) {
    // Retain the parsed payload across the try: malformed cwd/command types
    // must not turn an uncheckable subagent push into permission to execute it.
    const pushFailed = data && isSubagent(data) && String(data.tool_input?.command || '').includes('push');
    try {
        if (pushFailed) process.stderr.write(`Blocked: this subagent's \`git push\` could not be checked (${err && err.message}).\n`);
        else process.stderr.write(`coordinator-write-guard: skipped (${err && err.message}); `
            + `git writes were NOT guarded on this call\n`);
    } catch { /* stderr itself is gone; there is nothing further to try */ }
    process.exitCode = pushFailed ? 2 : 0;
}
