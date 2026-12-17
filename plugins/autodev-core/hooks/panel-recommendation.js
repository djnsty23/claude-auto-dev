#!/usr/bin/env node
'use strict';

// PreToolUse on AskUserQuestion, wrap_up and start_session. rules/options-protocol.md requires that every
// question block mark one option (Recommended); a block without one is a menu,
// and a menu pushes the ranking work back onto the reader.
//
// Why this exists as a gate rather than a note in the rule. Measured 2026-08-26
// over 242 transcripts and 1732 questions: 205 questions carried no mark at all,
// running at 12% across the last seven days and still firing that morning. The
// rule has been written down the whole time. Writing it down again is not the
// missing piece.
//
// Exit 2 rather than an advisory, because PreToolUse stderr is the only channel
// that reaches the model in time to fix THIS panel. The cost of a hit is one
// retry before the user sees anything; the cost of an advisory is a panel that
// ships wrong and gets corrected next time, which is what the rule already does.
//
// It fails OPEN on every internal error. This ships installed, so a defect here
// would suppress panels in someone else's session until they reinstall, and a
// missing recommendation is a style breach while a swallowed panel is a broken
// turn. Same reasoning as pre-tool-filter's private-name block.
//
// Kill switch: AUTODEV_PANEL_CHECK=off. Present because the convention is this
// marketplace's, not every installer's, and nobody should have to fork a plugin
// to disagree with a house style.
//
// ---------------------------------------------------------------------------
// SECOND JOB, added 2026-09-02: the AWAY branch.
//
// `[measured 2026-09-02 01:06]` one session sat 50 minutes on "main is red and
// PR #83 is the green fix. Merge it?" while `list_sessions` already showed that
// PR MERGED. The question was moot and nothing could notice, because a worker
// with a question and no operator has exactly one legal move today, and it is
// stop.
//
// This hook is the enforcement point rather than a new one, for a reason that
// is structural: it ALREADY parses every outgoing panel and already knows which
// option is recommended. A second hook would have to re-derive both, and two
// mechanisms pointed at the same behaviour is what produced the contradiction
// this replaces — `rule-options-protocol` is always-on and tells every worker to
// end a substantive turn with a panel, while `brain-panels.js` wrote
// `AskUserQuestion` into `permissions.deny` so raising one was impossible.
//
// ORDER IS DELIBERATE: the recommendation check runs FIRST. Branch 2 says "take
// the recommended option", and a panel with no mark has none to take. Under an
// active AWAY a panel is therefore made well-formed first, then self-resolved.
//
// SEPARATE KILL SWITCH, AUTODEV_AWAY_CHECK=off. Folding it into
// AUTODEV_PANEL_CHECK would mean that turning off a house STYLE rule silently
// turns off a coordination MECHANISM — absent coverage arriving disguised as a
// preference. Two switches, each doing one thing.
//
// Fails open like everything else here: if the state cannot be read, the panel
// goes to the operator, which is the safe direction. Three of the four AWAY
// states mean "ask" for the same reason.
//
// ---------------------------------------------------------------------------
// THIRD JOB, added 2026-10-29: the other ask channels.
//
// `[measured 2026-10-29]` the Brain held every panel under AWAY and still asked.
// It ended turns with a next-step question (wrap_up `ask` and `actions`), once
// with `blocked: true` at 21:12Z, and the fleet waited on the operator all
// night. A start_session waits for a click on "Allow Claude to start another
// session?", in bypassPermissions too. Holding only AskUserQuestion moved the
// question, it did not remove it.
//
// Same state, same switch, same fail-open: under an active AWAY a wrap_up that
// carries a question and every start but an own_initiative card are held. A
// recap-only wrap_up and a proposal card wait on nobody, so they pass. In a
// session that is not the Brain (brain-role.json), the message routes the held
// question to the Brain by id: the operator's standing order is that every
// question goes there while he is away.
//
// ---------------------------------------------------------------------------
// FOURTH JOB, added 2026-12-09: the decision proxy.
//
// `[measured 2026-12-09]` on 29 held-out reversible panels, an Opus subagent
// given the operator's decision profile cost 18.3 (wrong = 3, escalated = 1)
// against 21 for always taking the recommendation. With the screen below in
// front, which sends 5 of those 29 to the operator, the proxy costs 20.3: a
// small edge, inside the noise at n=29. The screen's gain is safety: it holds
// 19 of 23 held-out ASK questions out of the proxy (the first cut held 16).
// The screen's second cut was narrowed after reading that set, so these
// figures are partly fitted to it; the proxy ledger's weekly check is the
// clean measure. Branch 2 used to take the recommendation, so under an active
// AWAY with the proxy armed it now sends each reversible question to it.
//
// Opt-in by file: the proxy runs only when <proxy dir>/profile.md, PROMPT.md and
// log.js (the ledger, which also holds the Fable cap) all exist. Without them,
// or with the kill switch AUTODEV_PROXY=off, branch 2 is exactly what it was:
// take the recommendation. The ASK screen is part of the proxy and runs only
// when it is armed, so an installer with no proxy sees no change.
//
// The proxy may pick ANY label, not only the recommended one, so a question
// whose second option deploys or pays must not reach it. Two layers keep it
// out: a keyword screen run HERE over the question, header and option labels,
// so the model never receives a proxy instruction for a flagged question, and
// the proxy prompt's own exclusion list for what the keywords miss. Each proxy
// line also restates the classes, so the session makes that call too.
// Descriptions are not screened: options-protocol makes every description
// state its cost, so they would flag every panel. A false positive sends a
// question to branch 3, which is the safe direction.

const LABEL_MARK = /\s*\(recommended\)\s*$/i;   // "Do the thing (Recommended)"
const DESC_MARK = /^\s*\(recommended\)/i;       // "(Recommended) Because ..."

// Anchored on purpose, both of them. An unanchored /\(recommended\)/ scores a
// description that merely DISCUSSES the convention as a mark, and panels about
// panels are exactly what this repo produces.
function isMarked(option) {
    if (!option || typeof option !== 'object') return false;
    return LABEL_MARK.test(String(option.label || '').trim())
        || DESC_MARK.test(String(option.description || '').trim());
}

function unmarkedQuestions(questions) {
    const bad = [];
    for (let i = 0; i < questions.length; i += 1) {
        const q = questions[i];
        const options = (q && q.options) || [];
        // A question with fewer than two options has no ranking to express.
        if (!Array.isArray(options) || options.length < 2) continue;
        if (!options.some(isMarked)) {
            bad.push({ index: i + 1, question: String((q && q.question) || '').slice(0, 90) });
        }
    }
    return bad;
}

/** The option a session should take under branch 2: the marked one, else #1. */
function recommendedOption(question) {
    const options = (question && question.options) || [];
    if (!Array.isArray(options) || !options.length) return null;
    return options.find(isMarked) || options[0];
}

/**
 * The AWAY branch. Returns 0 to let the panel through, or 2 having written the
 * decision the session should take instead.
 *
 * Every failure path returns 0. A panel reaching the operator is the safe
 * outcome; a panel swallowed by a defect in here is a turn nobody can finish.
 */
/** The active AWAY state, or null for every other state and every failure. */
function activeAway() {
    if (String(process.env.AUTODEV_AWAY_CHECK || '').toLowerCase() === 'off') return null;
    let state;
    try {
        // Sibling module inside this same plugin, resolved from __dirname, so
        // this is not the untrusted-path case pre-tool-filter reads as text.
        ({ readAwayState: state } = require('../scripts/away-state.js'));
        state = state();
    } catch {
        return null;   // cannot read the state -> the operator can be asked
    }
    return state && state.state === 'active' ? state : null;
}

// The classes a proxy may never answer, matched on the question, header and labels.
// Each stem takes its inflections (\w*), accepting false positives: they only reach the operator.
// The second cut (merge, ship, push, land, renew, plan, key, overwrite, remove, text, client and
// others) came from an opus review that sampled real panels the first cut let through. Words that
// also name ordinary design choices (live, ship, push, land, plan, trial, text, remove, client) match
// only in their risky sense, so "Live Mix layout", "landing page", "text size", "client component"
// and "rotate the card" stay with the proxy. tooling/test-panel-proxy.js holds both sides.
const ASK_CLASSES = [
    ['money', /\b(pric\w*|invoic\w*|bill(s|ed|ing)?|paid|pay|pays|paying|payments?|payouts?|purchas\w*|buy\w*|bought|subscri\w*|refund\w*|stripe|tax(es)?|budget\w*|spend\w*|spent|credits?|upgrad\w*|charg(e|es|ed|ing)|fees?|checkout|renew\w*|(paid|pro|annual|monthly|yearly|team|business|premium|plus|max) plans?|(free|paid) trials?|trials? (ends?|expir\w*|period))\b|[$€£]\s?\d/i],
    ['credentials', /\b(password\w*|passkeys?|passphrases?|credentials?|api[ -]?keys?|tokens?|secrets?|log ?ins?|logg(ed|ing) in|sign(ed|ing)?[ -]?(in|up)|oauth|sso|auth\w*|2fa|mfa|otp|accounts?|ssh|certificates?|permissions?|keys?)\b/i],
    ['production data', /\b(prod|production|databases?|db|migrat\w*|delet\w*|drop|dropp\w*|truncat\w*|wip(e|es|ed|ing)|purg\w*|irreversible|rows?|backfill\w*|overwrit\w*|supabase|remov\w* (\w+ ){0,3}(rows?|records?|users?|customers?|accounts?|data|files?))\b/i],
    ['deploy', /\b(deploy\w*|promot\w*|dns|domains?|go(es|ing)? live|live (site|sites|data|users?|db|database|traffic|environment|server)|releas\w*|rollouts?|roll(ing)? out|rollbacks?|merg\w*|ship(s|ped|ping)? (it|this|that|them|to|now|today|tonight)|push(es|ed|ing)? (it|this|that|them|to|straight|now)|fast-forward\w*|land(s|ed)?|vercel)\b/i],
    ['message to people', /\b(send\w*|sent|e-?mail\w*|messag\w*|post|posts|posted|posting|publish\w*|repl(y|ies|ied|ying)|dms?|whatsapp|slack|tweet\w*|invit\w*|outreach|notif\w*|deliver(ed|ing|y)?|text(s|ed|ing)? (him|her|them|it|the (link|team|client|user|users))|sms|clients?(?![- ]?(side|component|bundle|code|js)))\b/i],
];

/** The ASK class a question falls in, or null. Errs toward a class: that sends it to the operator. */
function askClass(question) {
    const q = question || {};
    const labels = (Array.isArray(q.options) ? q.options : []).map((o) => (o && o.label) || '');
    const text = [q.question, q.header].concat(labels).map((s) => String(s || '')).join(' \n ');
    for (const [name, re] of ASK_CLASSES) if (re.test(text)) return name;
    return null;
}

/** The proxy folder when it is armed, else null. Any failure is null: branch 2 stays as it was. */
function proxyDir(env = process.env) {
    if (String(env.AUTODEV_PROXY || '').toLowerCase() === 'off') return null;
    try {
        const fs = require('fs');
        const path = require('path');
        const dir = env.AUTODEV_PROXY_DIR
            || path.join(env.CLAUDE_CONFIG_DIR || path.join(require('os').homedir(), '.claude'), 'autodev', 'proxy');
        return ['profile.md', 'PROMPT.md', 'log.js'].every((f) => fs.existsSync(path.join(dir, f))) ? dir : null;
    } catch {
        return null;
    }
}

function proxyBlock(dir) {
    const path = require('path');
    const log = JSON.stringify(path.join(dir, 'log.js'));
    return 'PROXY, for every question marked "proxy" above (operator\'s pick, 2026-12-09):\n'
        + `  a. One Agent call, model "opus", with ${JSON.stringify(path.join(dir, 'PROMPT.md'))} and\n`
        + '     ONLY the questions marked "proxy" pasted after it. Never paste an ASK-class one.\n'
        + '     It returns labels or ASK_ANDY, with a confidence.\n'
        + '  b. Confidence 0.7 or more: take its labels.\n'
        + `  c. Below 0.7: run \`node ${log} --fable-reserve\` BEFORE any Fable call. Only\n`
        + '     exit 0 AND a printed FABLE_SLOT_TAKEN took a slot: then run the same prompt\n'
        + '     on model "fable" and take its answer. Anything else (no slot left, an\n'
        + '     error, a missing file, no token): ASK_ANDY.\n'
        + '  d. The call failed, or returned no labels or no confidence: ASK_ANDY.\n'
        + '  e. ASK_ANDY goes to branch 3.\n'
        + `  f. Log every answer: node ${log} --question "<text>" --answer "<labels>"\n`
        + '     --confidence <n> --rule "<n>" [--fable]\n';
}

function awayBranch(questions, sessionId) {
    const state = activeAway();
    if (!state) return 0;
    ledgerHeld(sessionId, `panel held while away: ${String((questions[0] && questions[0].question) || '').slice(0, 150)}`);

    const mins = Math.max(0, Math.round((state.msRemaining || 0) / 60000));
    const proxy = proxyDir();
    let proxied = 0;
    const picks = questions.map((q, i) => {
        const opt = recommendedOption(q);
        const head = `  question ${i + 1}: ${String((q && q.question) || '').slice(0, 80)}\n`;
        if (proxy) {
            const cls = askClass(q);
            if (cls) return head + `    -> ASK class (${cls}): not for the proxy. Branch 3, record it BLOCKED.`;
            proxied += 1;
            return head + `    -> proxy (recommended: ${opt ? String(opt.label || '').slice(0, 60) : 'none'}, ASK_ANDY means branch 3)\n`
                + '       If any option pays, deploys, messages people, touches credentials or\n'
                + '       production data, it is branch 3 instead: do not send it to the proxy.';
        }
        return head + `    -> take: ${opt ? String(opt.label || '').slice(0, 80) : '(no options — decide and log it)'}`;
    });

    process.stderr.write(
        `Panel held: the operator declared AWAY until ${state.until} (${mins} min left).\n`
        + (state.words ? `Their words: ${state.words.split('\n')[0].slice(0, 160)}\n` : '')
        + '\n'
        + brainRoute(sessionId)
        + 'Do not wait. Resolve it here, by branch:\n'
        + '  1. Covered by a standing rule or order -> act, log, continue.\n'
        + (proxied
            ? '  2. Reversible and not covered -> the proxy answers it (PROXY below). Log\n'
                + '     its answer with the branch label in DECISIONS-<date>.md, and continue.\n'
            : '  2. Reversible and not covered -> take the option below, log it with the\n'
                + '     branch label in DECISIONS-<date>.md, and continue.\n')
        + '  3. IRREDUCIBLE -> money, production rows, deletes of unmeasured shared\n'
        + '     state, or taste on a daily surface. Write it to the queue as BLOCKED,\n'
        + '     send the four-part idle message, and take the NEXT queue item.\n'
        + '     Blocked on one item is not idle.\n'
        + '\n'
        + picks.join('\n') + '\n'
        + '\n'
        + (proxied ? proxyBlock(proxy) + '\n' : '')
        + `Branch 2 errs toward stopping, not toward damage: over 1,389 answered panels\n`
        + 'the only class rejected at a high rate is a recommended PAUSE (43% vs 9%).\n'
        + `This hook cannot judge reversibility — that call is yours, and branch 3 is\n`
        + 'the list above, verbatim.\n'
        + `Read: ${state.file}. Set AUTODEV_AWAY_CHECK=off to disable this branch.\n`
    );
    return 2;
}

const WRAP_UP = 'mcp__ccd_turn__wrap_up';
const START_SESSION = 'mcp__ccd_session__start_session';

/** What a non-panel call would ask the operator, or null when it asks nothing. */
function askIn(name, input) {
    if (name === WRAP_UP) {
        const asks = input.blocked === true
            || (typeof input.ask === 'string' && input.ask.trim() !== '')
            || (Array.isArray(input.actions) && input.actions.length > 0);
        return asks ? 'a next-step question' : null;
    }
    // Every start but a proposal card opens "Allow Claude to start another session?", and
    // `[measured 2026-10-29]` it does so under bypassPermissions too. own_initiative only
    // renders a card, so it waits on nobody.
    if (name === START_SESSION && input.initiation !== 'own_initiative') return 'a session start';
    return null;
}

/** The Brain's role file, or null. Read only to route a held question; any failure is null. */
function brainRole(env = process.env) {
    try {
        const fs = require('fs');
        const path = require('path');
        const dir = env.CLAUDE_CONFIG_DIR || path.join(require('os').homedir(), '.claude');
        const r = JSON.parse(fs.readFileSync(env.AUTODEV_BRAIN_ROLE_FILE || path.join(dir, 'brain-role.json'), 'utf8'));
        return r && r.role === 'brain' && typeof r.session_id === 'string' ? r : null;
    } catch {
        return null;
    }
}

/** Where a held question goes: a session that is not the Brain hands it to the Brain. */
function brainRoute(sessionId) {
    const role = brainRole();
    if (!role) return '';
    if (sessionId && sessionId === role.session_id) return '';
    const to = typeof role.desktop_session_id === 'string' ? role.desktop_session_id : role.session_id;
    return 'This session is not the Brain. Send the question or the brief to the Brain\n'
        + `with mcp__ccd_session_mgmt__send_message to ${to}, then keep working on\n`
        + 'everything it does not block. The Brain decides or parks it.\n\n';
}

/**
 * Record a held ask in the fleet ledger, so the Brain sees it at rank 2 without
 * reading this session. The recap-only wrap_up the hold asks for keeps it: only
 * a Brain ack, a CLI status or a new ask replaces it. A fixture
 * id writes nothing, and any failure is swallowed: the hold above must still fire.
 */
function ledgerHeld(sessionId, what) {
    try {
        if (typeof sessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) return;
        const ledger = require('../scripts/fleet-ledger.js');
        const host = process.env.CLAUDE_CODE_HOST_SESSION_ID;
        ledger.append({
            type: 'status', source: 'held-ask', sessionId,
            hostId: typeof host === 'string' && ledger.HOST.test(host) ? host : null,
            state: 'blocked', blocked: true, held: true, blockedOn: 'brain',
            ask: String(what).slice(0, 200),
        });
    } catch { /* the ledger never decides whether a hold fires */ }
}

function heldAsk(name, what, sessionId, detail) {
    const state = activeAway();
    if (!state) return 0;
    ledgerHeld(sessionId, `held while away: ${detail || what}`);
    const mins = Math.max(0, Math.round((state.msRemaining || 0) / 60000));
    const redo = name === WRAP_UP
        ? 'Send wrap_up again with the recap alone: no ask, no actions, no blocked.\n'
            + 'Decide the question yourself by the branches below, put the decision in\n'
            + 'the recap, and end the turn without a question in your closing text.\n'
        : 'A start waits for the operator to click Allow. Queue the work on the\n'
            + 'headless channel (scripts/unattended-worker.js enqueue), which needs no\n'
            + 'click, do it here, or propose it with "own_initiative".\n';
    process.stderr.write(
        `Ask held: the operator declared AWAY until ${state.until} (${mins} min left),\n`
        + `and this call carries ${what} that waits for an answer nobody can give.\n`
        + (state.words ? `Their words: ${state.words.split('\n')[0].slice(0, 160)}\n` : '')
        + '\n' + brainRoute(sessionId) + redo + '\n'
        + '  1. Covered by a standing rule or order -> act, log, continue.\n'
        + '  2. Reversible and not covered -> take the recommended choice, log it in\n'
        + '     DECISIONS-<date>.md, and continue.\n'
        + '  3. IRREDUCIBLE -> money, production rows, deletes of unmeasured shared\n'
        + '     state, or taste on a daily surface. Record it as BLOCKED and take the\n'
        + '     next queue item.\n'
        + `Read: ${state.file}. Set AUTODEV_AWAY_CHECK=off to disable this branch.\n`
    );
    return 2;
}

function main(raw) {
    const styleOff = String(process.env.AUTODEV_PANEL_CHECK || '').toLowerCase() === 'off';

    let payload;
    try { payload = JSON.parse(raw); } catch { return 0; }

    const name = payload && (payload.tool_name || payload.toolName);
    const input = (payload && (payload.tool_input || payload.toolInput)) || {};
    if (name !== 'AskUserQuestion') {
        const what = typeof input === 'object' ? askIn(name, input) : null;
        const detail = name === WRAP_UP && typeof input.ask === 'string' && input.ask.trim() ? input.ask.trim() : null;
        return what ? heldAsk(name, what, payload.session_id, detail) : 0;
    }

    const questions = input.questions;
    if (!Array.isArray(questions) || !questions.length) return 0;

    // The mark first: branch 2 says take the RECOMMENDED option, so a panel
    // with none has nothing to take. Make it well-formed, then self-resolve.
    const bad = styleOff ? [] : unmarkedQuestions(questions);
    if (!bad.length) return awayBranch(questions, payload.session_id);

    const lines = bad.map((b) => `  question ${b.index}: ${b.question}`);
    process.stderr.write(
        'Panel blocked: ' + bad.length + ' of ' + questions.length
        + ' question(s) mark no option (Recommended).\n'
        + lines.join('\n') + '\n\n'
        + 'rules/options-protocol.md: mark option #1 of every question, with the\n'
        + 'reason in its first clause. Put "(Recommended)" at the end of the label\n'
        + 'or at the start of that option\'s description, then send the panel again.\n'
        + 'Set AUTODEV_PANEL_CHECK=off to disable this check.\n'
    );
    return 2;
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { buf += d; });
process.stdin.on('end', () => {
    let code = 0;
    try { code = main(buf); } catch { code = 0; }   // fail open, always
    process.exit(code);
});
process.stdin.on('error', () => process.exit(0));
