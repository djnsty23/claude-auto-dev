/**
 * outbound-secret-scan.js - is there a credential in text that is about to leave
 * this machine?
 *
 * scanText(text) resolves { hits, kinds }: the number of distinct values that
 * look like a credential, and how many of each kind. It returns no value and no
 * part of one. It rejects when the patterns cannot be loaded, so a caller that
 * cannot scan knows it and can send nothing.
 *
 * The patterns are the redaction hook's (hooks/fn/redact.mjs), plus the shapes
 * below, which the transcript scanner learned from real leaks. A name with a
 * value beside it counts only when the value holds a digit and is not a
 * reference to the environment, or every `API_KEY = getKey()` would be a hit.
 */
'use strict';

const path = require('path');
const { pathToFileURL } = require('url');

const REFERENCE = /^(?:process\.env|import\.meta\.env|Deno\.env|os\.environ|secrets|env)\b/;

const EXTRA = [
    { name: 'sendgrid-key', re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g },
    { name: 'vercel-token', re: /\bvc[a-z]_[A-Za-z0-9]{56}(?![A-Za-z0-9])/g },
    { name: 'private-key-body', re: /(?:MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg|MIIEv[gQ]IBADANBgkqhkiG9w0BAQEFAASC|MIIEowIBAAKCAQEA|MIIJ[A-Za-z0-9]{3}IBADANBgkqhkiG9w0BAQEFAASC)[A-Za-z0-9+/=]{12,}/g },
    {
        name: 'labelled-credential',
        re: /(?:SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY)["']?\s{0,3}[:=]\s{0,3}["'`]?([A-Za-z0-9+/_.~-]{16,})/gi,
        group: 1,
        keep: (v) => !/[0-9]/.test(v) || REFERENCE.test(v),
    },
];

async function scanText(text) {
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

module.exports = { scanText };
