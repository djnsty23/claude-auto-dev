'use strict';
// Suite for plugins/autodev-core/hooks/peer-message-budget.js.
//
// The hook refuses the fourth peer message to one session inside an hour. It
// exists because that rule was written twice and broken twice: nine messages
// to one session on 2026-08-25, ten on 2026-09-05, by coordinators that had
// the rule in context. Prose does not enforce.
//
// Driven as a subprocess, the way the hook actually runs, against a synthetic
// transcript whose timestamps this suite controls. The limit and window are
// read OUT OF THE SUBJECT so the suite cannot drift from the thing it grades.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.resolve(__dirname, '..', 'plugins', 'autodev-core', 'hooks', 'peer-message-budget.js');
const { LIMIT, WINDOW_MIN, TOOL, priorSends, READ_CEILING_BYTES } = require(HOOK);

let pass = 0, fail = 0;
function check(label, ok, detail) {
    if (ok) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (detail ? '  (' + detail + ')' : '')); }
}

const TARGET = 'local_target-session-0000';
const OTHER = 'local_other-session-9999';

/** One transcript row holding one send_message tool_use, at `minutesAgo`. */
function sendRow(to, minutesAgo, text, id) {
    const block = { type: 'tool_use', name: TOOL, input: { session_id: to, message: text || 'x' } };
    if (id) block.id = id;
    return JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.now() - minutesAgo * 60000).toISOString(),
        message: { content: [block] },
    });
}

/**
 * The result row a call leaves behind. `isError` true is the shape a PreToolUse
 * DENIAL leaves -- which is what this hook's own refusals look like in the
 * transcript it later reads.
 */
function resultRow(id, minutesAgo, isError, text) {
    return JSON.stringify({
        type: 'user',
        timestamp: new Date(Date.now() - minutesAgo * 60000).toISOString(),
        message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: !!isError, content: text || 'ok' }] },
    });
}

function writeTranscript(rows) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-budget-'));
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, rows.join('\n') + '\n', 'utf8');
    return { dir, file };
}

function run(payload, env) {
    const r = spawnSync('node', [HOOK], {
        input: JSON.stringify(payload), encoding: 'utf8',
        env: Object.assign({}, process.env, { AUTODEV_PEER_BUDGET: '' }, env || {}),
    });
    return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function payloadFor(file, to, message, selfId) {
    const p = { tool_name: TOOL, tool_input: { session_id: to, message: message || 'hello' }, transcript_path: file };
    if (selfId) p.tool_use_id = selfId;
    return p;
}

const cleanups = [];
try {
    // ---- the limit itself, read from the subject ---------------------------
    check('LIMIT is a small positive integer read from the subject', Number.isInteger(LIMIT) && LIMIT >= 1 && LIMIT <= 10, String(LIMIT));
    check('WINDOW_MIN is read from the subject', Number.isInteger(WINDOW_MIN) && WINDOW_MIN > 0, String(WINDOW_MIN));

    // ---- at the limit: blocked -------------------------------------------
    {
        const rows = []; for (let i = 0; i < LIMIT; i++) rows.push(sendRow(TARGET, 5 + i));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('the (LIMIT+1)th message to one session inside the window is BLOCKED', r.code === 2, 'exit ' + r.code);
        check('the block names the recipient', r.err.indexOf(TARGET) !== -1);
        check('the block names the count it measured', new RegExp('number ' + (LIMIT + 1) + ' ').test(r.err), r.err.slice(0, 80));
        check('the block prints the population it scanned', /population: \d+ peer message/.test(r.err));
        check('the block offers the repo as the alternative channel', /REPO/.test(r.err));
    }

    // ---- one under the limit: allowed, and SILENT ------------------------
    {
        const rows = []; for (let i = 0; i < LIMIT - 1; i++) rows.push(sendRow(TARGET, 5 + i));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('one under the limit is allowed', r.code === 0, 'exit ' + r.code);
        check('an allowed send emits ZERO bytes on stdout', r.out === '', JSON.stringify(r.out.slice(0, 40)));
        check('an allowed send emits ZERO bytes on stderr', r.err === '', JSON.stringify(r.err.slice(0, 40)));
    }

    // ---- the window is real: old sends do not count -----------------------
    {
        const rows = []; for (let i = 0; i < LIMIT + 2; i++) rows.push(sendRow(TARGET, WINDOW_MIN + 5 + i));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('sends older than the window are not counted', r.code === 0, 'exit ' + r.code);
    }

    // ---- per RECIPIENT, not global: a broadcast is not a relay -------------
    {
        const rows = []; for (let i = 0; i < LIMIT + 3; i++) rows.push(sendRow(OTHER, 2 + i));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('many sends to a DIFFERENT session do not block this one', r.code === 0,
            'a broadcast to many is the half of coordination that measured well; exit ' + r.code);
    }

    // ---- the deliberate override --------------------------------------------
    {
        const rows = []; for (let i = 0; i < LIMIT; i++) rows.push(sendRow(TARGET, 3 + i));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET, 'urgent, OVERRIDE-BUDGET, one direction change'));
        check('OVERRIDE-BUDGET in the message allows the send', r.code === 0, 'exit ' + r.code);
    }

    // ---- fail OPEN, in every way the world can be surprising ---------------
    {
        const r = run(payloadFor('C:/definitely/not/a/transcript.jsonl', TARGET));
        check('an unreadable transcript allows the send (fails open)', r.code === 0, 'exit ' + r.code);
        check('and says nothing about it', r.out === '' && r.err === '');
    }
    {
        const rows = []; for (let i = 0; i < LIMIT; i++) rows.push(sendRow(TARGET, 3 + i));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run({ tool_name: 'Bash', tool_input: { command: 'ls' }, transcript_path: t.file });
        check('a different tool is ignored with zero output', r.code === 0 && r.out === '' && r.err === '');
        const r2 = run(payloadFor(t.file, TARGET), { AUTODEV_PEER_BUDGET: 'off' });
        check('AUTODEV_PEER_BUDGET=off disables the check', r2.code === 0, 'exit ' + r2.code);
        const r3 = spawnSync('node', [HOOK], { input: 'not json at all', encoding: 'utf8' });
        check('garbage stdin allows the send', r3.status === 0 && (r3.stderr || '') === '');
        const r4 = run({ tool_name: TOOL, tool_input: { message: 'no session id' }, transcript_path: t.file });
        check('a payload with no session_id is allowed', r4.code === 0);
    }

    // ---- a transcript with garbage lines still counts the good ones ------
    {
        const rows = [ 'this is not json', sendRow(TARGET, 4), '{"half":', sendRow(TARGET, 3), sendRow(TARGET, 2) ];
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('unparseable lines are skipped, parseable sends still count',
            LIMIT === 3 ? r.code === 2 : true, 'exit ' + r.code + ' with LIMIT=' + LIMIT);
    }

    // ---- the tool name is exact, proved BEHAVIOURALLY ----------------------
    //
    // A source-text assertion here was vacuous: it read the constant's
    // definition, and a mutant that loosened the COMPARISON to a substring
    // survived it. So plant LIMIT sends from a different tool whose name
    // contains the same substring, and assert they do not count. Slack, email
    // and other message tools share the word and are not peer messages.
    {
        const rows = [];
        for (let i = 0; i < LIMIT + 1; i++) {
            rows.push(JSON.stringify({
                type: 'assistant',
                timestamp: new Date(Date.now() - (2 + i) * 60000).toISOString(),
                message: { content: [{ type: 'tool_use', name: 'mcp__slack__send_message', input: { session_id: TARGET, message: 'not a peer message' } }] },
            }));
        }
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('sends from a DIFFERENT tool sharing the substring do not count', r.code === 0,
            'a substring match would count Slack or email sends as peer messages; exit ' + r.code);
    }
    // ---- an ATTEMPT IS NOT A SEND ----------------------------------------
    // `[measured 2026-09-09]` Both defects below were live in the shipped
    // 8.166.0 build and were hit three times in one night by one coordinator.

    // A call this hook REFUSED is still a tool_use block in the transcript it
    // later reads. Counting it made the budget unrecoverable: once blocked,
    // every retry raised the count it was measured against, so the window could
    // never be waited out and the only exits were OVERRIDE-BUDGET or the env
    // switch. A budget you cannot get back under is a ban, and it trains the
    // override it exists to make deliberate.
    {
        const rows = [];
        for (let i = 0; i < LIMIT; i++) {
            const id = 'toolu_refused_' + i;
            rows.push(sendRow(TARGET, 5 + i, 'x', id));
            rows.push(resultRow(id, 5 + i, true, 'Peer message BLOCKED: this is number ' + (i + 1)));
        }
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('REFUSED attempts do not consume budget', r.code === 0,
            'LIMIT refusals must leave the budget clean, or a blocked sender can never recover; exit ' + r.code);
    }

    // The positive control for the case above: identical transcript, results
    // that are NOT errors. Without this, the assertion above passes for the
    // wrong reason -- a hook that counted nothing at all would satisfy it.
    {
        const rows = [];
        for (let i = 0; i < LIMIT; i++) {
            const id = 'toolu_ok_' + i;
            rows.push(sendRow(TARGET, 5 + i, 'x', id));
            rows.push(resultRow(id, 5 + i, false, 'delivered'));
        }
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('CONTROL: the same calls with non-error results DO consume budget', r.code === 2,
            'if this passes while the refusal case also passes, the hook has stopped counting; exit ' + r.code);
    }

    // A refusal recorded against a DIFFERENT call must not exempt this one.
    {
        const rows = [];
        for (let i = 0; i < LIMIT; i++) rows.push(sendRow(TARGET, 5 + i, 'x', 'toolu_live_' + i));
        rows.push(resultRow('toolu_someone_elses_call', 4, true, 'unrelated failure'));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET));
        check('an unrelated is_error result does not exempt a counted send', r.code === 2, 'exit ' + r.code);
    }

    // The in-flight call is already in the transcript when PreToolUse runs, so
    // it counted ITSELF as a prior send -- refusing the THIRD message while
    // reporting it as "number 4", over a list of two.
    {
        const rows = [];
        for (let i = 0; i < LIMIT - 1; i++) rows.push(sendRow(TARGET, 5 + i, 'x', 'toolu_prior_' + i));
        rows.push(sendRow(TARGET, 0, 'the call being judged right now', 'toolu_self'));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET, 'the call being judged right now', 'toolu_self'));
        check('the in-flight call is not its own precedent', r.code === 0,
            'counting itself refuses the LIMITth message, not the (LIMIT+1)th; exit ' + r.code);
    }

    // And the count it PRINTS has to match the count it enforced, because that
    // number is the sender's only evidence about their own budget.
    {
        const rows = [];
        for (let i = 0; i < LIMIT; i++) rows.push(sendRow(TARGET, 5 + i, 'x', 'toolu_n_' + i));
        rows.push(sendRow(TARGET, 0, 'self', 'toolu_self_n'));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET, 'self', 'toolu_self_n'));
        check('the printed count excludes the in-flight call', r.code === 2 && new RegExp('number ' + (LIMIT + 1) + ' ').test(r.err),
            'reported: ' + (r.err.split('\n')[0] || '').slice(0, 70));
    }

    // ---- THE READ IS BOUNDED BY THE WINDOW, NOT THE FILE ------------------
    // `[measured 2026-12-06]` The hook read the whole transcript into one
    // string. A 720 MB coordinator transcript timed out the 5 s hook (which
    // blocks on timeout), and past about 512 MB the read threw and the hook
    // allowed a fourth send. The fixed hook reads backwards from the end to the
    // first row older than the window, or to a byte ceiling. The suite drives a
    // small ceiling and chunk through the real subprocess by environment, so it
    // never writes hundreds of megabytes: the bound is a parameter, the code
    // path is the shipped one.
    const CEIL = 64 * 1024;
    const CHUNK = 4 * 1024;
    const SMALL = { AUTODEV_PEER_BUDGET_TEST_CEILING: String(CEIL), AUTODEV_PEER_BUDGET_TEST_CHUNK: String(CHUNK) };

    /** A plain assistant row of about `bytes` bytes at `minutesAgo`. */
    function fillerRow(minutesAgo, bytes) {
        return JSON.stringify({
            type: 'assistant',
            timestamp: new Date(Date.now() - minutesAgo * 60000).toISOString(),
            message: { content: [{ type: 'text', text: 'f'.repeat(Math.max(1, bytes - 120)) }] },
        });
    }

    /**
     * Old filler (days old, 3 KB rows) up to `oldBytes`, then `recent` rows.
     * Written as one string: the largest fixture here is a few megabytes.
     */
    function bigTranscript(oldBytes, recent) {
        const rows = [];
        let size = 0, i = 0;
        while (size < oldBytes) {
            const r = fillerRow(3 * 24 * 60 - i / 100, 3000);
            rows.push(r); size += r.length + 1; i++;
        }
        return writeTranscript(rows.concat(recent));
    }

    /** LIMIT-ish delivered sends: call row plus a non-error result row each. */
    function delivered(n, prefix, firstMinutesAgo) {
        const rows = [];
        for (let i = 0; i < n; i++) {
            const id = prefix + i;
            rows.push(sendRow(TARGET, firstMinutesAgo - i, 'delivered ' + i, id));
            rows.push(resultRow(id, firstMinutesAgo - i, false, 'delivered'));
        }
        return rows;
    }

    // T1: a transcript many times the ceiling, LIMIT delivered sends in the last
    // hour near the end. The (LIMIT+1)th is refused.
    {
        const t = bigTranscript(16 * CEIL, delivered(LIMIT, 'toolu_t1_', 30).concat([fillerRow(5, 2000)]));
        cleanups.push(t.dir);
        const size = fs.statSync(t.file).size;
        const r = run(payloadFor(t.file, TARGET, 'fourth', 'toolu_t1_self'), SMALL);
        check('T1 a transcript ' + Math.round(size / CEIL) + 'x the read ceiling still refuses the (LIMIT+1)th send',
            size >= 8 * CEIL && r.code === 2 && new RegExp('number ' + (LIMIT + 1) + ' ').test(r.err),
            'size ' + size + ', exit ' + r.code + ', ' + (r.err.split('\n')[0] || '').slice(0, 70));
    }

    // T2: the same large shape with LIMIT-1 delivered sends allows, silently.
    {
        const t = bigTranscript(16 * CEIL, delivered(LIMIT - 1, 'toolu_t2_', 30).concat([fillerRow(5, 2000)]));
        cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET, 'third', 'toolu_t2_self'), SMALL);
        check('T2 the same large transcript one under the limit allows with ZERO output',
            r.code === 0 && r.out === '' && r.err === '',
            'exit ' + r.code + ', out ' + JSON.stringify(r.out.slice(0, 40)) + ', err ' + JSON.stringify(r.err.slice(0, 60)));
    }

    // T3: cost depends on the bound, not the file. Every row is inside the
    // window, so the read is pushed all the way to the ceiling: the worst case.
    // The file is at least 50x the ceiling.
    //
    // WHY 2500 ms. The harness kills the hook at its limit and then BLOCKS. The
    // limit was 5 s when this was measured and is 20 s now. Measured 2026-12-06
    // on synthetic 480-761 MB transcripts, the whole-file read took 1.1-2.7 s
    // alone and up to 4.5 s with six running at once, with a peak of 1.1-1.3 GB
    // each. The bounded read stays near a tenth of a second at the shipped
    // 32 MiB ceiling on the same files. 2500 ms leaves room for a loaded machine
    // and is still under what a whole-file read of a real transcript costs. The
    // clock alone cannot see a whole-file read of a 4 MB fixture, so the counter
    // is asserted too, in-process, on the same file.
    {
        const rows = [];
        let size = 0, i = 0;
        while (size < 52 * CEIL) {
            const r = fillerRow(50 - (i / 2000), 3000);
            rows.push(r); size += r.length + 1; i++;
        }
        const t = writeTranscript(rows.concat(delivered(1, 'toolu_t3_', 2)));
        cleanups.push(t.dir);
        const fileSize = fs.statSync(t.file).size;
        const t0 = Date.now();
        const r = run(payloadFor(t.file, TARGET, 'x', 'toolu_t3_self'), SMALL);
        const ms = Date.now() - t0;
        check('T3 the hook on a file ' + Math.floor(fileSize / CEIL) + 'x the ceiling finishes under 2500 ms',
            fileSize >= 50 * CEIL && r.code === 0 && ms < 2500, 'size ' + fileSize + ', ' + ms + ' ms, exit ' + r.code);
        const res = priorSends(t.file, TARGET, Date.now(), undefined, { ceilingBytes: CEIL, chunkBytes: CHUNK });
        check('T3 bytes read are at most the ceiling, and the read reached it',
            res && res.bytesRead <= CEIL && res.bytesRead > 0 && res.truncated === true,
            res ? 'bytesRead ' + res.bytesRead + ' of file ' + fileSize + ', ceiling ' + CEIL + ', truncated ' + res.truncated : 'null');
        check('T3 the shipped ceiling is a constant in megabytes, not the file',
            Number.isInteger(READ_CEILING_BYTES) && READ_CEILING_BYTES >= (1 << 20) && READ_CEILING_BYTES <= (256 << 20),
            String(READ_CEILING_BYTES));
    }

    // T4: a row larger than one chunk, at every alignment against the chunk
    // edges, is counted exactly once. Dropping the partial head of a chunk
    // loses it (count 2), parsing both halves or re-reading counts it twice.
    {
        // Every pad from 0 to C shifts the rows by one byte against the chunk
        // grid, so every alignment of every row edge against a chunk edge,
        // including a newline exactly on one, is tried once.
        const C = 256;
        const bigText = 'B'.repeat(3 * C + 17);
        const wrong = [];
        let tried = 0;
        for (let pad = 0; pad <= C; pad++) {
            const rows = [
                fillerRow(3 * 24 * 60, 2500),
                sendRow(TARGET, 40, 'a', 'toolu_t4_a'),
                sendRow(TARGET, 30, bigText, 'toolu_t4_big'),
                sendRow(TARGET, 20, 'c', 'toolu_t4_c'),
                fillerRow(5, 200 + pad),
            ];
            const t = writeTranscript(rows); cleanups.push(t.dir);
            const res = priorSends(t.file, TARGET, Date.now(), undefined, { ceilingBytes: 1 << 20, chunkBytes: C });
            const bigHits = res ? res.hits.filter((h) => h.id === 'toolu_t4_big').length : -1;
            if (!res || res.hits.length !== 3 || bigHits !== 1) wrong.push('pad ' + pad + ': hits ' + (res ? res.hits.length : 'null') + ', big ' + bigHits);
            tried++;
        }
        check('T4 a row larger than a chunk is counted exactly once at every alignment (' + tried + ' tried)',
            tried === C + 1 && wrong.length === 0, wrong.slice(0, 3).join('; '));

        // The same shape with CRLF endings, no final newline, and multi-byte
        // UTF-8 (2, 3 and 4 byte characters) that the chunk grid splits.
        const wide = 'é€😀'.repeat(C);
        const wrongWide = [];
        let triedWide = 0;
        for (let pad = 0; pad <= 40; pad++) {
            const rows = [
                fillerRow(3 * 24 * 60, 2500),
                sendRow(TARGET, 40, 'a', 'toolu_t4w_a'),
                sendRow(TARGET, 30, wide, 'toolu_t4w_big'),
                sendRow(TARGET, 20, 'c' + 'é'.repeat(pad), 'toolu_t4w_c'),
            ];
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-budget-'));
            const file = path.join(dir, 'session.jsonl');
            fs.writeFileSync(file, rows.join('\r\n'), 'utf8');
            cleanups.push(dir);
            const res = priorSends(file, TARGET, Date.now(), undefined, { ceilingBytes: 1 << 20, chunkBytes: 37 });
            const big = res ? res.hits.find((h) => h.id === 'toolu_t4w_big') : null;
            if (!res || res.hits.length !== 3 || !big || big.chars !== wide.length) {
                wrongWide.push('pad ' + pad + ': hits ' + (res ? res.hits.length : 'null') + ', big chars ' + (big ? big.chars : 'none'));
            }
            triedWide++;
        }
        check('T4 CRLF, no final newline and split multi-byte characters still count each row once (' + triedWide + ' tried)',
            triedWide === 41 && wrongWide.length === 0, wrongWide.slice(0, 3).join('; '));

        // Through the subprocess: LIMIT sends, one of them several chunks long.
        const rows = [fillerRow(3 * 24 * 60, 2500)];
        for (let i = 0; i < LIMIT; i++) {
            rows.push(sendRow(TARGET, 40 - i, i === Math.min(1, LIMIT - 1) ? 'B'.repeat(3 * CHUNK + 5) : 'a', 'toolu_t4s_' + i));
        }
        rows.push(fillerRow(5, 700));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET, 'x', 'toolu_t4s_self'), SMALL);
        check('T4 through the subprocess, the straddling row makes the count LIMIT and is refused',
            r.code === 2 && new RegExp('number ' + (LIMIT + 1) + ' ').test(r.err),
            'exit ' + r.code + ', ' + (r.err.split('\n')[0] || '').slice(0, 60));
    }

    // T5: the ceiling runs out while rows are still inside the window. What was
    // read is a lower bound. Under LIMIT: allowed, and it SAYS it read only part
    // (no silent clean budget). At LIMIT or more inside what was read: refused,
    // which is correct whatever the unread part holds.
    {
        const hot = [];
        // LIMIT delivered sends early in the hour, then more than the ceiling
        // of in-window filler, then one delivered send near the end.
        const early = delivered(LIMIT, 'toolu_t5_early_', 55);
        let size = 0, i = 0;
        while (size < 3 * CEIL) { const r = fillerRow(45 - i / 1000, 3000); hot.push(r); size += r.length + 1; i++; }
        const t = writeTranscript(early.concat(hot, delivered(1, 'toolu_t5_late_', 3)));
        cleanups.push(t.dir);
        const res = priorSends(t.file, TARGET, Date.now(), undefined, { ceilingBytes: CEIL, chunkBytes: CHUNK });
        check('T5 a window larger than the ceiling is reported truncated, with only the read sends counted',
            res && res.truncated === true && res.bytesRead === CEIL && res.hits.length === 1,
            res ? 'truncated ' + res.truncated + ', bytesRead ' + res.bytesRead + ', hits ' + res.hits.length : 'null');
        const r = run(payloadFor(t.file, TARGET, 'x', 'toolu_t5_self'), SMALL);
        let note = '';
        try { note = String(JSON.parse(r.out).systemMessage || ''); } catch { note = ''; }
        check('T5 under LIMIT inside what was read: allowed, and a systemMessage says the count is a lower bound',
            r.code === 0 && r.err === '' && /lower bound/.test(note) && /allowed/.test(note),
            'exit ' + r.code + ', out ' + JSON.stringify(r.out.slice(0, 120)) + ', err ' + JSON.stringify(r.err.slice(0, 60)));

        const t2 = writeTranscript(early.concat(hot, delivered(LIMIT, 'toolu_t5_lim_', 4)));
        cleanups.push(t2.dir);
        const r2 = run(payloadFor(t2.file, TARGET, 'x', 'toolu_t5_self2'), SMALL);
        check('T5 LIMIT sends inside what was read: refused, and the block names the partial read',
            r2.code === 2 && /lower bound/.test(r2.err) && new RegExp('number ' + (LIMIT + 1) + ' ').test(r2.err),
            'exit ' + r2.code + ', ' + (r2.err.split('\n')[0] || '').slice(0, 60));

        // Control: the same transcript with no ceiling counts the early sends
        // too, so the T5 counts above are the bound at work, not a reader that
        // lost the early rows for another reason.
        const full = priorSends(t.file, TARGET, Date.now(), undefined, { ceilingBytes: 1 << 30, chunkBytes: CHUNK });
        check('T5 CONTROL: without the ceiling the same file counts all LIMIT+1 sends',
            full && full.truncated === false && full.hits.length === LIMIT + 1,
            full ? 'hits ' + full.hits.length + ', truncated ' + full.truncated : 'null');
    }

    // T6: rows dated OUT OF ORDER do not hide the window. `[measured 2026-12-06]`
    // 7 of the 80 largest real transcripts under 40 MB hold counted rows dated
    // hours behind an earlier row. A reader that stopped at the first row older
    // than the window missed every send written before such a row.
    {
        const rows = [fillerRow(3 * 24 * 60, 2500)].concat(delivered(LIMIT, 'toolu_t6_', 30));
        // Out-of-order rows two hours old, after the in-window sends, several
        // chunks long, the way a resumed or replayed block lands in a real file.
        for (let i = 0; i < 12; i++) {
            rows.push(resultRow('toolu_t6_old_' + i, 120 + i, false, 'o'.repeat(2000)));
            rows.push(sendRow(OTHER, 121 + i, 'old', 'toolu_t6_oldsend_' + i));
        }
        rows.push(sendRow(TARGET, 0, 'in flight', 'toolu_t6_self'));
        const t = writeTranscript(rows); cleanups.push(t.dir);
        const r = run(payloadFor(t.file, TARGET, 'in flight', 'toolu_t6_self'), SMALL);
        check('T6 rows dated hours out of order after the in-window sends do not hide them',
            r.code === 2 && new RegExp('number ' + (LIMIT + 1) + ' ').test(r.err),
            'exit ' + r.code + ', ' + (r.err.split('\n')[0] || '').slice(0, 60));
    }

    const src = fs.readFileSync(HOOK, 'utf8');
    check('the hook fails open on any thrown error', /catch \{ code = 0; \}/.test(src) || /catch\s*\{\s*code\s*=\s*0/.test(src));
} finally {
    for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
