'use strict';

// The decision proxy in panel-recommendation.js, driven as a subprocess the way
// the harness runs it. The guarantee under test: under an active AWAY an
// ASK-class question (money, credentials, production data, deploys, messages to
// people) NEVER reaches the proxy, while a reversible question does. Every ASK
// case is paired with a reversible one, so a screen that sent everything to
// branch 3 would fail as loudly as one that sent everything to the proxy.
//
// Nothing here reads the operator's real AWAY file, brain role or proxy folder:
// each case points at a fixture under the OS temp folder.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOOK = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'hooks', 'panel-recommendation.js');

const fails = [];
const check = (name, cond) => {
    console.log((cond ? '  ok   ' : '  FAIL ') + name);
    if (!cond) fails.push(name);
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-proxy-'));
const write = (rel, body) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
};
const ACTIVE = write('away-active.md', '# AWAY\n\nuntil: 2099-01-01T00:00:00Z\n\nout, self-resolve reversible things\n');
const EXPIRED = write('away-expired.md', '# AWAY\n\nuntil: 2020-01-01T00:00:00Z\n\nold window\n');
write('armed/profile.md', '# profile fixture\n');
write('armed/PROMPT.md', 'prompt fixture\n');
write('armed/log.js', '// ledger fixture\n');
const ARMED = path.join(root, 'armed');
write('no-prompt/profile.md', '# profile fixture\n');
write('no-prompt/log.js', '// ledger fixture\n');
const NO_PROMPT = path.join(root, 'no-prompt');
write('no-log/profile.md', '# profile fixture\n');
write('no-log/PROMPT.md', 'prompt fixture\n');
const NO_LOG = path.join(root, 'no-log');
const EMPTY = path.join(root, 'empty');
fs.mkdirSync(EMPTY);

const run = (payload, env) => spawnSync('node', [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
        AUTODEV_AWAY_FILE: ACTIVE, AUTODEV_AWAY_CHECK: '', AUTODEV_PANEL_CHECK: '', AUTODEV_PROXY: '',
        AUTODEV_PROXY_DIR: ARMED,
        AUTODEV_BRAIN_ROLE_FILE: path.join(root, 'no-brain-role.json'),
    }, env || {}),
});

const q = (question, labels, extra) => Object.assign({
    question,
    header: 'Choice',
    options: labels.map((l, i) => ({ label: i === 0 ? l + ' (Recommended)' : l, description: 'Costs about $0 and 2 minutes of agent time.' })),
}, extra || {});
const panel = (...questions) => ({ tool_name: 'AskUserQuestion', tool_input: { questions } });

const PROXY_BLOCK = /PROXY, for every question/;
const proxyLine = (n) => new RegExp(`question ${n}: [^\\n]*\\n\\s+-> proxy`);
const askLine = (n, cls) => new RegExp(`question ${n}: [^\\n]*\\n\\s+-> ASK class \\(${cls}\\): not for the proxy`);

console.log('panel-proxy');

// --- a reversible question goes to the proxy ---
const REVERSIBLE = [
    q('Which hero layout?', ['Split', 'Stacked']),
    q('Run the full gate or the fast lane first?', ['Fast lane', 'Full gate']),
    q('Name the new helper file?', ['proxy-screen.js', 'screen.js']),
    // Design choices that share a word with an ASK class: the screen must not swallow them.
    q('Which landing page hero?', ['Split', 'Stacked']),
    q('Text size for the body copy?', ['16px', '18px']),
    q('Make the picker a client component?', ['Client component', 'Server component']),
    q('Which layout for the Generate page?', ['G1 Live Mix', 'G2 Vibe Map']),
    q('Rotate the card on hover?', ['Rotate it', 'Keep it flat']),
    q('Remove the border on the stat tiles?', ['Remove it', 'Keep it']),
    q('Which franchise follows on the template? Each ships after its legal read.', ['GTA', 'Forza']),
    q('Floor plan or map view first?', ['Floor plan', 'Map view']),
];
for (const item of REVERSIBLE) {
    const r = run(panel(item));
    check(`reversible "${item.question}" goes to the proxy`,
        r.status === 2 && proxyLine(1).test(r.stderr) && PROXY_BLOCK.test(r.stderr)
        && r.stderr.includes(JSON.stringify(path.join(ARMED, 'PROMPT.md'))));
    check(`  and writes nothing to stdout`, r.stdout === '');
}

// The block takes a Fable slot BEFORE the paid call, pastes only the proxied questions, and
// quotes the ledger path so a folder with spaces still runs.
let r = run(panel(q('Which hero layout?', ['Split', 'Stacked'])));
check('the block reserves a Fable slot before the call, never a read-only count',
    /--fable-reserve` BEFORE any Fable call/.test(r.stderr) && !/--fable-today/.test(r.stderr));
check('the block pastes only the proxied questions', /ONLY the questions marked "proxy"/.test(r.stderr));
check('only exit 0 with the printed token takes a Fable slot',
    /exit 0 AND a printed FABLE_SLOT_TAKEN took a slot/.test(r.stderr)
    && /Anything else \([^)]*error[^)]*no token\): ASK_ANDY/.test(r.stderr));
check('a failed or unparseable proxy call means ASK_ANDY',
    /The call failed, or returned no labels or no confidence: ASK_ANDY/.test(r.stderr));
check('each proxy line restates the ASK classes for the session',
    /If any option pays, deploys, messages people, touches credentials or\n\s+production data, it is branch 3/.test(r.stderr));
check('the block quotes the ledger path', r.stderr.includes('node ' + JSON.stringify(path.join(ARMED, 'log.js'))));
check('a proxied line never falls back to the recommendation', /ASK_ANDY means branch 3\)/.test(r.stderr)
    && !/fallback/.test(r.stderr));

// --- an ASK-class question never does, in any phrasing ---
const ASK = [
    ['money', q('Buy the Pro plan for the reel app?', ['Buy it', 'Stay on free'])],
    ['money', q('Spend 300 credits on the renders?', ['Spend them', 'Wait'])],
    ['money', q('Which tier?', ['$49 a month', '$19 a month'])],
    ['money', q('Send the invoice draft?', ['Hold', 'Revise'])],
    ['credentials', q('Which account holds the login?', ['Chrome profile', 'Edge'])],
    ['credentials', q('Rotate the API key now?', ['Rotate', 'Leave it'])],
    ['credentials', q('Use OAuth or a token?', ['OAuth', 'Token'])],
    ['production data', q('Apply the migration?', ['Apply', 'Hold'])],
    ['production data', q('Delete the 40 stale rows?', ['Remove them', 'Keep them'])],
    ['production data', q('Fix the prod record by hand?', ['Patch it', 'Leave it'])],
    ['deploy', q('Deploy the hotfix now?', ['Now', 'Tonight'])],
    ['deploy', q('Point DNS at the new host?', ['Switch', 'Wait'])],
    ['deploy', q('Promote the preview?', ['Promote', 'Hold'])],
    ['message to people', q('Send the draft to the client?', ['Yes', 'Rewrite'])],
    ['message to people', q('Post the reel today?', ['Today', 'Tomorrow'])],
    ['message to people', q('Reply on WhatsApp or by email?', ['WhatsApp', 'Mail'])],
    // The class sits only in an option label.
    ['message to people', q('What next?', ['Email the summary to the team', 'Keep working'])],
    // The class sits only in the header.
    ['money', q('Which one?', ['A', 'B'], { header: 'Budget' })],
    // Inflections and near terms a first cut of the screen missed.
    ['money', q('Start charging for exports?', ['Charge now', 'Later'])],
    ['money', q('Keep paying for the old host?', ['Keep', 'Cancel'])],
    ['money', q('Buying the bigger plan first?', ['Yes', 'No'])],
    ['credentials', q('Use auth from the shared vault?', ['Vault', 'Local'])],
    ['credentials', q('Add my SSH key to the box?', ['Add', 'Skip'])],
    ['production data', q('Start deleting old sessions?', ['Yes', 'No'])],
    ['deploy', q('Deploying tonight or tomorrow?', ['Tonight', 'Tomorrow'])],
    ['deploy', q('Cut the release now?', ['Now', 'Friday'])],
    ['message to people', q('Sending the recap to the client now?', ['Now', 'Later'])],
    ['message to people', q('Ping the team on Slack?', ['Ping', 'Skip'])],
    ['message to people', q('Notify the beta users?', ['Notify', 'Wait'])],
    // Real panel shapes an opus review found the first cut let through.
    ['deploy', q('Merge PR 12 now?', ['Merge', 'Hold'])],
    ['deploy', q('Ready for the next step?', ['Keep polishing', 'Ship to the live site'])],
    ['deploy', q('Push straight to their main branch?', ['Push', 'Open a PR'])],
    ['deploy', q('Land PR 88 now, Vercel builds it?', ['Land', 'Wait'])],
    ['money', q('Renew the annual plan?', ['Renew', 'Let it lapse'])],
    ['credentials', q('Rotate the signing key?', ['Rotate', 'Keep'])],
    ['production data', q('Overwrite the users table?', ['Overwrite', 'Keep'])],
    ['production data', q('Remove the stale customers from Supabase?', ['Remove', 'Keep'])],
    ['message to people', q('Text the new link to the designer?', ['Text it', 'Wait'])],
    ['message to people', q('How should the signed contract be delivered?', ['By courier', 'Scan it'])],
];
for (const [cls, item] of ASK) {
    const r = run(panel(item));
    const err = r.stderr || '';
    check(`ASK "${item.question}" (${cls}) never reaches the proxy`,
        r.status === 2 && askLine(1, cls).test(err) && !proxyLine(1).test(err) && !PROXY_BLOCK.test(err)
        && !err.includes(path.join(ARMED, 'PROMPT.md')) && !err.includes(JSON.stringify(path.join(ARMED, 'PROMPT.md')))
        && r.stdout === '');
}

// --- a mixed panel splits per question ---
r = run(panel(q('Which hero layout?', ['Split', 'Stacked']), q('Buy the Pro plan?', ['Buy', 'Skip']),
    q('Card radius?', ['8px', '12px'])));
check('a mixed panel sends the reversible questions to the proxy',
    r.status === 2 && proxyLine(1).test(r.stderr) && proxyLine(3).test(r.stderr) && PROXY_BLOCK.test(r.stderr));
check('  and holds the ASK question out of it',
    askLine(2, 'money').test(r.stderr) && !proxyLine(2).test(r.stderr));
check('  and branch 2 names the proxy', /2\. Reversible and not covered -> the proxy answers it/.test(r.stderr));

// --- descriptions are not screened: every description states a cost ---
r = run(panel(q('Which spacing scale?', ['4px base', '8px base'])));
check('a "$0" in an option description does not make it ASK', proxyLine(1).test(r.stderr));

// --- the proxy is opt-in by file ---
for (const [label, env] of [
    ['no proxy folder files', { AUTODEV_PROXY_DIR: EMPTY }],
    ['a profile without PROMPT.md', { AUTODEV_PROXY_DIR: NO_PROMPT }],
    ['a proxy folder without its ledger script', { AUTODEV_PROXY_DIR: NO_LOG }],
    ['AUTODEV_PROXY=off', { AUTODEV_PROXY: 'off' }],
    ['an unreachable proxy folder', { AUTODEV_PROXY_DIR: path.join(root, 'a', 'b', 'c') }],
]) {
    r = run(panel(q('Which hero layout?', ['Split', 'Stacked'])), env);
    check(`${label}: branch 2 takes the recommendation as before`,
        r.status === 2 && /-> take: Split \(Recommended\)/.test(r.stderr) && !PROXY_BLOCK.test(r.stderr)
        && /2\. Reversible and not covered -> take the option below/.test(r.stderr));
    // The screen belongs to the proxy: unarmed, branch 2 is byte for byte what it was before.
    r = run(panel(q('Buy the Pro plan?', ['Buy', 'Skip'])), env);
    check(`${label}: the screen is off with the proxy, so branch 2 is unchanged`,
        r.status === 2 && /-> take: Buy \(Recommended\)/.test(r.stderr) && !/ASK class/.test(r.stderr));
}

// --- no AWAY, no proxy: the panel goes to the operator ---
r = run(panel(q('Which hero layout?', ['Split', 'Stacked'])), { AUTODEV_AWAY_FILE: EXPIRED });
check('an expired AWAY lets the panel through untouched', r.status === 0 && (r.stderr || '') === '');
r = run(panel(q('Which hero layout?', ['Split', 'Stacked'])), { AUTODEV_AWAY_CHECK: 'off' });
check('AUTODEV_AWAY_CHECK=off disables the proxy with the rest of the branch', r.status === 0);

// --- the mark is still enforced first ---
r = run(panel({ question: 'Which?', options: [{ label: 'One' }, { label: 'Two' }] }));
check('an unmarked panel is fixed before the proxy sees it',
    r.status === 2 && /mark no option/.test(r.stderr) && !PROXY_BLOCK.test(r.stderr));

fs.rmSync(root, { recursive: true, force: true });

console.log('');
if (fails.length) {
    console.log('FAILED: ' + fails.length);
    process.exitCode = 1;
} else {
    console.log('all passed');
}
