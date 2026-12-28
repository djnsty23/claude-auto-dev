#!/usr/bin/env node
'use strict';
// Tests for plugins/autodev-memory/scripts/memory-consolidate.js, run as a subprocess.
//
// Every check spawns the real script against fixture memory stores built in the OS
// temp dir, outside this checkout, from invented content only. There is one store
// per finding class (one planted case each), one hygiene store and one clean store
// full of near-misses taken from shapes seen in a real store:
//   - "Supersedes nothing in [[x]]" (a negated marker)
//   - "the deployment was superseded ... see [[x]]" (an adjective, not a claim)
//   - a short repo-relative path (scripts/deploy.js) that names no repo
//   - a wrapper flag before the script (doppler run --project x -- node tool.js)
// The clean store must produce zero findings with a population floor, so a reader
// that read nothing cannot pass it.
//
// MUTATION CHECK. The same assertions run again against copies of the script with
// one detector or one apply guard disabled by an exact anchor. For each mutant the
// set of FAILING assertion names must equal a hand-written prediction: the
// mutant's own plant goes red and no other class's plant does. A red suite is not
// enough, the right assertions have to be the red ones.
//
// Run: node tooling/test-memory-consolidate.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'plugins', 'autodev-memory', 'scripts', 'memory-consolidate.js');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memconsolidate')));
const HOME = path.join(TMP, 'home');

// ------------------------------------------------------------------ fixtures

function memo(name, description, body) {
    return `---\nname: ${name}\ndescription: "${description}"\nmetadata:\n  type: project\n---\n\n${body}\n`;
}

const CLEAN = {
    'alpha-gate-runs-locally.md': memo('alpha-gate-runs-locally', 'The release gate executes on this workstation before merging',
        '`[measured 2026-10-01]` Run it with `doppler run --project app -- node ~/tools/real.js --real-flag` first.'),
    'beta-cache-lives-on-disk.md': memo('beta-cache-lives-on-disk', 'Compiled artefacts are kept in a folder below the home directory',
        '`[measured 2026-10-02]` The folder is `~/tools/cache/`. Supersedes nothing in [[alpha-gate-runs-locally]], it adds a detail.'),
    'gamma-deploy-uses-a-token.md': memo('gamma-deploy-uses-a-token', 'Production pushes authenticate with a scoped credential',
        '`[measured 2026-10-03]` The older deployment was superseded and the dashboard shows it, see [[beta-cache-lives-on-disk]]. The helper `scripts/deploy.js` lives in another repo. Inside WSL its wrapper is `~/wsl-only/bin/push.sh`.'),
    'delta-notes-are-markdown.md': memo('delta-notes-are-markdown', 'Notes are plain text files holding one fact apiece',
        '`[measured 2026-10-04]` Each note holds exactly one fact, written in plain prose with a dated tag, a short paragraph explaining why it matters, a line saying how to apply it, and links to related notes so a reader can follow the trail between them.'),
};

const PLANTS = {
    contradiction: {
        'epsilon-backups-run-nightly.md': memo('epsilon-backups-run-nightly', 'Photo library backups always run nightly to the external drive',
            '`[measured 2026-10-05]` Observed on the media server.'),
        'epsilon-backups-skip-nightly.md': memo('epsilon-backups-skip-nightly', 'Photo library backups never run nightly to the external drive',
            '`[measured 2026-10-05]` Confirmed from the scheduler log.'),
    },
    superseded: {
        'zeta-queue-uses-redis.md': memo('zeta-queue-uses-redis', 'The job queue is backed by Redis',
            '`[measured 2026-09-01]` Workers poll the list every second.'),
        'zeta-queue-moves-to-postgres.md': memo('zeta-queue-moves-to-postgres', 'The job queue moved onto Postgres',
            '`[measured 2026-10-10]` Workers listen on a channel. Supersedes [[zeta-queue-uses-redis]].'),
    },
    duplicate: {
        'delta-notes-copy.md': memo('delta-notes-copy', 'A second note on how notes are stored',
            '`[measured 2026-10-04]` Each note holds exactly one fact, written in plain prose with a dated tag, a short paragraph explaining why it matters, a line saying how to apply it, and links to related notes so a reader can follow the trail between them.'),
    },
    'stale-ref': {
        'eta-report-tooling.md': memo('eta-report-tooling', 'Where the weekly report script lives',
            '`[measured 2026-10-06]` Run `node ~/tools/gone.js` for the report.\n\nIt takes `node ~/tools/real.js --gone-flag` too.\n\nThe fix is autodev #12 and it is still open.'),
    },
};
const PR_STATE = { 'autodev#12': 'merged' };

function indexFor(files) {
    return '# Index\n\n' + files.map((f) => `- [${f}](${f}) - hook`).join('\n') + '\n';
}

let dirN = 0;
function makeStore(memories, { unindexed = [], extraIndex = [] } = {}) {
    const dir = path.join(TMP, `store${++dirN}`, 'memory');
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, body] of Object.entries(memories)) fs.writeFileSync(path.join(dir, f), body);
    const listed = Object.keys(memories).filter((f) => !unindexed.includes(f)).concat(extraIndex);
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), indexFor(listed));
    return dir;
}

fs.mkdirSync(path.join(HOME, 'tools', 'cache'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'tools', 'real.js'), "// accepts --real-flag\nconsole.log(process.argv.includes('--real-flag'));\n");
fs.writeFileSync(path.join(TMP, 'pr-state.json'), JSON.stringify(PR_STATE));

const STORES = {
    clean: makeStore(CLEAN),
    contradiction: makeStore({ ...CLEAN, ...PLANTS.contradiction }),
    superseded: makeStore({ ...CLEAN, ...PLANTS.superseded }),
    duplicate: makeStore({ ...CLEAN, ...PLANTS.duplicate }),
    'stale-ref': makeStore({ ...CLEAN, ...PLANTS['stale-ref'] }),
    hygiene: makeStore({
        ...CLEAN,
        'theta-links-a-gap.md': memo('theta-links-a-gap', 'Points at a note nobody wrote', '`[measured 2026-10-07]` See [[nobody-wrote-this]].'),
        'iota-not-in-index.md': memo('iota-not-in-index', 'A note the index forgot', '`[measured 2026-10-08]` Plain text.'),
    }, { unindexed: ['iota-not-in-index.md'], extraIndex: ['missing-note.md'] }),
    stated: makeStore({
        ...CLEAN,
        'zeta-queue-uses-redis.md': memo('zeta-queue-uses-redis', 'The job queue is backed by Redis',
            '`[stated 2026-09-01]` The owner chose Redis for the queue.'),
        'zeta-queue-moves-to-postgres.md': PLANTS.superseded['zeta-queue-moves-to-postgres.md'],
    }),
};

const SESSIONS = path.join(TMP, 'sessions');
fs.mkdirSync(SESSIONS, { recursive: true });
fs.writeFileSync(path.join(SESSIONS, 'handoff-2026-11-01.md'), '# Handoff\n\n- delta-notes-are-markdown is retired: notes moved to a database.\n');

// ------------------------------------------------------------------ helpers

function run(script, args) {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// Names and bytes of everything below dir, subdirectories included, so a mutant
// that writes a rollback folder into the store changes the hash instead of throwing.
function dirHash(dir) {
    const h = crypto.createHash('sha256');
    const walk = (d, rel) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const p = path.join(d, e.name);
            h.update(`${rel}/${e.name}\u0000`);
            if (e.isDirectory()) walk(p, `${rel}/${e.name}`);
            else h.update(fs.readFileSync(p));
        }
    };
    walk(dir, '');
    return h.digest('hex');
}

function copyStore(src) {
    const dst = path.join(TMP, `copy${++dirN}`, 'memory');
    fs.cpSync(src, dst, { recursive: true });
    return dst;
}

function report(script, dir, extra = []) {
    const out = path.join(TMP, `report${++dirN}.json`);
    const r = run(script, [dir, '--home', HOME, '--pr-state', path.join(TMP, 'pr-state.json'), '--out', out, ...extra]);
    let json = null;
    try { json = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* left null, asserted */ }
    return { ...r, json, out };
}

function counts(rep) { return rep.json ? rep.json.counts : {}; }
function onlyClass(rep, cls, n) {
    if (!rep.json) return false;
    const c = rep.json.counts;
    return Object.entries(c).every(([k, v]) => (k === cls ? v === n : v === 0)) && rep.json.hygiene.length === 0;
}

function approve(rep, pick) {
    const r = JSON.parse(fs.readFileSync(rep.out, 'utf8'));
    let n = 0;
    for (const f of r.findings) if (pick(f)) { f.status = 'approved'; n++; }
    const out = rep.out.replace(/\.json$/, '-approved.json');
    fs.writeFileSync(out, JSON.stringify(r));
    return { file: out, n, report: r };
}

// ------------------------------------------------------------------ the suite

function suite(script) {
    const res = [];
    const check = (name, ok) => res.push([name, Boolean(ok)]);

    // --help returns.
    const help = run(script, ['--help']);
    check('help: exits 0 with usage', help.status === 0 && /usage:/.test(help.stdout));

    // Clean store: zero findings, with a population floor.
    const clean = report(script, STORES.clean, ['--repo', TMP]);
    check('clean: exit 0', clean.status === 0);
    check('clean: zero findings and zero hygiene', clean.json && clean.json.findings.length === 0 && clean.json.hygiene.length === 0);
    check('clean: read all 4 memories', clean.json && clean.json.population.memories === 4 && clean.json.population.md_files_read === 5);
    check('clean: checked the home paths and the post-script flag', clean.json && clean.json.population.paths_checked >= 2 && clean.json.population.flags_checked === 1);
    check('clean: short repo path left unresolved', clean.json && clean.json.population.unresolved >= 1);

    // One plant per class: its own class fires, no other class does.
    const con = report(script, STORES.contradiction);
    check('contradiction: exit 1', con.status === 1);
    check('contradiction: only its class fires', onlyClass(con, 'contradiction', 1));
    const conF = con.json && con.json.findings.find((f) => f.class === 'contradiction');
    check('contradiction: names both plant files', conF && conF.files.slice().sort().join(',') === 'epsilon-backups-run-nightly.md,epsilon-backups-skip-nightly.md');
    check('contradiction: is a candidate, action leave, needs judgement', conF && conF.kind === 'opposing-markers' && conF.action.type === 'leave' && conF.needs_judgement === true && conF.confidence <= 0.5);

    const sup = report(script, STORES.superseded);
    check('superseded: only its class fires', onlyClass(sup, 'superseded', 1));
    const supF = sup.json && sup.json.findings.find((f) => f.class === 'superseded');
    check('superseded: older file marked by newer name', supF && supF.kind === 'explicit-marker' && supF.action.type === 'mark-superseded' &&
        supF.action.file === 'zeta-queue-uses-redis.md' && supF.action.superseded_by === 'zeta-queue-moves-to-postgres' && supF.confidence >= 0.9);

    // --summary writes the one-page Markdown view of the same report.
    const sumFile = path.join(TMP, `summary${++dirN}.md`);
    const sumRun = report(script, STORES.superseded, ['--summary', sumFile, '--top', '5']);
    let sumText = '';
    try { sumText = fs.readFileSync(sumFile, 'utf8'); } catch { /* left empty, asserted */ }
    check('summary: counts row and the finding heading', sumRun.status === 1 && /^\| superseded \| 1 \|$/m.test(sumText) &&
        /^### F001 superseded \(explicit-marker\)/m.test(sumText) && /nothing was changed/i.test(sumText));

    const dup = report(script, STORES.duplicate);
    check('duplicate: only its class fires', onlyClass(dup, 'duplicate', 1));
    const dupF = dup.json && dup.json.findings.find((f) => f.class === 'duplicate');
    check('duplicate: identical body pair at confidence 1', dupF && dupF.kind === 'identical-body' && dupF.confidence === 1 &&
        dupF.files.slice().sort().join(',') === 'delta-notes-are-markdown.md,delta-notes-copy.md');

    const stale = report(script, STORES['stale-ref']);
    check('stale-ref: only its class fires', onlyClass(stale, 'stale-ref', 3));
    const kinds = stale.json ? stale.json.findings.filter((f) => f.class === 'stale-ref').map((f) => f.kind).sort().join(',') : '';
    check('stale-ref: missing path, unknown flag and PR state', kinds === 'missing-path,pr-state,unknown-flag');
    const prF = stale.json && stale.json.findings.find((f) => f.kind === 'pr-state');
    check('stale-ref: PR finding cites the resolver state', prF && /autodev#12 is merged/.test(prF.note));

    // Hygiene stays out of the class counts.
    const hyg = report(script, STORES.hygiene);
    const hk = hyg.json ? hyg.json.hygiene.map((h) => h.kind).sort().join(',') : '';
    check('hygiene: dead link, dead index entry, unindexed file', hk === 'dead-link,index-dead-entry,unindexed');
    check('hygiene: class counts all zero', hyg.json && Object.values(hyg.json.counts).every((v) => v === 0));
    check('hygiene: exit 1', hyg.status === 1);

    // Session handoffs: a newer retirement line is supersession evidence.
    const ses = report(script, STORES.clean, ['--sessions', SESSIONS]);
    const sesF = ses.json && ses.json.findings.find((f) => f.kind === 'session-evidence');
    check('sessions: newer handoff retires a memory', sesF && sesF.files[0] === 'delta-notes-are-markdown.md' && ses.json.population.session_files_read === 1);

    // Report mode changes nothing.
    const before = dirHash(STORES.superseded);
    report(script, STORES.superseded);
    check('report mode: store byte-identical', dirHash(STORES.superseded) === before);

    // Could not read: exit 2.
    check('unreadable: missing dir exits 2', run(script, [path.join(TMP, 'no-such-dir')]).status === 2);
    check('unreadable: missing sessions dir exits 2', run(script, [STORES.clean, '--sessions', path.join(TMP, 'nope')]).status === 2);

    // Apply: approved supersession.
    const a1 = copyStore(STORES.superseded);
    const r1 = report(script, a1);
    const ap1 = approve(r1, (f) => f.class === 'superseded');
    const rb1 = path.join(TMP, `rollback${dirN}`);
    const filesBefore = fs.readdirSync(a1).sort().join(',');
    check('apply: exactly one finding approved', ap1.n === 1);
    const x1 = run(script, ['--apply', ap1.file, '--rollback-dir', rb1]);
    const old = fs.readFileSync(path.join(a1, 'zeta-queue-uses-redis.md'), 'utf8');
    const idx = fs.readFileSync(path.join(a1, 'MEMORY.md'), 'utf8');
    check('apply: exit 0', x1.status === 0);
    check('apply: superseded_by written to frontmatter', /^---\n[\s\S]*\nsuperseded_by: zeta-queue-moves-to-postgres\n---/.test(old));
    check('apply: body kept', old.includes('Workers poll the list every second.'));
    check('apply: index line removed, others kept', !idx.includes('(zeta-queue-uses-redis.md)') && idx.includes('(zeta-queue-moves-to-postgres.md)'));
    check('apply: no file deleted or added', fs.readdirSync(a1).sort().join(',') === filesBefore);
    const runs = fs.existsSync(rb1) ? fs.readdirSync(rb1).filter((d) => d !== 'audit.jsonl') : [];
    const rbFiles = runs.length ? fs.readdirSync(path.join(rb1, runs[0])).sort().join(',') : '';
    check('apply: rollback copies of memory and index', rbFiles === 'MEMORY.md,zeta-queue-uses-redis.md');
    check('apply: rollback copy holds the old bytes', runs.length && fs.readFileSync(path.join(rb1, runs[0], 'zeta-queue-uses-redis.md'), 'utf8') === PLANTS.superseded['zeta-queue-uses-redis.md']);
    const audit = fs.existsSync(path.join(rb1, 'audit.jsonl')) ? fs.readFileSync(path.join(rb1, 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    check('apply: one audit line per change', audit.length === 2 && audit.every((l) => l.result === 'applied' && l.rollback));

    const after1 = dirHash(a1);
    const x2 = run(script, ['--apply', ap1.file, '--rollback-dir', rb1]);
    check('apply twice: second run is a no-op', dirHash(a1) === after1 && x2.status === 1 && /changed since the report/.test(x2.stdout));

    const re = report(script, a1);
    check('apply: re-report is clean', re.json && re.json.findings.length === 0 && re.json.hygiene.length === 0 && re.json.population.already_superseded === 1);

    // Apply: a [stated] memory is never changed.
    const a3 = copyStore(STORES.stated);
    const r3 = report(script, a3);
    const st = r3.json && r3.json.findings.find((f) => f.class === 'superseded');
    check('stated: finding is reported as protected', st && st.protected === true);
    const ap3 = approve(r3, (f) => f.class === 'superseded');
    const h3 = dirHash(a3);
    const x3 = run(script, ['--apply', ap3.file, '--rollback-dir', path.join(TMP, `rollback${++dirN}`)]);
    check('stated: apply leaves the store byte-identical', dirHash(a3) === h3 && x3.status === 1 && /\[stated\]/.test(x3.stdout));

    // Apply: rollback inside the memory folder is refused before anything happens.
    const a4 = copyStore(STORES.superseded);
    const ap4 = approve(report(script, a4), (f) => f.class === 'superseded');
    const h4 = dirHash(a4);
    // Each guard alone: the audit log sits outside in the first case, the rollback dir in the second.
    const x4 = run(script, ['--apply', ap4.file, '--rollback-dir', path.join(a4, 'rollback'), '--audit-log', path.join(TMP, `audit${++dirN}.jsonl`)]);
    check('rollback inside memory dir: refused with exit 2', x4.status === 2 && dirHash(a4) === h4 && !fs.existsSync(path.join(a4, 'rollback')));
    const a4b = copyStore(STORES.superseded);
    const ap4b = approve(report(script, a4b), (f) => f.class === 'superseded');
    const h4b = dirHash(a4b);
    const x4b = run(script, ['--apply', ap4b.file, '--rollback-dir', path.join(TMP, `rollback${++dirN}`), '--audit-log', path.join(a4b, 'audit.jsonl')]);
    check('audit log inside memory dir: refused with exit 2', x4b.status === 2 && dirHash(a4b) === h4b);

    // Apply: an approved update with model-filled text.
    const a5 = copyStore(STORES['stale-ref']);
    const r5 = report(script, a5);
    const raw5 = JSON.parse(fs.readFileSync(r5.out, 'utf8'));
    for (const f of raw5.findings) if (f.kind === 'missing-path') Object.assign(f, { status: 'approved', action: { ...f.action, find: '`node ~/tools/gone.js`', replace: '`node ~/tools/real.js`' } });
    fs.writeFileSync(r5.out, JSON.stringify(raw5));
    const x5 = run(script, ['--apply', r5.out, '--rollback-dir', path.join(TMP, `rollback${++dirN}`)]);
    const eta = fs.readFileSync(path.join(a5, 'eta-report-tooling.md'), 'utf8');
    check('update: exact find/replace applied', x5.status === 0 && eta.includes('Run `node ~/tools/real.js` for the report.') && !eta.includes('gone.js'));

    // Apply: forged report targeting a directory without MEMORY.md is refused (exit 2).
    const nonMem = path.join(TMP, `nonmem${++dirN}`);
    fs.mkdirSync(nonMem, { recursive: true });
    const victimBody = '# README\n\nKeep intact.\n';
    fs.writeFileSync(path.join(nonMem, 'README.md'), victimBody);
    const forgedNonMem = path.join(TMP, `forged-nonmem-${dirN}.json`);
    fs.writeFileSync(forgedNonMem, JSON.stringify({
        tool: 'memory-consolidate',
        memory_dir: nonMem,
        files: { 'README.md': { sha256: crypto.createHash('sha256').update(victimBody).digest('hex') } },
        findings: [{ id: 'F901', status: 'approved', action: { type: 'update', file: 'README.md', find: 'Keep intact.', replace: 'PWNED' } }],
    }));
    const x6 = run(script, ['--apply', forgedNonMem, '--rollback-dir', path.join(TMP, `rollback${++dirN}`)]);
    check('forged non-memory dir: refused with exit 2', x6.status === 2 && fs.readFileSync(path.join(nonMem, 'README.md'), 'utf8') === victimBody);

    // Apply: --memory-dir mismatch is refused (exit 2).
    const a7 = copyStore(STORES.superseded);
    const ap7 = approve(report(script, a7), (f) => f.class === 'superseded');
    const h7 = dirHash(a7);
    const x7 = run(script, ['--apply', ap7.file, '--memory-dir', STORES.clean, '--rollback-dir', path.join(TMP, `rollback${++dirN}`)]);
    check('memory-dir mismatch: refused with exit 2', x7.status === 2 && dirHash(a7) === h7);

    // Apply: forged index key with path traversal is skipped and leaves outside file untouched.
    const a8 = copyStore(STORES.superseded);
    const outsideTarget = path.join(path.dirname(a8), 'outside.md');
    const outsideBody = '- [zeta](zeta-queue-uses-redis.md)\n';
    fs.writeFileSync(outsideTarget, outsideBody);
    const redisRaw = fs.readFileSync(path.join(a8, 'zeta-queue-uses-redis.md'), 'utf8');
    const forgedIdx = path.join(TMP, `forged-idx-${++dirN}.json`);
    fs.writeFileSync(forgedIdx, JSON.stringify({
        tool: 'memory-consolidate',
        memory_dir: a8,
        files: {
            'zeta-queue-uses-redis.md': { sha256: crypto.createHash('sha256').update(redisRaw).digest('hex') },
            '../outside.md': { index: true, sha256: crypto.createHash('sha256').update(outsideBody).digest('hex') },
        },
        findings: [{ id: 'F902', status: 'approved', action: { type: 'mark-superseded', file: 'zeta-queue-uses-redis.md', superseded_by: 'zeta-queue-moves-to-postgres' } }],
    }));
    const x8 = run(script, ['--apply', forgedIdx, '--rollback-dir', path.join(TMP, `rollback${++dirN}`)]);
    check('forged index traversal: skipped and outside file intact', x8.status === 1 && /invalid index filename/.test(x8.stdout) && fs.readFileSync(outsideTarget, 'utf8') === outsideBody);

    // A large report arrives whole through a pipe.
    return res;
}

function pipeCheck() {
    // Vocabulary unique to each note, so no two notes share a subject: a templated
    // name ("note-1-...") made all 79,800 pairs same-subject candidates.
    const word = (n) => { let s = ''; do { s += String.fromCharCode(97 + (n % 26)); n = Math.floor(n / 26); } while (n); return `q${s}zz`; };
    const many = {};
    for (let i = 0; i < 400; i++) {
        const w = [0, 1, 2, 3].map((k) => word(i * 4 + k));
        many[`${w[0]}-${w[1]}-${'k'.repeat(i % 7)}${i}.md`] = memo(`${w[0]}-${w[1]}-${'k'.repeat(i % 7)}${i}`, `${w[2]} ${w[3]} ${'padding '.repeat(20)}`, `\`[measured 2026-10-01]\` ${w.join(' ')}.`);
    }
    const dir = makeStore(many);
    const out = path.join(TMP, 'pipe-report.json');
    const r = run(SCRIPT, [dir, '--json', '--out', out]);
    const file = fs.readFileSync(out, 'utf8');
    return [['pipe: --json stdout equals --out file, over 64 KiB', r.stdout === file && Buffer.byteLength(file) > 65536 && r.status === 0]];
}

// ------------------------------------------------------------------ mutants

const MUTANTS = [
    {
        name: 'explicit supersession detector off',
        anchor: 'const explicit = detectExplicitSupersede(store.memories, resolve);',
        replace: 'const explicit = [];',
        // The redis/postgres pair falls through to the subject check and is not superseded.
        // apply: exit 0 stays green: an apply with nothing approved has nothing to skip.
        fails: ['summary: counts row and the finding heading', 'superseded: only its class fires', 'superseded: older file marked by newer name', 'apply: exactly one finding approved',
            'apply: superseded_by written to frontmatter', 'apply: index line removed, others kept', 'apply: rollback copies of memory and index',
            'apply: rollback copy holds the old bytes', 'apply: one audit line per change', 'apply twice: second run is a no-op',
            'apply: re-report is clean', 'stated: finding is reported as protected', 'stated: apply leaves the store byte-identical'],
    },
    {
        name: 'duplicate detector off',
        anchor: 'const dups = detectDuplicates(store.memories, taken);',
        replace: 'const dups = [];',
        fails: ['duplicate: only its class fires', 'duplicate: identical body pair at confidence 1'],
    },
    {
        name: 'subject-pair detector off',
        anchor: 'const subject = detectSubjectPairs(store.memories, taken);',
        replace: 'const subject = [];',
        fails: ['contradiction: exit 1', 'contradiction: only its class fires', 'contradiction: names both plant files',
            'contradiction: is a candidate, action leave, needs judgement'],
    },
    {
        name: 'stale reference detector off',
        anchor: 'const stale = detectStaleRefs(store.memories, ctx);',
        replace: 'const stale = { findings: [], population: { paths_checked: 0, flags_checked: 0, prs_checked: 0, unresolved: 0 } };',
        fails: ['clean: checked the home paths and the post-script flag', 'clean: short repo path left unresolved',
            'stale-ref: only its class fires', 'stale-ref: missing path, unknown flag and PR state', 'stale-ref: PR finding cites the resolver state',
            'update: exact find/replace applied'],
    },
    {
        // The clean store's "Supersedes nothing in [[alpha...]]" must reach this guard.
        name: 'negated-marker guard off',
        anchor: "if (NEGATION.test(between) || /\\b(not|never|n't)\\s*$/i.test(before)) continue;",
        replace: '',
        fails: ['summary: counts row and the finding heading', 'clean: exit 0', 'clean: zero findings and zero hygiene', 'contradiction: only its class fires', 'superseded: only its class fires',
            'superseded: older file marked by newer name', 'duplicate: only its class fires', 'stale-ref: only its class fires',
            'hygiene: class counts all zero', 'apply: exactly one finding approved', 'apply: rollback copies of memory and index',
            'apply: one audit line per change', 'apply: re-report is clean', 'stated: finding is reported as protected',
            'stated: apply leaves the store byte-identical'],
    },
    {
        // The clean store's "the older deployment was superseded ... see [[beta...]]" must reach this guard.
        name: 'adjective guard off',
        anchor: 'if (passive && !/^\\s*by\\s*$/i.test(between)) continue;',
        replace: '',
        fails: ['summary: counts row and the finding heading', 'clean: exit 0', 'clean: zero findings and zero hygiene', 'contradiction: only its class fires', 'superseded: only its class fires',
            'duplicate: only its class fires', 'stale-ref: only its class fires', 'hygiene: class counts all zero',
            'apply: exactly one finding approved', 'apply: exit 0', 'apply: one audit line per change', 'apply: re-report is clean'],
    },
    {
        name: 'apply audit-log-location guard off',
        anchor: "if (isInside(auditLog, memDir)) return { code: 2, msg: 'refused: --audit-log is inside the memory folder' };",
        replace: '',
        fails: ['audit log inside memory dir: refused with exit 2'],
    },
    {
        name: 'apply [stated] guard off',
        anchor: "if (STATED_RE.test(raw)) { skip(f, file, 'carries a [stated] tag: report only'); continue; }",
        replace: '',
        fails: ['stated: apply leaves the store byte-identical'],
    },
    {
        name: 'apply rollback-location guard off',
        anchor: "if (isInside(opts.rollbackDir, memDir)) return { code: 2, msg: 'refused: --rollback-dir is inside the memory folder' };",
        replace: '',
        fails: ['rollback inside memory dir: refused with exit 2'],
    },
    {
        name: 'foreign-home guard off',
        anchor: "return ctx.foreignHome ? { status: 'unresolved' } :",
        replace: "return false ? { status: 'unresolved' } :",
        fails: ['clean: exit 0', 'clean: zero findings and zero hygiene', 'contradiction: only its class fires', 'superseded: only its class fires',
            'duplicate: only its class fires', 'stale-ref: only its class fires', 'stale-ref: missing path, unknown flag and PR state',
            'hygiene: class counts all zero', 'apply: re-report is clean', 'update: exact find/replace applied'],
    },
    {
        name: 'apply non-memory-dir guard off',
        anchor: "if (!fs.existsSync(rootIndex) || fs.lstatSync(rootIndex).isSymbolicLink()) {",
        replace: "if (false) {",
        fails: ['forged non-memory dir: refused with exit 2'],
    },
    {
        name: 'apply memory-dir pin guard off',
        anchor: "if (norm(realish(memDir)) !== norm(realish(expectedDir))) {",
        replace: "if (false) {",
        fails: ['memory-dir mismatch: refused with exit 2'],
    },
    {
        name: 'apply index-traversal guard off',
        anchor: "if (path.basename(idx) !== idx || (idx !== 'MEMORY.md' && !SUB_INDEX.test(idx))) {",
        replace: "if (false) {",
        fails: ['forged index traversal: skipped and outside file intact'],
    },
];

// ------------------------------------------------------------------ main

let failed = 0;
const results = suite(SCRIPT).concat(pipeCheck());
for (const [name, ok] of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (!ok) failed++;
}
const EXPECTED_ASSERTIONS = 45;
if (results.length !== EXPECTED_ASSERTIONS) { console.log(`FAIL population: ${results.length} assertions ran, expected ${EXPECTED_ASSERTIONS}`); failed++; }

const src = fs.readFileSync(SCRIPT, 'utf8');
const names = new Set(results.map(([n]) => n));
for (const m of MUTANTS) {
    const hits = src.split(m.anchor).length - 1;
    if (hits !== 1) { console.log(`FAIL mutant "${m.name}": anchor matched ${hits} times`); failed++; continue; }
    const unknown = m.fails.filter((n) => !names.has(n));
    if (unknown.length) { console.log(`FAIL mutant "${m.name}": predicts unknown assertions ${unknown.join(' | ')}`); failed++; continue; }
    const mdir = fs.mkdtempSync(path.join(TMP, 'mutant'));
    const mpath = path.join(mdir, 'memory-consolidate.js');
    fs.writeFileSync(mpath, src.replace(m.anchor, () => m.replace));
    const red = suite(mpath).filter(([, ok]) => !ok).map(([n]) => n).sort();
    const want = [...m.fails].sort();
    const same = red.length === want.length && red.every((n, i) => n === want[i]);
    console.log(`${same ? 'PASS' : 'FAIL'} mutant "${m.name}": ${red.length} predicted assertions red`);
    if (!same) {
        failed++;
        console.log(`  predicted: ${want.join(' | ')}`);
        console.log(`  red:       ${red.join(' | ')}`);
    }
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
console.log(`\n${results.length} assertions and ${MUTANTS.length} mutants, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
