/**
 * outbound-secret-scan.js - is there a credential in text that is about to leave
 * this machine?
 *
 * scanText(text) resolves { hits, kinds }: the number of distinct values that
 * look like a credential, and how many of each kind. It returns no value and no
 * part of one. It rejects when the patterns cannot be loaded or the scan runs
 * past its time limit, so a caller that cannot scan knows it and can send
 * nothing. The scan runs in a worker thread, because a pattern that backtracks
 * on one long line blocks its own thread and no timer there would fire.
 *
 * The patterns are the redaction hook's (hooks/fn/redact.mjs), plus the shapes
 * below, which the transcript scanner learned from real leaks. A name with a
 * value beside it counts only when the value holds a digit and is not a
 * reference to the environment, or every `API_KEY = getKey()` would be a hit.
 * A password with punctuation, quoted or not, must hold a letter, a digit and a mark.
 */
'use strict';

const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { pathToFileURL } = require('url');

const REFERENCE = /^(?:process\.env|import\.meta\.env|Deno\.env|os\.environ|secrets|env)\b/;

const noDigit = (v) => !/[0-9]/.test(v);

const EXTRA = [
    { name: 'sendgrid-key', re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g },
    { name: 'vercel-token', re: /\bvc[a-z]_[A-Za-z0-9]{56}(?![A-Za-z0-9])/g },
    { name: 'private-key-body', re: /(?:MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg|MIIEv[gQ]IBADANBgkqhkiG9w0BAQEFAASC|MIIEowIBAAKCAQEA|MIIJ[A-Za-z0-9]{3}IBADANBgkqhkiG9w0BAQEFAASC)[A-Za-z0-9+/=]{12,}/g },
    { name: 'openai-key', re: /\bsk-(?:proj|svcacct|admin|or-v1)-[A-Za-z0-9_-]{20,}/g },
    { name: 'supabase-secret', re: /\b(?:sb_secret_[A-Za-z0-9_-]{20,}|sbp_[A-Za-z0-9]{30,})/g },
    { name: 'google-client-secret', re: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g },
    { name: 'webhook-secret', re: /\bwhsec_[A-Za-z0-9+/=]{20,}/g },
    { name: 'resend-key', re: /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}/g },
    { name: 'auth-header', re: /\bAuthorization["'`]?\s{0,3}[:=,]\s{0,3}["'`]?(?:Bearer|Basic)\s{1,3}([A-Za-z0-9._~+/=-]{16,})/gi, group: 1, keep: noDigit },
    {
        name: 'labelled-credential',
        re: /(?:SECRET|TOKEN|PASSWORD|PASSWD|(?:API|PRIVATE|ACCESS)[_-]?KEY)(?:[_-]?KEY)?["']?\s{0,3}(?::\s{0,3}string\s{0,3})?[:=]\s{0,3}["'`]?([A-Za-z0-9+/_.~-]{16,})/gi,
        group: 1,
        keep: (v) => noDigit(v) || REFERENCE.test(v),
    },
    {
        // A quoted password may hold punctuation and be short, so it needs a letter, a digit and a mark.
        name: 'quoted-password',
        re: /(?:SECRET|PASSWORD|PASSWD|PWD)["']?\s{0,3}(?::\s{0,3}string\s{0,3})?[:=]\s{0,3}(["'])([^\s"'`]{10,200})\1/gi,
        group: 2,
        keep: (v) => noDigit(v) || !/[A-Za-z]/.test(v) || !/[!@#$%^&*?]/.test(v) || /\$\{|:\/\//.test(v),
    },
    {
        // The same with no quotes, as in a .env or YAML line: the value is the rest of the line.
        name: 'bare-password',
        re: /^\s{0,20}(?:-\s|export\s|set\s)?[A-Za-z0-9_.-]{0,60}(?:SECRET|PASS|PASSWORD|PASSWD|PWD)\s{0,3}[:=]\s{0,3}([^\s"'`(){};,<>[\]]{10,200})\s{0,3}$/gim,
        group: 1,
        keep: (v) => noDigit(v) || !/[A-Za-z]/.test(v) || !/[!@#$%^&*?]/.test(v) || /^\$[A-Za-z_]\w*$|:\/\//.test(v),
    },
];

async function scanHere(text) {
    const mod = await import(pathToFileURL(path.join(__dirname, '..', 'hooks', 'fn', 'redact.mjs')).href);
    if (!Array.isArray(mod.PATTERNS) || !mod.PATTERNS.length) throw new Error('redact.mjs exports no patterns');
    const raw = String(text);
    // A diff puts +, - or a space before each line, which hides it from a pattern anchored at the start of one.
    const bare = raw.replace(/^[+\- ]/gm, '');
    const found = new Map();
    for (const p of [...mod.PATTERNS, ...EXTRA]) {
        for (const t of [raw, bare]) {
            for (const m of t.matchAll(p.re)) {
                const value = p.group ? m[p.group] : m[0];
                if (!value || (p.keep && p.keep(value))) continue;
                const key = value.replace(/^[+\- ]/gm, '');
                if (!found.has(key)) found.set(key, p.name);
            }
        }
    }
    const kinds = {};
    for (const name of found.values()) kinds[name] = (kinds[name] || 0) + 1;
    return { hits: found.size, kinds };
}

const SCAN_MS = 30000;

function scanText(text, { timeoutMs = SCAN_MS } = {}) {
    return new Promise((resolve, reject) => {
        const w = new Worker(__filename, { workerData: { outboundScan: String(text) } });
        const timer = setTimeout(() => { reject(new Error(`the scan did not finish within ${timeoutMs} ms`)); w.terminate(); }, timeoutMs);
        w.on('message', (m) => { clearTimeout(timer); resolve(m); });
        w.on('error', (e) => { clearTimeout(timer); reject(e); });
        w.on('exit', () => { clearTimeout(timer); reject(new Error('the scan ended with no result')); });
    });
}

if (!isMainThread && workerData && typeof workerData.outboundScan === 'string') {
    // A rejection is uncaught on purpose: it reaches the parent as the worker's error.
    scanHere(workerData.outboundScan).then((r) => parentPort.postMessage(r));
}

module.exports = { scanText };
