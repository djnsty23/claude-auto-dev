#!/usr/bin/env node
'use strict';

// peer-message-budget.js — refuse a fourth message to the same session inside an
// hour, because the rule saying not to has been written down twice and broken
// twice, and prose does not enforce.
//
// THE ASYMMETRY THAT MAKES THIS NECESSARY. A peer message is nearly free to send
// and expensive to receive: it arrives as a full user turn at the RECEIVER's
// context depth, not the sender's. So the sender has no feedback signal at all.
// Nothing gets slower, nothing costs more, nothing goes red. The cost lands
// somewhere the sender cannot see, which is exactly the shape a gate is for.
//
// `[measured 2026-08-25]` One session was sent NINE messages and another six as
// direction evolved. Both were opus-5 at xhigh effort, 31 and 50 hours old. One
// errored outright; both went silent, and both were holding unreported work. The
// rule "past three to a single session in an hour, stop and batch" was written
// from that night.
//
// `[measured 2026-09-05]` A coordinator then sent 59 messages totalling 135,242
// characters across 22 sessions in one night, including TEN to one session
// (26,341 chars) and NINE to another (19,688). It had the rule in context the
// whole time and had relayed it to others. That is the second occurrence, so the
// remedy is a gate rather than a third sentence.
//
// WHY THE COUNT IS PER RECIPIENT AND NOT GLOBAL. Fifty messages to fifty
// sessions is a broadcast, which is the half of coordination that measured well.
// Ten to one session is a relay layer wearing a delegate's clothes, and it is the
// half that measured at zero. The budget has to distinguish them, so it keys on
// session_id.
//
// IT FAILS OPEN. This ships installed in other people's sessions, so a defect
// here would persist until they reinstall. Any error, any unreadable transcript,
// any surprise payload shape: allow the send. A coordinator that cannot message
// its fleet is worse than one that messages it too much.
//
// Escape hatch: AUTODEV_PEER_BUDGET=off, and a deliberate override by putting
// the word OVERRIDE-BUDGET in the message itself, which forces the sender to say
// out loud that they are exceeding it.

const fs = require('fs');

const WINDOW_MIN = 60;
const LIMIT = 3;
const TOOL = 'mcp__ccd_session_mgmt__send_message';

// THE READ IS BOUNDED BY A CONSTANT, NOT BY THE FILE'S AGE. `[measured 2026-12-06]`
// This read the whole transcript into one string. On a long-lived coordinator
// that is hundreds of megabytes: the 5 s hook timeout expired on a 720 MB file
// (and hooks.json blocks on timeout), V8 died twice with a fatal allocation
// failure no catch can absorb, and past about 512 MB the read throws
// ERR_STRING_TOO_LONG, which this file then treated as "unreadable" and allowed
// a fourth send. Only the last WINDOW_MIN minutes count, so the hook now reads
// backwards from the end in CHUNK_BYTES pieces, at most READ_CEILING_BYTES.
//
// The ceiling is 32 MiB. Across the three largest real transcripts on the
// machine that hit the defect (726, 488 and 352 MB) the busiest 60 minutes held
// at most 5.2 MB and the largest single row was 2.7 MB, so the ceiling is about
// six busiest hours. Peak memory is a few times the ceiling at worst (a single
// row near the ceiling is held as chunks, joined, decoded and parsed), so about
// 150 MB, against 1.1 to 1.3 GB for the whole-file read on the same files.
//
// WHY IT DOES NOT STOP AT THE FIRST ROW OLDER THAN THE WINDOW. That was the
// first version, and it is wrong on real input. `[measured 2026-12-06]` 7 of the
// 80 largest transcripts under 40 MB hold counted rows timestamped 2.6 to 37
// hours BEHIND an earlier row (4 to 1,427 such rows per file). Stopping on one
// hides every in-window send written before it, so a review replay of real
// send calls saw refusals turn into allows. So the read always
// runs to the ceiling or the start of the file, and the per-row window test
// decides what counts. The cost stays flat because only rows that can matter
// are parsed: a send carries the tool name, a refusal carries `is_error`.
const CHUNK_BYTES = 1 << 20;
const READ_CEILING_BYTES = 32 << 20;
const MIN_TEST_BYTES = 4096;
const TOOL_BYTES = Buffer.from(TOOL);
const IS_ERROR_BYTES = Buffer.from('is_error');

/**
 * A positive integer from the environment that may only LOWER `dflt`, and
 * never below MIN_TEST_BYTES. The suite uses it to drive a small ceiling and
 * chunk through the real subprocess without writing hundreds of megabytes. A
 * stray value can shrink the read (which errs toward allowing, see priorSends)
 * but can never make it larger than the shipped bound, and the floor stops a
 * one-byte chunk from turning a read into millions of syscalls and the timeout
 * into a block.
 */
function lowerOnly(name, dflt) {
    const n = Number(process.env[name]);
    return Number.isInteger(n) && n >= MIN_TEST_BYTES && n < dflt ? n : dflt;
}

/**
 * Calls `visit(lineBuffer)` for each complete line of the file, LAST line
 * first, reading at most `ceiling` bytes in `chunkBytes` pieces. The bytes
 * before the first newline of a chunk are the tail of a row whose start has
 * not been read: they are held, never parsed, until the newline before them
 * (or the start of the file) is reached, so a row of many megabytes is joined
 * whole and a fragment is never handed out. Each byte is copied into a joined
 * row at most once.
 *
 * Returns { bytesRead, hitCeiling }. `hitCeiling` means the ceiling ran out
 * before the start of the file, and the bytes held at that point were a
 * fragment and were dropped.
 */
function readLinesBackwards(fd, ceiling, chunkBytes, visit) {
    let pos = fs.fstatSync(fd).size;
    let bytesRead = 0;
    let carry = [];
    let carryLen = 0;

    while (pos > 0 && bytesRead < ceiling) {
        const len = Math.min(chunkBytes, pos, ceiling - bytesRead);
        const chunk = Buffer.allocUnsafe(len);
        let got = 0;
        while (got < len) {
            const n = fs.readSync(fd, chunk, got, len - got, pos - len + got);
            if (n <= 0) throw new Error('transcript shrank while being read');
            got += n;
        }
        pos -= len;
        bytesRead += len;

        let end = len;
        let nl = chunk.lastIndexOf(10, end - 1);
        while (nl !== -1) {
            const line = carryLen
                ? Buffer.concat([chunk.subarray(nl + 1, end), ...carry])
                : chunk.subarray(nl + 1, end);
            carry = [];
            carryLen = 0;
            visit(line);
            end = nl;
            // lastIndexOf with a negative offset counts from the END, so stop at 0.
            nl = end > 0 ? chunk.lastIndexOf(10, end - 1) : -1;
        }
        if (end > 0) {
            carry.unshift(chunk.subarray(0, end));
            carryLen += end;
        }
    }

    if (pos === 0) {
        // The start of the file is the start of the first row.
        if (carryLen) visit(Buffer.concat(carry));
        return { bytesRead, hitCeiling: false };
    }
    // The ceiling ran out: whatever is in `carry` is a fragment and is dropped.
    return { bytesRead, hitCeiling: true };
}

/**
 * Prior DELIVERED sends to `target` within the window, newest first.
 * Returns null when the transcript cannot be read, which is NOT the same as
 * zero and must not be reported as a clean budget.
 *
 * `[measured 2026-09-09]` This counted `tool_use` blocks, and a call this hook
 * REFUSED is still a `tool_use` block in the transcript. Two consequences, both
 * seen the same night:
 *
 *   1. The budget became unrecoverable. Once blocked, the refusal itself
 *      occupied a slot, so every retry raised the count it was measured
 *      against. A coordinator that hit the limit could not send to that session
 *      again for the rest of the window even after waiting -- the only exits
 *      were OVERRIDE-BUDGET or the env switch. A budget you cannot get back
 *      under is not a budget, it is a ban, and it trains the override.
 *   2. It was off by one. The in-flight call is already in the transcript when
 *      PreToolUse runs, so it counted ITSELF as a prior send and refused the
 *      THIRD message while reporting it as "number 4". The header said "the
 *      limit is 3" over a list of two.
 *
 * Both come from one substitution: an ATTEMPT is not a SEND. The docstring said
 * "prior sends" the whole time; only the code disagreed.
 *
 * A refused call is identified by a `tool_result` carrying `is_error: true` and
 * the `tool_use_id` -- that is the shape a PreToolUse denial leaves. Results
 * always follow their call in the file, so one pass collects both and the
 * filtering happens at the end.
 *
 * The in-flight call is excluded by id: `selfUseId` comes from the PreToolUse
 * payload's `tool_use_id`, and a call is never its own precedent.
 *
 * WHY ABSENCE OF A RESULT DOES NOT EXEMPT A CALL, though it would have been the
 * tidier rule. "Count it only if it returned without an error" excludes the
 * in-flight call for free and needs no id. It was written that way first and
 * then withdrawn: if results were ever absent from the transcript this hook
 * reads -- lagging, written elsewhere, a shape change -- then NOTHING would
 * count, the budget would never fire, and it would look exactly like a
 * coordinator that stayed within it. That is the failure this repo keeps
 * finding: a check that is green because it cannot fail. The existing fixtures
 * in the suite are themselves result-free, which is how close it came.
 *
 * So the default is to COUNT, and only a positive refusal signal
 * (`is_error: true` against the call's id) removes one. The residual defect is
 * bounded and visible: if `tool_use_id` is ever missing from the payload, the
 * in-flight call counts itself and the budget refuses the third message instead
 * of the fourth -- which is exactly today's behaviour, so no regression, and it
 * errs toward enforcing.
 *
 * THE READ COVERS THE LAST READ_CEILING_BYTES, and each row is judged by its
 * own timestamp, so a row dated out of order neither ends the scan nor hides
 * the rows before it (see the note on the constants). Only a line that holds
 * the tool name or `is_error` is parsed: no other row can add a send or remove
 * one. A refusal always follows its call in the file, so reading backwards
 * meets the result first: a call that was read never loses its refusal to the
 * bound.
 *
 * WHEN THE CEILING RUNS OUT INSIDE THE WINDOW (`truncated: true`), the sends
 * that were read are counted and the rest of the hour is not. That count is a
 * LOWER bound. At LIMIT or more it refuses, which is correct whatever the
 * unread part holds. Under LIMIT it ALLOWS, and says so in a `systemMessage`,
 * for the reason in the header: refusing on truncation would block every send
 * from a session whose hours are that heavy, which is the defect this bound
 * removes, and a budget that only the override word can pass trains the
 * override. The residual miss needs an hour six times heavier than any
 * measured, and it is never silent: `truncated` and `bytesRead` are returned,
 * and the note is shown. `truncated` is decided by the EARLIEST row that was
 * read whole: dated inside the window, or undated, means the hour may run on
 * past the ceiling. Dated before the window means the read covered the hour,
 * up to rows dated out of order, so a large file with a light hour stays
 * silent.
 *
 * `opts.ceilingBytes` and `opts.chunkBytes` let the suite drive small bounds
 * in-process. Returns { hits, scanned, bytesRead, truncated }, or null when the
 * transcript cannot be read.
 */
function priorSends(transcriptPath, target, nowMs, selfUseId, opts) {
    const o = opts || {};
    const ceiling = o.ceilingBytes || lowerOnly('AUTODEV_PEER_BUDGET_TEST_CEILING', READ_CEILING_BYTES);
    const chunkBytes = o.chunkBytes || lowerOnly('AUTODEV_PEER_BUDGET_TEST_CHUNK', CHUNK_BYTES);

    const cutoff = nowMs - WINDOW_MIN * 60 * 1000;
    const candidates = [];
    const refused = new Set();
    let scanned = 0;

    let earliest = null;
    const parseRow = (buf) => {
        let row;
        try { row = JSON.parse(buf.toString('utf8')); } catch { return null; }
        const content = row && row.message && row.message.content;
        if (!Array.isArray(content)) return null;
        const t = Date.parse(row.timestamp || '');
        if (!Number.isFinite(t)) return null;
        return { content, t };
    };

    const visit = (buf) => {
        if (!buf.length) return;
        earliest = buf;
        if (buf.indexOf(TOOL_BYTES) === -1 && buf.indexOf(IS_ERROR_BYTES) === -1) return;
        const parsed = parseRow(buf);
        if (!parsed) return;
        const { content, t } = parsed;

        for (const block of content) {
            if (!block) continue;

            // A refusal can be recorded outside the window while its call sits
            // inside it, so results are collected without the cutoff test.
            if (block.type === 'tool_result' && block.is_error === true && block.tool_use_id) {
                refused.add(block.tool_use_id);
                continue;
            }

            if (t < cutoff) continue;
            if (block.type !== 'tool_use' || block.name !== TOOL) continue;
            scanned++;
            const to = block.input && block.input.session_id;
            if (to !== target) continue;
            candidates.push({
                at: t,
                id: block.id,
                chars: String((block.input && block.input.message) || '').length,
            });
        }
    };

    let fd;
    try { fd = fs.openSync(transcriptPath, 'r'); } catch { return null; }
    let read;
    try { read = readLinesBackwards(fd, ceiling, chunkBytes, visit); }
    catch { return null; }
    finally { try { fs.closeSync(fd); } catch { /* already closed */ } }

    // A call is not its own precedent, and a call this hook refused was never
    // received by anyone. Everything else counts, including a call whose result
    // is missing -- see the note above on why absence must not exempt.
    const hits = candidates.filter(
        (c) => (c.id === undefined || c.id !== selfUseId) && !refused.has(c.id),
    );

    let truncated = false;
    if (read.hitCeiling) {
        let firstAt = NaN;
        try { firstAt = Date.parse(JSON.parse(earliest.toString('utf8')).timestamp || ''); } catch { /* undated */ }
        truncated = !(firstAt < cutoff);
    }

    hits.sort((a, b) => b.at - a.at);
    return { hits, scanned, bytesRead: read.bytesRead, truncated };
}

function minutesAgo(ms, nowMs) { return Math.max(0, Math.round((nowMs - ms) / 60000)); }

function main(rawPayload) {
    if (String(process.env.AUTODEV_PEER_BUDGET || '').toLowerCase() === 'off') return 0;

    let payload;
    try { payload = JSON.parse(rawPayload); } catch { return 0; }

    const name = payload && (payload.tool_name || payload.toolName);
    if (name !== TOOL) return 0;

    const input = (payload && (payload.tool_input || payload.toolInput)) || {};
    const target = input.session_id;
    if (!target) return 0;

    // A deliberate override still gets counted, it just is not blocked. The
    // sender has to write the word, which is the point: it cannot happen by
    // reflex, which is how all 59 of them happened.
    if (/OVERRIDE-BUDGET/.test(String(input.message || ''))) return 0;

    const transcript = payload.transcript_path || payload.transcriptPath;
    if (!transcript) return 0;

    const now = Date.now();
    const result = priorSends(transcript, target, now, payload.tool_use_id || payload.toolUseId);
    if (result === null) return 0;   // unreadable is not zero; fail open

    const { hits, scanned, bytesRead, truncated } = result;
    const readNote = 'read only the last ' + bytesRead + ' bytes of the transcript and the '
        + WINDOW_MIN + '-minute window did not fit, so ' + hits.length + ' is a lower bound';
    if (hits.length < LIMIT) {
        // Allowed on a partial count: say so, because silence here would read
        // exactly like a clean budget. See priorSends on which way this errs.
        // stderr on exit 0 reaches nobody, so it goes out as a systemMessage.
        if (truncated) {
            process.stdout.write(JSON.stringify({ systemMessage: 'peer-message-budget: allowed, but ' + readNote }) + '\n');
        }
        return 0;
    }

    const when = hits.slice(0, LIMIT + 2)
        .map((h) => '    ' + minutesAgo(h.at, now) + ' min ago, ' + h.chars + ' chars')
        .join('\n');

    process.stderr.write(
        'Peer message BLOCKED: this is number ' + (hits.length + 1) + ' to the same session\n'
        + 'inside ' + WINDOW_MIN + ' minutes, and the limit is ' + LIMIT + '.\n\n'
        + '  recipient : ' + target + '\n'
        + '  already sent:\n' + when + '\n'
        + '  population: ' + scanned + ' peer message(s) in the window, to all recipients\n'
        + (truncated ? '  read      : ' + readNote + '\n' : '') + '\n'
        + 'A message is free to send and expensive to receive: it arrives as a full\n'
        + 'user turn at THEIR context depth, so nothing about sending it feels costly\n'
        + 'to you. [measured 2026-08-25] one session sent nine messages went silent\n'
        + 'holding unreported work; [measured 2026-09-05] a coordinator sent ten to\n'
        + 'one session in a night while having this rule in context.\n\n'
        + 'Do one of these instead:\n'
        + '  - wait for their next report and reply once, batching what you have\n'
        + '  - write the fact into the REPO they are working in, which costs them no\n'
        + '    turn and reaches whoever picks the work up next\n'
        + '  - if it is genuinely one direction change that cannot wait, put\n'
        + '    OVERRIDE-BUDGET in the message and send it\n\n'
        + 'Set AUTODEV_PEER_BUDGET=off to disable this check.\n'
    );
    return 2;
}

// Read stdin only when run as the hook, so the suite can require the module
// and call priorSends in-process without the stdin listener exiting it.
if (require.main === module) {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { buf += d; });
    process.stdin.on('end', () => {
        let code = 0;
        try { code = main(buf); } catch { code = 0; }   // fails open, always
        // exitCode, not exit(): a POSIX pipe drains asynchronously, and the
        // systemMessage above must reach the harness whole.
        process.exitCode = code;
    });
    process.stdin.on('error', () => process.exit(0));
}

module.exports = { priorSends, WINDOW_MIN, LIMIT, TOOL, CHUNK_BYTES, READ_CEILING_BYTES };
