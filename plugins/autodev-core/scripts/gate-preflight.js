#!/usr/bin/env node
'use strict';
/**
 * gate-preflight.js: two reasons not to queue a full gate at all.
 *
 *   1. The head does not contain origin/<base>. merge-lock.js refuses a head
 *      behind its base, so the gate could never be a merge receipt.
 *   2. A green receipt for this exact head already exists. merge-lock.js would
 *      accept that receipt as it is, so a second gate buys nothing.
 *
 * full-gate-queue.js runs it before `take` and `wait` queue a ticket. A
 * checkout git cannot name, or one with no origin, is not judged: those exist
 * in tests and scratch dirs, and nothing there merges through merge-lock.
 *
 * The base is read from the remote (git ls-remote), since a local origin/main
 * can be hours old. When the remote cannot be read the local ref is used and
 * the answer says so. AUTODEV_GATE_PREFLIGHT_REMOTE=0 skips the network.
 *
 * Receipts are searched in <checkout>/.claude and <checkout>/.claude/reports,
 * where the fleet writes them [measured 2026-12-11: 341 of 352 gate logs], plus
 * each --receipts DIR. A file counts only when merge-lock.js's own
 * receiptProblem() passes it for this head: the same reader that grades a merge.
 *
 *   node gate-preflight.js [--repo DIR] [--base main] [--receipts DIR]...
 *   Exit 0 queue it, 1 refused (reason and any receipt path printed).
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SHA_RE = /^[0-9a-f]{40}$/;
const HEAD_PROBE_BYTES = 4096;
const MAX_FILES = 3000;

function git(dir, args, timeout = 15000) {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true, timeout });
    return { ok: !r.error && r.status === 0, status: r.error ? null : r.status, out: String(r.stdout || '').trim() };
}

/** { sha, from } for origin/<base>: the remote first, then the local ref; null when neither answers. */
function baseSha(dir, base, env) {
    if (env.AUTODEV_GATE_PREFLIGHT_REMOTE !== '0') {
        const r = git(dir, ['ls-remote', '--heads', 'origin', `refs/heads/${base}`], 20000);
        const sha = r.ok ? r.out.split(/\s+/)[0] : '';
        if (SHA_RE.test(sha)) return { sha, from: 'the remote' };
    }
    const l = git(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${base}^{commit}`]);
    return SHA_RE.test(l.out) ? { sha: l.out, from: `the local origin/${base}, as the remote did not answer` } : null;
}

/** Receipt candidates: *.log and *.txt directly in each dir. */
function receiptFiles(dirs) {
    const out = [];
    for (const d of dirs) {
        let names;
        try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
        for (const e of names) {
            if (out.length >= MAX_FILES) return out;
            if (e.isFile() && /\.(log|txt)$/i.test(e.name)) out.push(path.join(d, e.name));
        }
    }
    return out;
}

/** True when the first bytes of the file name the head, in UTF-8 or UTF-16LE. */
function namesHead(file, head) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(HEAD_PROBE_BYTES);
        const n = fs.readSync(fd, buf, 0, HEAD_PROBE_BYTES, 0);
        const b = buf.subarray(0, n);
        return b.toString('latin1').toLowerCase().includes(head) || b.toString('utf16le').toLowerCase().includes(head);
    } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/**
 * { ok: true, notes } or { ok: false, why, receipt? }. allowBehind and rerun
 * switch off one check each.
 */
function preflight({ dir, base = 'main', receipts = [], env = process.env, allowBehind = false, rerun = false, full = false }) {
    const notes = [];
    const top = git(dir, ['rev-parse', '--show-toplevel']);
    if (!top.ok) return { ok: true, notes: ['not a git checkout: not judged'] };
    const head = git(dir, ['rev-parse', 'HEAD^{commit}']).out.toLowerCase();
    if (!SHA_RE.test(head)) return { ok: true, notes: ['no HEAD commit: not judged'] };
    const hasOrigin = git(dir, ['remote', 'get-url', 'origin']).ok;

    if (!allowBehind && hasOrigin) {
        const b = baseSha(dir, base, env);
        if (!b) notes.push(`origin/${base} could not be read: the base was not checked`);
        else {
            if (!b.from.startsWith('the remote')) notes.push(`the base came from ${b.from}`);
            const anc = git(dir, ['merge-base', '--is-ancestor', b.sha, head]);
            if (anc.status === 1) {
                return { ok: false, why: `HEAD ${head.slice(0, 12)} does not contain origin/${base} at ${b.sha.slice(0, 12)} (from ${b.from}). merge-lock.js refuses a head behind its base, so this gate could not be a merge receipt. Rebase onto origin/${base} first, or pass --allow-behind` };
            }
            if (anc.status !== 0) {
                return { ok: false, why: `origin/${base} is at ${b.sha.slice(0, 12)} on the remote, which this checkout does not have. git fetch origin and rebase onto it first, or pass --allow-behind` };
            }
        }
    }

    if (!rerun) {
        const ml = require(path.join(__dirname, 'merge-lock.js')); // lazy: merge-lock requires full-gate-queue
        const dirs = [path.join(top.out, '.claude'), path.join(top.out, '.claude', 'reports'), ...receipts.map((d) => path.resolve(d))];
        for (const file of receiptFiles(dirs)) {
            if (!namesHead(file, head)) continue;
            if (ml.receiptProblem(file, head, { full }) === null) {
                return { ok: false, receipt: file, why: `a green gate receipt for HEAD ${head.slice(0, 12)} already exists: ${file}. Pass it to merge-lock.js as --gate-receipt, or pass --rerun to gate again` };
            }
        }
    }
    return { ok: true, notes };
}

function parseArgs(argv) {
    const o = { repo: null, base: 'main', receipts: [], allowBehind: false, rerun: false, help: false, bad: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') o.help = true;
        else if (a === '--allow-behind') o.allowBehind = true;
        else if (a === '--rerun') o.rerun = true;
        else if (['--repo', '--base', '--receipts'].includes(a)) {
            const v = argv[++i];
            if (v === undefined) { o.bad = `${a} needs a value`; break; }
            if (a === '--repo') o.repo = v;
            else if (a === '--base') o.base = v;
            else o.receipts.push(v);
        } else { o.bad = `unknown argument ${a}`; break; }
    }
    if (!o.bad && !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(o.base)) o.bad = `--base ${o.base} is not a branch name`;
    return o;
}

const HELP = `usage: node gate-preflight.js [--repo DIR] [--base main] [--receipts DIR]... [--allow-behind] [--rerun]

Says whether a full gate on DIR's HEAD is worth queueing. Exit 0: queue it.
Exit 1: refused, because HEAD does not contain origin/<base> (merge-lock.js
would refuse the receipt) or a green receipt for HEAD already exists (its
path is printed). --allow-behind and --rerun switch off one check each.
full-gate-queue.js take and wait run the same checks.`;

module.exports = { preflight, parseArgs, HELP };

if (require.main === module) {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) console.log(HELP);
    else if (o.bad) { console.error(`gate-preflight: ${o.bad}`); process.exitCode = 1; } else {
        const r = preflight({ dir: path.resolve(o.repo || process.cwd()), base: o.base, receipts: o.receipts, allowBehind: o.allowBehind, rerun: o.rerun });
        for (const n of r.notes || []) console.log(`gate-preflight: note: ${n}`);
        if (r.ok) console.log('gate-preflight: queue it');
        else { console.error(`gate-preflight: REFUSED: ${r.why}`); process.exitCode = 1; }
    }
}
