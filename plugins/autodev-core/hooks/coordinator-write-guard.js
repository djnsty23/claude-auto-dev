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
// and `cd` is tracked across command segments — but `cd -` and `pushd`/`popd`
// are not, and a path built from a variable is not. Each of those leaves the
// guard at its last known-good directory rather than at a guess, which is the
// fail-open direction. Silence from this hook is NOT evidence that a write was
// checked; only a block is a positive signal.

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

/**
 * Read a command line the way the shell splits it, and return its simple commands in the
 * order they run: `{ text, group, writes, reads, stdin }`.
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
 * Commands joined by a pipe share a `group`.
 */
function scanCommand(command) {
    let s = String(command);
    let i = 0;
    let groups = 0;
    const out = [];
    let heredocs = [];
    const opaque = (text) => text.replace(/\s/g, ESCAPED_SPACE);

    /** Scan `text` with `read`, then carry on where this one stopped. */
    const inside = (text, read) => {
        const saved = [s, i];
        s = text; i = 0;
        while (i < s.length) read();
        [s, i] = saved;
    };

    /** `$...` at i, in a word or in double quotes. */
    const dollar = () => {
        if (s[i + 1] === '(') { i += 2; list(')'); return '$'; }
        if (s[i + 1] !== '{') { i++; return '$'; }
        const name = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/y;
        name.lastIndex = i;
        const m = name.exec(s);
        if (m) { i += m[0].length; return '$' + m[1]; }
        let depth = 0;
        let j = i + 1;
        for (; j < s.length; j++) {
            if (s[j] === '\\') j++;
            else if (s[j] === '{') depth++;
            else if (s[j] === '}' && --depth === 0) break;
        }
        const body = s.slice(i + 2, j);
        i = j + 1;
        if (/\$\(|`/.test(body)) inside(body, () => list(null));
        return '$';
    };
    const backtick = () => { i++; list('`'); return '$'; };

    /** Text up to an unescaped `"`, or to the end when `open` (a heredoc body). */
    const doubleQuoted = (open) => {
        let text = '';
        while (i < s.length) {
            const c = s[i];
            if (c === '"' && !open) { i++; break; }
            if (c === '\\' && s[i + 1] === '\n') i += 2;
            else if (c === '\\' && /["\\$`]/.test(s[i + 1] || '')) { text += s[i + 1]; i += 2; }
            else if (c === '$') text += dollar();
            else if (c === '`') text += backtick();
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
            i = j + 1;
            return (ansi ? '$' : '') + opaque(s.slice(from, j));
        }
        if (c === '$') {
            // Unquoted, the field separator ends the word.
            const separator = /\$(?:IFS\b|\{IFS\b[^}]*\})/y;
            separator.lastIndex = i;
            const m = separator.exec(s);
            if (m) { i += m[0].length; return ' '; }
            return dollar();
        }
        if (c === '`') return backtick();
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

    /** The bodies of the heredocs opened on the line that ends at i. */
    const readHeredocs = () => {
        const open = heredocs;
        heredocs = [];
        for (const h of open) {
            let at = i;
            let end = -1;
            while (at < s.length) {
                let eol = s.indexOf('\n', at);
                if (eol < 0) eol = s.length;
                if (s.slice(at, eol).trim() === h.delimiter) { end = at; at = eol; break; }
                at = eol + 1;
            }
            // No end line: read on, so what follows is judged as commands.
            if (end < 0) continue;
            const body = s.slice(i, end);
            h.segment.stdin += body;
            i = at;
            if (!h.quoted && /\$\(|`/.test(body)) inside(body, () => doubleQuoted(true));
        }
    };

    /** Commands up to `end`: `)`, a backtick, or null for all of the text. */
    function list(end) {
        let group = ++groups;
        let cur;
        let wordAt;
        const fresh = () => { cur = { text: '', group, writes: [], reads: [], stdin: '' }; wordAt = 0; };
        const flush = () => {
            cur.text = cur.text.trim();
            if (cur.text || cur.writes.length || cur.stdin) out.push(cur);
            fresh();
        };
        fresh();
        while (i < s.length) {
            const c = s[i];
            const next = s[i + 1];
            const atStart = wordAt === cur.text.length;
            if (c === end) { i++; break; }
            if (c === '\n') { i++; const { length } = heredocs; if (length) readHeredocs(); group = ++groups; flush(); cur.group = group; continue; }
            if (/\s/.test(c)) { i++; cur.text += ' '; wordAt = cur.text.length; continue; }
            if (c === '#' && atStart) { while (i < s.length && s[i] !== '\n') i++; continue; }
            if (c === '<' || c === '>' || (c === '&' && next === '>')) {
                if (c !== '&' && next === '(') { i += 2; list(')'); cur.text += PROCESS_SUB; continue; }
                // A number, or {name}, touching the operator is a file descriptor.
                if (/^(?:\d+|\{\w+\})$/.test(cur.text.slice(wordAt))) cur.text = cur.text.slice(0, wordAt);
                cur.text += ' ';
                wordAt = cur.text.length;
                const operator = /&>>?|<<<|<<-?|>>|>\||>&|<&|<>|>|</y;
                operator.lastIndex = i;
                const op = operator.exec(s)[0];
                i += op.length;
                if (op === '<<' || op === '<<-') {
                    while (s[i] === ' ' || s[i] === '\t') i++;
                    const from = i;
                    const delimiter = unwrap(word());
                    heredocs.push({ delimiter, quoted: /["'\\]/.test(s.slice(from, i)), segment: cur });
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
                flush();
                continue;
            }
            if (c === '(') { i++; flush(); list(')'); continue; }
            // `{` and `}` group commands only as words of their own.
            if (atStart && ((c === '{' && /\s/.test(next || ' ')) || c === '}')) { i++; group = ++groups; flush(); continue; }
            cur.text += piece();
        }
        flush();
    }
    while (i < s.length) list(null);
    return out;
}

/** The words of each simple command, as one string each. */
const commandSegments = (command) => scanCommand(command).map((seg) => seg.text).filter(Boolean);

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
function skipWrappers(toks) {
    let i = 0;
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

/** The string a shell in this command runs with -c, or null. The shell may be started by
 *  another command, as in `find -exec sh -c` or `timeout 60 bash -c`, so any word counts. */
function shellCommandString(toks) {
    for (let k = 0; k < toks.length; k++) {
        if (!/^(?:ba|z|da|k)?sh$/.test(commandName(toks[k]))) continue;
        for (let i = k + 1; i < toks.length && toks[i].startsWith('-'); i++) {
            if (/^-[A-Za-z]*c[A-Za-z]*$/.test(toks[i])) return unescapeWord(toks.slice(i + 1).map(unwrap).join(' '));
        }
    }
    return null;
}

function parseGitSegment(segment, cwd) {
    const toks = segment.split(/\s+/).filter(Boolean);
    // Wrappers and shell control words are open-ended. Quoted argument spaces
    // remain opaque, so an echo of a quoted command is still one argument.
    let i = toks.findIndex((t) => commandName(t) === 'git' || commandName(unescapeWord(t)) === 'git');
    if (i < 0) return null;
    const envCount = i;
    i++;

    let dir = cwd;
    let gitDir = null;
    // Global options other than -C, kept so closedRunPush can refuse any that
    // could send a push somewhere its arguments do not name (-c url.*.insteadOf).
    const globals = [];
    // The -c values, so an alias defined on the command line can be expanded.
    const configs = [];
    for (; i < toks.length; i++) {
        const t = toks[i];
        if (t === '-C') { const v = toks[++i]; if (v) dir = resolveArg(dir, v); continue; }
        if (t.startsWith('--work-tree=')) { globals.push(t); dir = resolveArg(dir, t.slice(12)); continue; }
        if (t === '--work-tree') { globals.push(t); const v = toks[++i]; if (v) dir = resolveArg(dir, v); continue; }
        if (t.startsWith('--git-dir=')) { gitDir = resolveArg(dir, t.slice(10)); continue; }
        if (t === '--git-dir') { const v = toks[++i]; if (v) gitDir = resolveArg(dir, v); continue; }
        if (t === '-c') { globals.push(t); const v = toks[++i]; if (v) configs.push(unwrap(v)); continue; }
        if (t === '--config-env') { globals.push(t); const v = toks[++i]; if (v) globals.push(unwrap(v)); continue; }
        if (t === '--exec-path' || t === '--namespace') { globals.push(t); i++; continue; }
        if (t.startsWith('-')) { globals.push(t); continue; }   // any other global flag
        // First non-flag word is the subcommand.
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
    while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i])) i++;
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
function rawMergeSegment(segments) {
    for (const seg of segments) {
        const toks = seg.split(/\s+/).filter(Boolean).map((t) => unwrap(t).replace(/["']/g, ''));
        let i = 0;
        let viaEnv = false;
        for (; i < toks.length; i++) {
            const t = toks[i];
            if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === 'command' || t === 'exec') continue;
            if (path.basename(t.replace(/\\/g, '/')) === 'env') { viaEnv = true; continue; }
            if (viaEnv && t.startsWith('-')) continue;
            break;
        }
        const bin = path.basename(String(toks[i] || '').replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
        if (bin !== 'gh') continue;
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
function currentBranch(dir) {
    try {
        // trusted-git.js, never `git` by bare name: this hook's cwd is the
        // session's folder, which is untrusted.
        const r = require(path.join(__dirname, '..', 'scripts', 'trusted-git.js'))
            .spawnGit(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { encoding: 'utf8', timeout: 3000 });
        return r.status === 0 ? r.stdout.trim() : null;
    } catch {
        return null;
    }
}

/** What a parsed `git push` sends to a default branch, as a short label, or null. */
function defaultBranchPush(g) {
    const positional = [];
    let repoOption = false;
    let options = true;
    let tags = false;
    for (let i = 0; i < g.args.length; i++) {
        const a = g.args[i];
        if (options && a === '--') { options = false; continue; }
        if (!options) { positional.push(a); continue; }
        if (a === '--all' || a === '--mirror' || a === '--branches') return a;
        if (a === '--tags') { tags = true; continue; }
        if (a === '--repo' || a.startsWith('--repo=')) {
            const value = a === '--repo' ? g.args[++i] : a.slice(7);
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
    let cur;
    const branchOf = (name) => (name === 'HEAD' || name === '@' ? (cur === undefined ? (cur = currentBranch(g.dir)) : cur) : name);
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
    if (tags) return null; // --tags alone does not send the current branch.
    const head = branchOf('HEAD');
    if (!head) return 'an unknown destination (current branch unreadable)';
    return DEFAULT_BRANCHES.has(head) ? `${head} (the branch checked out in ${g.dir})` : null;
}

const CURRENT_BRANCH = /\$\(\s*git (?:branch --show-current|(?:rev-parse --abbrev-ref|symbolic-ref --short) HEAD)\s*\)/g;
const PUSH_WORD = /\bpush\b/;
const SHELL = /^(?:(?:ba|z|da|k)?sh|pwsh|powershell|cmd)$/;
const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', 'coproc']);
// Commands that run the rest of their words, with the options of theirs that take a value.
const LAUNCHERS = new Map([
    ['timeout', ['-s', '--signal', '-k', '--kill-after']], ['gtimeout', ['-s', '--signal', '-k', '--kill-after']],
    ['setsid', []], ['stdbuf', ['-i', '-o', '-e']], ['ionice', ['-c', '-n', '-p']], ['doas', ['-u', '-C']],
    ['winpty', []], ['unbuffer', []], ['caffeinate', ['-t', '-w']], ['chronic', []],
]);
const FIND_RUNS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// Commands that read or label a file and leave no copy of it under another name.
const NO_COPY = new Set(['cat', 'chmod', 'rm', 'ls', 'wc', 'head', 'tail', 'grep', 'gh', 'git', 'test', '[', '[[', 'echo', 'printf']);

/** Where the command word is, from `i` on, past keywords, wrappers and launchers. */
function commandStart(toks, i) {
    for (;;) {
        i += skipWrappers(toks.slice(i));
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
    if (commandName(toks[starts[0]]) === 'find') {
        toks.forEach((t, k) => { if (FIND_RUNS.has(t)) starts.push(commandStart(toks, k + 1)); });
    }
    return starts.filter((k) => k < toks.length);
}

/** Every value this command gives each variable, and the variables whose value can hold a push. */
function assignedValues(segs) {
    const values = new Map();
    const usedBy = new Map();
    const queue = [];
    for (const { text } of segs) {
        const toks = text.split(/\s+/);
        let i = /^(?:export|declare|local|readonly|typeset)$/.test(toks[0]) ? 1 : 0;
        for (; i < toks.length; i++) {
            const m = toks[i].match(/^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/);
            if (!m) { if (toks[i].startsWith('-')) continue; break; }
            const [, name, appended, value] = m;
            if (!values.has(name)) values.set(name, []);
            values.get(name).push(appended ? '$' : value);
            if (PUSH_WORD.test(unescapeWord(unwrap(value)))) queue.push(name);
            for (const [, used] of value.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
                if (!usedBy.has(used)) usedBy.set(used, []);
                usedBy.get(used).push(name);
            }
        }
    }
    const pushes = new Set();
    while (queue.length) {
        const name = queue.pop();
        if (pushes.has(name)) continue;
        pushes.add(name);
        queue.push(...(usedBy.get(name) || []));
    }
    return { values, holdsPush: (text) => [...text.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)].some((m) => pushes.has(m[1])) };
}

/**
 * Whether this command writes a push into a file and also runs that file. The push is read
 * from what is written, not from the whole command: `bash build.sh > log; git push origin
 * claude/x` writes no push. A run of a different file counts only when a copy is possible.
 */
function runsWrittenPush(segs, cwd, depth) {
    const files = new Set();
    const wordsOf = (seg) => seg.text.split(/\s+/).filter(Boolean);
    const commandOf = (toks) => commandName(toks[commandStart(toks, 0)]);
    const base = (file) => unwrap(file).split(/[/\\]/).pop();
    // `{ ...; } > file` and `done > file` hold their text in the commands before them.
    const block = (seg) => /^(?:done|fi|esac)?$/.test(seg.text);
    const saysPush = (seg) => PUSH_WORD.test(unescapeWord(unwrap(seg.text)).replace(/\.push\b/g, ''))
        || (PUSH_WORD.test(unescapeWord(seg.stdin)) && !!subagentDefaultPush(seg.stdin, cwd, depth + 1));
    const pushGroups = new Set(segs.filter(saysPush).map((seg) => seg.group));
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
    const isRun = (file) => copied || unknown(base(file)) || files.has(base(file)) || [...files].some(unknown);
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
function judgeGit(text, here, mentionsPush, vars, guess) {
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
    const gitEnv = g.env.some((a) => /^GIT_(?:DIR|WORK_TREE|CONFIG_[A-Z0-9_]+)=/i.test(a));
    const aliasInvocation = g.configs.some((c) => c.toLowerCase().startsWith(`alias.${g.sub}=`))
        || (configEnv && g.globals.some((a) => /alias\./i.test(a)))
        || (gitEnv && PUSH_WORD.test(text));
    if ((g.sub === 'push' || aliasInvocation) && (g.gitDir || g.globals.some((a) => /^--work-tree(?:=|$)/.test(a))
        || configEnv || gitEnv || unsafeConfig)) {
        return { target: 'an unknown destination (repository or push configuration override)', dir: g.dir };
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
    const hit = defaultBranchPush(g);
    return hit ? { target: hit, dir: g.dir } : null;
}

/** The first place a subagent's command pushes a default branch, or null. Tracks `cd` like the role check. */
function subagentDefaultPush(command, cwd, depth = 0) {
    // Asking git for the checked-out branch gives the branch HEAD resolves to, in the same folder.
    if (!/\s(?:-C|--git-dir|--work-tree)\b/.test(command)) command = command.replace(CURRENT_BRANCH, 'HEAD');
    let here = cwd;
    const unreadable = (why) => ({ target: `an unknown destination (${why})`, dir: here });
    if (depth > 3) return unreadable('a push written several scripts deep');
    const mentionsPush = PUSH_WORD.test(unescapeWord(command).replace(/["']/g, ''))
        || command.includes("$'") || /\{[^{}\s]*(?:,|\.\.)[^{}\s]*\}/.test(command);
    const segs = scanCommand(command);
    const vars = assignedValues(segs);
    const pushIn = (text) => PUSH_WORD.test(unescapeWord(unwrap(text)).replace(/["']/g, '')) || vars.holdsPush(text);
    for (const seg of segs) {
        const moved = cdTarget(seg.text, here);
        if (moved) { here = moved; continue; }
        const toks = seg.text.split(/\s+/).filter(Boolean);
        // The string a `bash -c` runs is not read for its destination: a push inside one fails closed.
        const inner = shellCommandString(toks);
        if (inner !== null && pushIn(inner)) return unreadable('a push inside a shell -c string');

        const starts = commandStarts(toks);
        for (const k of starts) {
            const name = commandName(toks[k]);
            const rest = toks.slice(k + 1).join(' ');
            const before = toks.slice(0, k).join(' ');
            // git also runs `push` from a program of its own.
            if (name === 'git-push') {
                const hit = judgeGit(`${before} git push ${rest}`, here, mentionsPush, vars, false);
                if (hit) return hit;
            }
            // A command word the shell fills in: judge each value this command gives it, or git when there is none.
            if (!/[$`*?]/.test(name) && !/^.*\[.+\]/.test(name)) continue;
            const known = vars.values.get((toks[k].match(/^\$([A-Za-z_][A-Za-z0-9_]*)$/) || [])[1]) || ['$'];
            if (vars.holdsPush(toks[k]) && known.some((v) => v.includes('$'))) return unreadable('shell expansion in a push');
            for (const value of new Set(known)) {
                const guess = /[$`]/.test(value);
                const hit = judgeGit(`${before} ${guess ? 'git' : unwrap(value)} ${rest}`, here, mentionsPush, vars, guess);
                if (hit) return hit;
            }
        }

        if (parseGitSegment(seg.text, here)) {
            const hit = judgeGit(seg.text, here, mentionsPush, vars, false);
            if (hit) return hit;
            continue;
        }
        if (inner !== null) continue;
        const names = starts.map((k) => commandName(toks[k]));
        const shell = names.some((n) => SHELL.test(n));
        const sourced = starts.some((k) => toks[k] === '.' || toks[k] === 'source');
        const indirect = shell || names.some((n) => /^(?:eval|xargs|watch)$/.test(n))
            || (commandName(toks[0]) === 'env' && toks.some((t) => /^(?:-S|--split-string)(?:=|$)/.test(t)));
        // A shell that opens the command is refused beside any pipe or heredoc. One that a keyword or a
        // launcher starts is refused only when a push is in its own pipeline or on its stdin.
        const opens = SHELL.test(commandName(toks[skipWrappers(toks)]));
        const fed = () => segs.some((other) => other.group === seg.group && (pushIn(other.text) || pushIn(other.stdin)));
        if (indirect && (pushIn(seg.text) || (opens && mentionsPush && /<<|\|/.test(command)) || (shell && fed()))) {
            return unreadable('a push passed to a shell or indirect command');
        }
        if (((shell || sourced) && seg.text.includes(PROCESS_SUB) && pushIn(command))
            || (sourced && (pushIn(seg.stdin) || (/(?:^|\s)\/(?:dev|proc)\//.test(seg.text) && fed())))) {
            return unreadable('a push passed to a shell or indirect command');
        }
    }
    if (mentionsPush && runsWrittenPush(segs, here, depth)) return unreadable('a push written to a file that this command runs');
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
            const hit = rawMergeSegment(commandSegments(command.replace(/\{(owner|repo|branch)\}/g, '$1')));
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

    const segments = commandSegments(command);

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
    let here = cwd;                       // moves with each `cd` segment
    for (const seg of segments) {
        const moved = cdTarget(seg, here);
        if (moved) { here = moved; continue; }
        const g = parseGitSegment(seg, here);
        if (!g || !BLOCKED_SUBCOMMANDS.has(g.sub)) continue;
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
