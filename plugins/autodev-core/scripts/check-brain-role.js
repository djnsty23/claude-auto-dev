#!/usr/bin/env node
'use strict';
/**
 * check-brain-role.js - refuse a `~/.claude/brain-role.json` that names a dead
 * session.
 *
 * WHY. That file is read by two hooks: `stop-brain-report.js`, which tells
 * every session's Stop hook where to send its idle report, and
 * `coordinator-write-guard.js`, which arms the product-repo rail for the session
 * it names. It is hand-written at boot, and `[measured 2026-09-04]` it was wrong
 * twice in one day by two mechanisms: a `peer_name` with a stale suffix that no
 * peer could resolve, then a whole record naming a session archived the previous
 * afternoon. Under the second, every Stop hook routed idle reports to a dead
 * Brain for a day, the guard protected nobody while being believed, and because
 * a peer name resolves through a WORKTREE the reports landed on whichever session
 * later occupied that directory: three inside one hour, two of them client
 * sessions. A third error the same afternoon wrote the desktop uuid into
 * `session_id`, which the hooks compare against the CLI session uuid, so the
 * guard stayed inert after the "fix".
 *
 * A hand-maintained field read by a hook wants a check, not another correction.
 *
 * WHAT IT READS, and none of it is an MCP call, so a hook can afford it:
 *
 *   ~/.claude/sessions/<pid>.json   one file per live CLI session: `pid`,
 *                                   `sessionId` (the CLI uuid the hook payload
 *                                   carries), `name` (the peer name). Liveness is
 *                                   the pid answering `process.kill(pid, 0)`.
 *   the desktop session store       `local_<uuid>.json` records, NESTED two
 *                                   directories down; `cliSessionId` is the only
 *                                   field that joins them to the CLI uuid.
 *
 * `process.kill(pid, 0)` DOES distinguish on Windows under Node: measured alive
 * for a live peer's pid and ESRCH for 999999. Python's os.kill raises for both,
 * which is where "the pid check does not work on Windows" came from. EPERM is
 * alive: a process you cannot signal still exists.
 *
 * FOUR STATES, and only one of them is a pass:
 *   absent    no role file            -> no coordinator claimed; exit 0
 *   ok        every field checks      -> exit 0
 *   degraded  a field is stale AND at least one address is still VERIFIED live
 *                                     -> exit 2, naming which address reaches
 *                                        and which field to re-stamp
 *   fault     nothing reaches, or an address reaches a stranger -> exit 2
 *   (a store that cannot be found is NOT CHECKED, printed as such, never a pass
 *    -- and never a `degraded` either: `degraded` is derived only from an
 *    address positively verified live against a registry that was READ, so it
 *    cannot be reached by "the check did not run". Absent coverage is reported
 *    as `unchecked` and stays out of the verdict.)
 *
 * WHY `degraded` IS A STATE AND NOT A REMARK IN THE PROSE. `[measured
 * 2026-09-08]` `peer_name` decays on every restart -- one coordinator's went
 * -c1 -> -d2 -> -ab -> -31 -> -a7 inside a day -- while `session_id` and
 * `desktop_session_id` did not move. render() has said "THIS RECORD IS PARTLY
 * STALE AND STILL REACHABLE. Use desktop session id ..." since 2026-09-06, and
 * the STRUCTURED verdict said `fault` at the same moment, on the same call. So
 * `stop-brain-report.js`, which reads the verdict and not the prose, told five
 * sessions in one day that nobody could be reached and to escalate to a person.
 * Every one of them reached the coordinator anyway, at the address printed in
 * the same record. Two consumers of one function disagreed because only one of
 * them was handed the distinction. It is `reach` on the returned object now,
 * and render() reads that rather than recomputing it, so a caller and the
 * human-readable text cannot say different things again.
 *
 * FAILS LOUD, NOT OPEN. A silently wrong route produces no error at either end:
 * the sender thinks it delivered and the recipient never hears. So a stale
 * record is a visible refusal naming the dead id, and there is deliberately no
 * cwd fallback anywhere in here: a worktree outlives the session in it, so
 * resolving a coordinator by directory finds a place, not a correspondent.
 *
 * Usage:
 *   node check-brain-role.js --status            human-readable, exit 0/2
 *                                                (0 = absent or ok; 2 = degraded
 *                                                or fault: both need the record
 *                                                rewritten before it is broadcast)
 *   node check-brain-role.js --json
 *   node check-brain-role.js --selftest          fixture with this process's own
 *                                                pid live and 999999 dead
 *   node check-brain-role.js --role <file>       (default $AUTODEV_BRAIN_ROLE_FILE,
 *                                                else ~/.claude/brain-role.json)
 *   node check-brain-role.js --sessions-dir <d>  (default $AUTODEV_SESSIONS_DIR,
 *                                                else ~/.claude/sessions)
 *   node check-brain-role.js --gemini-home <d>   (default $AGY_GEMINI_HOME,
 *                                                else ~/.gemini; used only when
 *                                                role.runtime === "antigravity")
 *   store: $CLAUDE_SESSION_STORE, else claude-paths.sessionStore()
 *
 *   const { checkBrainRole } = require('./check-brain-role.js');
 *   checkBrainRole({ roleFile, role, sessionsDir, store })   // never throws
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const claudePaths = require('./claude-paths.js');

const REQUIRED = ['session_id', 'peer_name', 'desktop_session_id'];
const STORE_DEPTH = 4;

function readJSON(p) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function defaultRoleFile() {
    return process.env.AUTODEV_BRAIN_ROLE_FILE || path.join(claudePaths.configDir(), 'brain-role.json');
}

function defaultSessionsDir() {
    return process.env.AUTODEV_SESSIONS_DIR || path.join(claudePaths.configDir(), 'sessions');
}

function defaultStore() {
    try { return require(path.join(__dirname, 'claude-paths.js')).sessionStore(); } catch { return null; }
}

/** Does `pid` answer? EPERM counts as alive: it exists and is somebody else's. */
function isPidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return false;
    try { process.kill(n, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

/**
 * Every `<pid>.json` in the sessions dir, parsed, with `alive` decided by the
 * pid rather than by the file's presence: a file can outlive its process.
 */
function readLiveSessions(dir) {
    const out = { dir, readable: false, files: 0, live: [], dead: 0 };
    let names;
    try { names = fs.readdirSync(dir); } catch { return out; }
    out.readable = true;
    for (const f of names) {
        if (!/^\d+\.json$/.test(f)) continue;
        const rec = readJSON(path.join(dir, f));
        if (!rec || typeof rec !== 'object') continue;
        out.files++;
        const pid = Number(rec.pid) || Number(f.slice(0, -5));
        if (isPidAlive(pid)) out.live.push({ pid, sessionId: String(rec.sessionId || ''), name: String(rec.name || ''), file: f });
        else out.dead++;
    }
    return out;
}

/**
 * Walk the store (it nests) for one `local_<id>.json` record by its sessionId.
 *
 * `{ count: false }` is the hot path for a hook. `[measured 2026-10-25]` a store
 * of 2,397 records and 693 MB took 3.5 s to parse in full, inside a 5 s Stop
 * hook, to find ONE record. Records are named for their id, so this walks the
 * directories by name and parses only the file named `<id>.json`. `records` is
 * then a count of names, `archived` is null (not counted, never zero), and
 * `counted` is false. With no file of that name, it falls back to the full
 * parse, which also matches a record by the sessionId inside it.
 */
function findStoreRecord(store, desktopId, opts) {
    const count = !(opts && opts.count === false);
    if (!count && store && desktopId) {
        const fast = findStoreRecordByName(store, String(desktopId));
        if (fast.record) return fast;
    }
    const out = { store, readable: false, records: 0, archived: 0, record: null, counted: true };
    if (!store) return out;
    const want = desktopId ? String(desktopId) : null;
    const walk = (dir, depth) => {
        if (depth > STORE_DEPTH) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        out.readable = true;
        for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { walk(p, depth + 1); continue; }
            if (!e.isFile() || !e.name.startsWith('local_') || !e.name.endsWith('.json')) continue;
            const rec = readJSON(p);
            if (!rec || typeof rec !== 'object') continue;
            out.records++;
            if (rec.isArchived) out.archived++;
            if (want && !out.record && (String(rec.sessionId || '') === want || e.name === want + '.json')) {
                out.record = { file: p, sessionId: String(rec.sessionId || ''), cliSessionId: String(rec.cliSessionId || ''), isArchived: !!rec.isArchived, title: rec.title || null };
            }
        }
    };
    walk(store, 0);
    return out;
}

/** The name-only walk behind `{ count: false }`: parses one file at most. */
function findStoreRecordByName(store, want) {
    const out = { store, readable: false, records: 0, archived: null, record: null, counted: false };
    const target = want + '.json';
    const walk = (dir, depth) => {
        if (depth > STORE_DEPTH) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        out.readable = true;
        for (const e of entries) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { walk(p, depth + 1); continue; }
            if (!e.isFile() || !e.name.startsWith('local_') || !e.name.endsWith('.json')) continue;
            out.records++;
            if (out.record || e.name !== target) continue;
            const rec = readJSON(p);
            if (!rec || typeof rec !== 'object') continue;
            out.record = { file: p, sessionId: String(rec.sessionId || ''), cliSessionId: String(rec.cliSessionId || ''), isArchived: !!rec.isArchived, title: rec.title || null };
        }
    };
    walk(store, 0);
    return out;
}

/** The shape every result carries, so a caller never needs a null check. */
function emptyReach() {
    return { usable: [], unusable: [], unchecked: [], collision: false };
}

/**
 * The check. Never throws.
 *
 * @param {{roleFile?:string, role?:object, sessionsDir?:string, store?:string|null, countStore?:boolean}} [opts]
 * @returns {{state:'absent'|'ok'|'degraded'|'fault', roleFile:string, role:object|null,
 *            faults:Array<{code:string, detail:string, field:string|null, short:string}>,
 *            lines:string[],
 *            reach:{usable:Array<{field:string, value:string, label:string}>,
 *                   unusable:Array<{field:string, code:string, why:string}>,
 *                   unchecked:Array<{field:string, value:string, why:string}>,
 *                   collision:boolean},
 *            population:{scanned:boolean, unreadWhy:string|null,
 *                        sessionsDir:string, sessionFiles:number, livePids:number, deadPids:number,
 *                        sessionsReadable:boolean|null, store:string|null, storeReadable:boolean|null,
 *                        storeRecords:number, storeArchived:number}}}
 *            (`scanned:false` means neither registry was opened, and both readable
 *             flags are then `null`, never `false`: not looking is not failing.)
 */
function checkBrainRole(opts) {
    const o = opts || {};
    const roleFile = o.roleFile || defaultRoleFile();
    const sessionsDir = o.sessionsDir || defaultSessionsDir();
    const store = o.store === undefined ? defaultStore() : o.store;
    const faults = [];
    const lines = [];
    /* `field` and `short` exist so `reach` below can be built from the faults
       themselves rather than from a code->field map kept beside them: a map is
       a second place to edit when a fault is added, and the edit that gets
       missed is the one that silently drops a field out of the advice. */
    const fault = (code, detail, field, short) => faults.push({
        code, detail, field: field || null, short: short || code,
    });
    /* A field nothing could be READ about. Kept apart from the faults on
       purpose: "the registry was unreadable" is not evidence that the address
       is dead, and folding the two together is how a red overstates itself. */
    const unchecked = [];
    // Declared before any early return: finish() reads both, and an unparseable
    // role file returns before the registries are read.
    let sessions = null;
    let found = { store: store || null, readable: false, records: 0, archived: 0, record: null };
    // Same reason, and the selftest caught it: `addresses` is computed near the
    // end, and the unparseable-role path returns before that. A `const` there
    // put finish() in its temporal dead zone, so the early return crashed while
    // every live path passed. Declared here, null-checked by the renderer.
    let addresses = null;
    // Same reason again: finish() renders it, and the unparseable-role path
    // returns before it is filled in.
    let reach = emptyReach();

    let role = o.role || null;
    if (!role) {
        if (!fs.existsSync(roleFile)) {
            return { state: 'absent', roleFile, role: null, faults, lines: ['no role file at ' + roleFile + ': no coordinator has claimed this machine'], reach, population: unreadPopulation(sessionsDir, store, 'no role file to check against') };
        }
        role = readJSON(roleFile);
        if (!role || typeof role !== 'object') {
            fault('unreadable', roleFile + ' is present and did not parse as a JSON object');
            return finish('fault', 'the role file did not parse, so there is nothing to check against');
        }
    }

    if (role.runtime === 'antigravity') {
        return checkAntigravityBrainRole(role, roleFile, o);
    }

    for (const k of REQUIRED) {
        if (typeof role[k] !== 'string' || !role[k].trim()) fault('missing-field', '`' + k + '` is absent; a role file with one address reaches half the fleet and one with no session_id arms no guard', k, 'absent from the record');
    }

    sessions = readLiveSessions(sessionsDir);
    const byId = new Map(sessions.live.map((s) => [s.sessionId, s]));
    const byName = new Map(sessions.live.map((s) => [s.name, s]));

    if (!sessions.readable) {
        fault('sessions-unreadable', 'could not read ' + sessionsDir + ', so no session can be shown live');
        /* ⚠️ `session_id` DOES NOT GO IN HERE, BECAUSE `unchecked` IS RENDERED AS
           A LIST OF ADDRESSES TO TRY. Both consumers say "try that address
           before you conclude there is nobody there", and `session_id` is not an
           address in any registry: it is the CLI uuid the hooks compare against
           their payload, and sending a reader to it is the 2026-09-04 defect
           verbatim -- a peer got `Session not found` against it twice. That its
           liveness could not be established is already reported, by the
           `sessions-unreadable` fault one line up.

           `[measured 2026-09-09]` it WAS in this list from 2026-09-08 until
           today. The invariant is stated three times in these two files and the
           branch that broke it was written in the same commit as one of the
           statements, because the list looked like "fields we could not check"
           at the point it is built and only becomes "addresses to try" where it
           is rendered, two functions away. A list whose meaning is fixed by its
           renderer needs the constraint at the push site, which is this comment. */
        for (const k of ['peer_name']) {
            if (typeof role[k] === 'string' && role[k]) unchecked.push({ field: k, value: role[k], why: 'no readable sessions directory at ' + sessionsDir });
        }
    } else {
        if (typeof role.session_id === 'string' && role.session_id) {
            const s = byId.get(role.session_id);
            if (s) lines.push('session_id ' + role.session_id + ' -> live session, pid ' + s.pid + (s.name ? ' (' + s.name + ')' : ''));
            else fault('dead-session', 'session_id ' + role.session_id + ' has NO live session file under ' + sessionsDir + ' (' + sessions.live.length + ' live of ' + sessions.files + ' scanned); it is archived, dead, or not a CLI session uuid at all', 'session_id', 'no live session carries that id');
        }
        if (typeof role.peer_name === 'string' && role.peer_name) {
            const s = byName.get(role.peer_name);
            if (s) lines.push('peer_name ' + role.peer_name + ' -> live session, pid ' + s.pid);
            else fault('dead-peer', 'peer_name ' + role.peer_name + ' is not the name of any live session under ' + sessionsDir + ' (' + sessions.live.length + ' live); a message to it resolves nowhere', 'peer_name', 'not the name of any live session');
        }
        const a = byId.get(role.session_id), b = byName.get(role.peer_name);
        if (a && b && a.file !== b.file) {
            fault('mismatch', 'session_id belongs to pid ' + a.pid + ' (' + a.name + ') but peer_name belongs to pid ' + b.pid + '; one record, two sessions');
        }
    }

    found = findStoreRecord(store, role.desktop_session_id, { count: o.countStore !== false });
    if (typeof role.desktop_session_id === 'string' && role.desktop_session_id) {
        if (!found.readable) {
            lines.push('desktop_session_id ' + role.desktop_session_id + ' -> NOT CHECKED: no readable desktop store' + (store ? ' at ' + store : ''));
            unchecked.push({ field: 'desktop_session_id', value: role.desktop_session_id, why: 'no readable desktop store' + (store ? ' at ' + store : '') });
        } else if (!found.record) {
            fault('unknown-desktop', 'desktop_session_id ' + role.desktop_session_id + ' has no record in the desktop store (' + found.records + ' records read); nothing can be messaged at it', 'desktop_session_id', 'no record in the desktop store');
        } else if (found.record.isArchived) {
            fault('archived-desktop', 'desktop_session_id ' + role.desktop_session_id + ' is ARCHIVED in the desktop store' + (found.record.title ? ' ("' + found.record.title + '")' : ''), 'desktop_session_id', 'its desktop record is archived');
        } else if (typeof role.session_id === 'string' && role.session_id && found.record.cliSessionId && found.record.cliSessionId !== role.session_id) {
            fault('desktop-mismatch', 'desktop record ' + role.desktop_session_id + ' belongs to CLI session ' + found.record.cliSessionId + ', not to session_id ' + role.session_id + '; the two registries key differently and nothing converts one uuid into the other', 'desktop_session_id', 'its desktop record belongs to another CLI session');
        } else {
            lines.push('desktop_session_id ' + role.desktop_session_id + ' -> live desktop record, cliSessionId matches');
        }
    }

    /* THREE PROPERTIES, AND THE ADVICE NEEDS ALL THREE. They are named here
       rather than described in a comment, because three adjectives in prose get
       collapsed back into "works" by whoever edits next.

         resolves      the lookup returned a record
         attributable  that record belongs to THIS role record, via an anchor
         reachable     the session behind it is actually live

       For `peer_name` resolves and reachable coincide, because `byName` is built
       from live sessions only. For `desktop_session_id` they do NOT: a record
       can be present and unarchived while its `cliSessionId` names a session
       that is gone, and messaging it then reaches nobody.

       ANCHORS IN ORDER, because attribution has two possible witnesses and
       stopping at the first gives up early. A handover with a live desktop
       record is decidable — either `peer_name` names the session that record
       points at, or it names somebody else — and "do not message this" is an
       answer an operator can act on where silence is not. */
    const liveSelf = byId.get(role.session_id);
    const peerSession = byName.get(role.peer_name);

    /* ANCHOR 2 IS THE TWO ADDRESSES CORROBORATING EACH OTHER, not the desktop
       record alone. Working the fixtures out is what showed the difference, and
       it is worth stating because the first version of this looked right.

       When `session_id` is dead, every address that points AT that session is
       also unreachable, so a desktop record faithfully naming the dead id yields
       attributable-but-not-reachable and nothing is usable. Correct, and it
       makes anchor 2 useless in the case it was invented for.

       The case where it earns its keep is a PARTLY UPDATED record: somebody
       rewrote `peer_name` and `desktop_session_id` to the new session and left
       `session_id` behind. Then two independent witnesses name the same live
       session, and the stale field is the third. Two agreeing beats one
       disagreeing, so that session anchors and both addresses are usable.

       If they do NOT agree, there is no anchor and nothing is offered. */
    const anchor = liveSelf
        ? { id: role.session_id, via: 'session_id', live: true }
        : (peerSession && found.record && !found.record.isArchived
            && found.record.cliSessionId && peerSession.sessionId === found.record.cliSessionId
            ? { id: peerSession.sessionId, via: 'peer_name and the desktop record agreeing', live: true }
            : null);
    addresses = {
        anchor,
        peer: {
            value: role.peer_name || null,
            resolves: !!peerSession,
            attributable: !!(peerSession && anchor && peerSession.sessionId === anchor.id),
            reachable: !!peerSession,
        },
        desktop: {
            value: role.desktop_session_id || null,
            resolves: !!(found.record && !found.record.isArchived),
            attributable: !!(found.record && anchor && found.record.cliSessionId === anchor.id),
            reachable: !!(found.record && !found.record.isArchived
                && found.record.cliSessionId && byId.has(found.record.cliSessionId)),
        },
    };
    addresses.peer.usable = addresses.peer.resolves && addresses.peer.attributable && addresses.peer.reachable;
    addresses.desktop.usable = addresses.desktop.resolves && addresses.desktop.attributable && addresses.desktop.reachable;

    /* THE `a && b` GAP. The mismatch check above is written
       `if (a && b && a.file !== b.file)`, which cannot fire when `a` is
       missing — and a dead `session_id` IS the handover case: a coordinator
       archived, its record inherited, its NAME FREED FOR REUSE. So the one
       check that catches a stranger is switched off exactly where strangers
       come from, and the output reads `peer_name -> live session, pid <a
       stranger's>` with nothing to say it is not ours.

       A correctness check gated on the completeness of its inputs is switched
       off exactly when the inputs are incomplete, and incomplete inputs are
       usually the dangerous case. This restores it for that case only, so the
       two never double-report. */
    if (peerSession && !liveSelf && !addresses.peer.attributable) {
        fault('unattributable-peer', 'peer_name ' + role.peer_name + ' resolves to a LIVE session (pid '
            + peerSession.pid + ') but session_id is dead, so nothing attributes that name to this record'
            + (anchor ? '; ' + anchor.via + ' anchors to ' + anchor.id + ', which that session does not carry' : '; no anchor survives')
            + '. A name freed by an archived session can be taken by another, so this may be a stranger. Message nobody at it.',
            'peer_name', 'it resolves to a session nothing attributes to this record');
    }

    /* THE VERDICT THE PROSE ALREADY REACHED. render() has split these three ways
       since 2026-09-06 and the returned `state` did not, which is the whole
       defect: see the header. Everything below is a rearrangement of values
       computed above -- no new lookup, so a caller cannot be told anything the
       operator-facing text is not also told.

       THE STABLE ADDRESS IS OFFERED FIRST. `peer_name` takes a fresh suffix on
       every restart and `desktop_session_id` does not, and a reader takes the
       first address it is given, so the first one given is the one least likely
       to have decayed since the record was written. `session_id` is in neither
       list: it is the CLI uuid the hooks compare against their payload, it is
       not an address in any registry, and printing it as one sent peers to a
       dead one until 2026-09-04. */
    if (addresses.desktop.usable) reach.usable.push({ field: 'desktop_session_id', value: addresses.desktop.value, label: 'desktop session id `' + addresses.desktop.value + '`' });
    if (addresses.peer.usable) reach.usable.push({ field: 'peer_name', value: addresses.peer.value, label: 'peer name `' + addresses.peer.value + '`' });
    const usableFields = new Set(reach.usable.map((u) => u.field));
    for (const f of faults) {
        if (!f.field || usableFields.has(f.field)) continue;
        if (!reach.unusable.some((u) => u.field === f.field)) reach.unusable.push({ field: f.field, code: f.code, why: f.short });
    }
    reach.unchecked = unchecked.filter((u) => !usableFields.has(u.field));
    reach.collision = !reach.usable.length && faults.some((f) => f.code === 'mismatch'
        || f.code === 'desktop-mismatch' || f.code === 'unattributable-peer');

    /* `degraded` IS DERIVED FROM `reach.usable` AND NOTHING ELSE, and every
       member of that list came from `addresses.*.usable`, which is
       resolves && attributable && reachable -- three properties each measured
       against a registry that was actually READ. An unreadable registry yields
       no record, so `resolves` is false and the field lands in `unchecked`
       instead. That is the structural reason `degraded` cannot be reached by
       "the check did not run", and it is asserted in the selftest rather than
       left to this comment. */
    return finish(faults.length === 0 ? 'ok'
        : (reach.usable.length && !reach.collision ? 'degraded' : 'fault'));

    function finish(state, unreadWhy) {
        // Both registries are read together or not at all, so `sessions` being
        // null is the whole answer to "did this call look".
        if (!sessions) return { state, roleFile, role, faults, lines, addresses, reach, population: unreadPopulation(sessionsDir, store, unreadWhy || 'the registries were not read') };
        return {
            state, roleFile, role, faults, lines, addresses, reach,
            population: {
                scanned: true, unreadWhy: null,
                sessionsDir, sessionFiles: sessions.files,
                livePids: sessions.live.length, deadPids: sessions.dead,
                sessionsReadable: !!sessions.readable,
                store: store || null, storeReadable: !!found.readable,
                storeRecords: found.records, storeArchived: found.archived,
            },
        };
    }
}

/**
 * Query Antigravity ConversationService/GetConversation synchronously through
 * sibling agy-fleet.js. CSRF token stays in env (never argv) and is scrubbed
 * from any error text before returning.
 */
function probeAntigravityService(convId, lsAddress, csrfToken, env, timeoutMs) {
    const fleetScript = path.join(__dirname, 'agy-fleet.js');
    const childEnv = Object.assign({}, env, {
        ANTIGRAVITY_LS_ADDRESS: String(lsAddress),
        ANTIGRAVITY_CSRF_TOKEN: String(csrfToken),
    });
    const r = spawnSync(process.execPath, [fleetScript, 'inspect', convId, '--lines', '0', '--json', '--service-only'], {
        encoding: 'utf8',
        env: childEnv,
        timeout: timeoutMs || 5000,
        windowsHide: true,
    });
    if (r.error) {
        return { ok: false, notFound: false, detail: String(r.error.code || r.error.message || 'spawn error') };
    }
    let parsed = null;
    try { parsed = JSON.parse(r.stdout || ''); } catch { parsed = null; }
    if (r.status === 0 && parsed && parsed.conversation) {
        return { ok: true, conversation: parsed.conversation };
    }
    if (parsed && (parsed.errorCode === 'not_found' || parsed.statusCode === 404)) {
        return { ok: false, notFound: true, detail: parsed.message || 'not found' };
    }
    const rawDetail = (parsed && parsed.message) || (r.stderr || '').trim() || ('exit ' + r.status);
    const detail = csrfToken ? String(rawDetail).split(csrfToken).join('[REDACTED]') : String(rawDetail);
    return { ok: false, notFound: false, detail };
}

/**
 * Validate a brain-role record whose `runtime` is `"antigravity"`.
 * Uses ConversationService/GetConversation when ANTIGRAVITY_LS_ADDRESS and
 * ANTIGRAVITY_CSRF_TOKEN are set, else checks `<geminiHome>/antigravity/brain/<id>`
 * on disk so Claude Code sessions without AGY env can still validate it.
 */
function checkAntigravityBrainRole(role, roleFile, opts) {
    const o = opts || {};
    const env = o.env || process.env;
    const faults = [];
    const lines = [];
    const fault = (code, detail, field, short) => faults.push({
        code, detail, field: field || null, short: short || code,
    });
    const reach = emptyReach();
    const geminiHome = o.geminiHome
        || env.AGY_GEMINI_HOME
        || path.join(claudePaths.homeDir(env), '.gemini');
    const brainDir = path.join(geminiHome, 'antigravity', 'brain');
    const lsAddress = o.lsAddress !== undefined ? o.lsAddress : (env.ANTIGRAVITY_LS_ADDRESS || '');
    const csrfToken = o.csrfToken !== undefined ? o.csrfToken : (env.ANTIGRAVITY_CSRF_TOKEN || '');
    const convId = typeof role.conversation_id === 'string' ? role.conversation_id.trim() : '';

    const makeResult = (state, pop) => ({
        state,
        runtime: 'antigravity',
        roleFile,
        role,
        faults,
        lines,
        addresses: {
            conversation: {
                value: convId || null,
                usable: reach.usable.length > 0,
            },
        },
        reach,
        population: pop,
    });

    if (!convId) {
        fault('missing-conversation-id', '`conversation_id` is absent on an antigravity brain-role record', 'conversation_id', 'absent from the record');
        reach.unusable.push({ field: 'conversation_id', code: 'missing-conversation-id', why: 'absent from the record' });
        return makeResult('fault', {
            scanned: false,
            unreadWhy: 'conversation_id is absent from the antigravity role record',
            runtime: 'antigravity',
            mode: 'none',
            brainDir,
            brainDirs: 0,
            brainDirReadable: null,
            serviceAddress: lsAddress ? String(lsAddress) : null,
            serviceReachable: null,
        });
    }

    if (/[\\/]/.test(convId) || convId === '.' || convId === '..' || convId.includes('..')) {
        fault('invalid-conversation-id', 'conversation_id contains path characters and cannot be resolved', 'conversation_id', 'invalid conversation id');
        reach.unusable.push({ field: 'conversation_id', code: 'invalid-conversation-id', why: 'invalid conversation id' });
        return makeResult('fault', {
            scanned: false,
            unreadWhy: 'conversation_id is invalid',
            runtime: 'antigravity',
            mode: 'none',
            brainDir,
            brainDirs: 0,
            brainDirReadable: null,
            serviceAddress: lsAddress ? String(lsAddress) : null,
            serviceReachable: null,
        });
    }

    if (lsAddress && csrfToken) {
        const probe = probeAntigravityService(convId, lsAddress, csrfToken, env, o.serviceTimeoutMs);
        if (probe.ok) {
            const conv = probe.conversation || {};
            const annotations = conv.annotations || {};
            const stateObj = conv.state || {};
            const title = annotations.title || stateObj.summary || '';
            const runState = stateObj.runState || '';
            if (annotations.archived) {
                fault(
                    'archived-conversation',
                    'conversation_id ' + convId + ' is ARCHIVED in Antigravity ConversationService' + (title ? ' ("' + title + '")' : ''),
                    'conversation_id',
                    'its Antigravity conversation is archived'
                );
                reach.unusable.push({ field: 'conversation_id', code: 'archived-conversation', why: 'its Antigravity conversation is archived' });
                return makeResult('fault', {
                    scanned: true, unreadWhy: null, runtime: 'antigravity', mode: 'service',
                    brainDir, brainDirs: 0, brainDirReadable: null,
                    serviceAddress: String(lsAddress), serviceReachable: true,
                });
            }
            lines.push('conversation_id ' + convId + ' -> live antigravity conversation'
                + (runState ? ' (' + runState + ')' : '')
                + (title ? ' "' + title + '"' : ''));
            reach.usable.push({ field: 'conversation_id', value: convId, label: 'antigravity conversation `' + convId + '`' });
            return makeResult('ok', {
                scanned: true, unreadWhy: null, runtime: 'antigravity', mode: 'service',
                brainDir, brainDirs: 0, brainDirReadable: null,
                serviceAddress: String(lsAddress), serviceReachable: true,
            });
        }
        if (probe.notFound) {
            fault(
                'unknown-conversation',
                'conversation_id ' + convId + ' was not found in Antigravity ConversationService',
                'conversation_id',
                'no conversation with that id'
            );
            reach.unusable.push({ field: 'conversation_id', code: 'unknown-conversation', why: 'no conversation with that id' });
            return makeResult('fault', {
                scanned: true, unreadWhy: null, runtime: 'antigravity', mode: 'service',
                brainDir, brainDirs: 0, brainDirReadable: null,
                serviceAddress: String(lsAddress), serviceReachable: true,
            });
        }
        fault(
            'service-unreachable',
            'Antigravity ConversationService at ' + lsAddress + ' could not be reached (' + probe.detail + ')',
            'conversation_id',
            'ConversationService unreachable'
        );
        reach.unchecked.push({ field: 'conversation_id', value: convId, why: 'ConversationService unreachable (' + probe.detail + ')' });
        return makeResult('fault', {
            scanned: true, unreadWhy: null, runtime: 'antigravity', mode: 'service',
            brainDir, brainDirs: 0, brainDirReadable: null,
            serviceAddress: String(lsAddress), serviceReachable: false,
        });
    }

    let entries;
    try {
        entries = fs.readdirSync(brainDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    } catch {
        fault(
            'antigravity-store-unreadable',
            'could not read Antigravity brain directory at ' + brainDir + ', so conversation_id ' + convId + ' cannot be verified',
            'conversation_id',
            'Antigravity brain directory unreadable'
        );
        reach.unchecked.push({ field: 'conversation_id', value: convId, why: 'no readable antigravity brain directory at ' + brainDir });
        return makeResult('fault', {
            scanned: true, unreadWhy: null, runtime: 'antigravity', mode: 'disk',
            brainDir, brainDirs: 0, brainDirReadable: false,
            serviceAddress: null, serviceReachable: null,
        });
    }

    const convDir = path.join(brainDir, convId);
    let dirStat = null;
    try { dirStat = fs.statSync(convDir); } catch { dirStat = null; }
    if (!dirStat || !dirStat.isDirectory()) {
        fault(
            'unknown-conversation',
            'conversation_id ' + convId + ' has NO directory under ' + brainDir + ' (' + entries.length + ' conversation dir(s) scanned)',
            'conversation_id',
            'no brain directory for that conversation id'
        );
        reach.unusable.push({ field: 'conversation_id', code: 'unknown-conversation', why: 'no brain directory for that conversation id' });
        return makeResult('fault', {
            scanned: true, unreadWhy: null, runtime: 'antigravity', mode: 'disk',
            brainDir, brainDirs: entries.length, brainDirReadable: true,
            serviceAddress: null, serviceReachable: null,
        });
    }

    const tFile = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
    let tStat = null;
    try { tStat = fs.statSync(tFile); } catch { tStat = null; }
    const mtimeIso = (tStat ? tStat.mtime : dirStat.mtime).toISOString();
    lines.push('conversation_id ' + convId + ' -> antigravity brain dir present (mtime ' + mtimeIso + ', transcript: ' + (tStat ? 'present' : 'absent') + ')');
    reach.usable.push({ field: 'conversation_id', value: convId, label: 'antigravity conversation `' + convId + '`' });
    return makeResult('ok', {
        scanned: true, unreadWhy: null, runtime: 'antigravity', mode: 'disk',
        brainDir, brainDirs: entries.length, brainDirReadable: true,
        serviceAddress: null, serviceReachable: null,
    });
}

/* A POPULATION NOBODY READ IS NOT AN EMPTY ONE. `[measured 2026-09-13]` this
   was `emptyPopulation`, with both readable flags `false`, and render() prints
   `false` as "(UNREADABLE)" and "NOT FOUND". So with no role file, and with
   directories that existed and were readable, the census said the scan had
   failed when no scan had been attempted. The readable flags are `null` here,
   the third value, and render() branches on `scanned` before it reaches them. */
function unreadPopulation(sessionsDir, store, why) {
    return { scanned: false, unreadWhy: why, sessionsDir, sessionFiles: 0, livePids: 0, deadPids: 0, sessionsReadable: null, store: store || null, storeReadable: null, storeRecords: 0, storeArchived: 0 };
}

function render(r) {
    const p = r.population;
    const out = [];
    out.push('brain-role: ' + r.state.toUpperCase() + '  (read ' + r.roleFile + ')');
    if (p && p.runtime === 'antigravity') {
        if (!p.scanned) out.push('population: not read (' + p.unreadWhy + '); antigravity runtime check did not open ConversationService or ' + p.brainDir);
        else if (p.mode === 'service') out.push('population: antigravity via ConversationService at ' + p.serviceAddress + (p.serviceReachable ? ' (reachable)' : ' (UNREACHABLE)'));
        else out.push('population: antigravity via disk, ' + p.brainDirs + ' conversation dir(s) under ' + p.brainDir + (p.brainDirReadable ? '' : ' (UNREADABLE)'));
    } else if (!p.scanned) out.push('population: not read (' + p.unreadWhy + '); sessions dir ' + p.sessionsDir + ' and desktop store ' + (p.store || '(none located)') + ' were not opened');
    else out.push('population: ' + p.sessionFiles + ' session file(s) under ' + p.sessionsDir + (p.sessionsReadable ? '' : ' (UNREADABLE)')
        + ', ' + p.livePids + ' with a live pid, ' + p.deadPids + ' dead; desktop store '
        + (p.storeReadable ? p.storeRecords + ' record(s), ' + p.storeArchived + ' archived, at ' + p.store : 'NOT FOUND' + (p.store ? ' at ' + p.store : '')));
    for (const l of r.lines) out.push('  ' + l);
    for (const f of r.faults) out.push('!! FAULT ' + f.code + ': ' + f.detail);
    /* THE ADVICE FOLLOWS THE SURVIVING ADDRESSES, NOT THE FAULT COUNT.

       `[measured 2026-09-06]` This block used to fire on any fault at all and
       say "Nobody can be reached at this record". A coordinator's `peer_name`
       had gone stale on a RENAME while its session_id and desktop id both still
       resolved, and a peer's Stop hook was told to stop reporting and escalate
       to a sleeping operator. Messaging by desktop id had worked all evening and
       kept working. That session ignored the advice on the evidence, which is
       the only reason nothing broke.

       A red gets acted on where a green gets challenged, so a red that
       OVERSTATES what it found costs a working channel. The faults were exact;
       only the conclusion was one size too large.

       `[measured 2026-09-08]` And this block was RIGHT while the returned
       `state` was not, for two days, so the hook reading the state contradicted
       the text on the same call. The split is computed once now, in
       checkBrainRole, and read here. `desktop-mismatch` is still not a
       collision when the two addresses agree with each other -- that is a
       partly updated record whose stale field is `session_id` -- and still is
       one when they disagree; `reach.collision` encodes which. */
    const reach = r.reach;
    if ((r.state === 'fault' || r.state === 'degraded') && reach) {
        const usable = reach.usable.map((u) => u.label);
        const stale = reach.unusable.map((u) => '`' + u.field + '` (' + u.why + ')');
        const unchecked = reach.unchecked.map((u) => '`' + u.field + '` (' + u.why + ')');

        out.push('');
        if (reach.collision) {
            /* A COLLISION IS NOT A STALE FIELD, and the operator action differs:
               a stale field wants rewriting, a collision wants nobody messaged
               until a human looks. Folding it into "some addresses survive"
               would route a report to whoever now holds a reused name. */
            out.push('   AN ADDRESS HERE RESOLVES TO SOMEBODY ELSE. Message nobody at this record');
            out.push('   until a person has looked: a name freed by an archived session can be');
            out.push('   taken by another, so a resolving address is not an address that reaches');
            out.push('   who you mean. Rewrite the record before using any of it.');
        } else if (usable.length) {
            out.push('   THIS RECORD IS PARTLY STALE AND STILL REACHABLE. Use ' + usable.join(' or ') + '.');
            if (stale.length) out.push('   Stale, so a field to re-stamp and not an address: ' + stale.join(', ') + '.');
            out.push('   Rewrite the stale field rather than abandoning the channel: read `peer_name`');
            out.push('   from ListAgents, which is the authority for a session\'s own name, and');
            out.push('   `session_id` from ~/.claude/sessions/<pid>.json. Read the value from the');
            out.push('   authority rather than copying it out of a message, including this one.');
        } else if (unchecked.length) {
            /* NOTHING VERIFIED IS NOT THE SAME AS NOTHING ALIVE, and the branch
               below would say the second. A machine where the desktop store
               cannot be found reaches this with the live desktop id in hand and
               no way to confirm it, which is the 2026-09-08 defect one step
               further out: an unproven "nobody can be reached" costs the same
               working channel as a wrong one. */
            out.push('   NO ADDRESS HERE WAS VERIFIED REACHABLE, AND ' + unchecked.join(', ') + ' could');
            out.push('   not be checked at all, so this is absent coverage rather than a dead address.');
            out.push('   Try the unchecked address before concluding there is no coordinator, and');
            out.push('   rewrite the fields named above either way.');
        } else if (r.role && r.role.runtime === 'antigravity') {
            out.push('   Nobody can be reached at this antigravity record, and nothing here resolves a');
            out.push('   coordinator by cwd. Re-claim with `node plugins/autodev-core/scripts/agy-fleet.js claim-brain`,');
            out.push('   or delete the role file so the hooks fall silent.');
        } else {
            out.push('   Nobody can be reached at this record, and nothing here resolves a coordinator');
            out.push('   by cwd: a worktree outlives the session in it. Rewrite the record from');
            out.push('   ~/.claude/sessions/<pid>.json (`sessionId`, `name`) and the desktop store,');
            out.push('   or delete it so the hooks fall silent rather than routing to a dead session.');
        }
    }
    return out.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// selftest: a fixture where this process is the live session and 999999 is dead
// ---------------------------------------------------------------------------

function selftest() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-brain-role-'));
    const sessionsDir = path.join(root, 'sessions');
    const store = path.join(root, 'store');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(path.join(store, 'account-fixture', 'bucket-fixture'), { recursive: true });
    const w = (p, o) => fs.writeFileSync(p, JSON.stringify(o));
    w(path.join(sessionsDir, process.pid + '.json'), { pid: process.pid, sessionId: 'selftest-live-cli', name: 'selftest-live-peer' });
    w(path.join(sessionsDir, '999999.json'), { pid: 999999, sessionId: 'selftest-dead-cli', name: 'selftest-dead-peer' });
    w(path.join(store, 'account-fixture', 'bucket-fixture', 'local_selftest-live-desktop.json'), { sessionId: 'local_selftest-live-desktop', cliSessionId: 'selftest-live-cli', isArchived: false });
    w(path.join(store, 'account-fixture', 'bucket-fixture', 'local_selftest-archived-desktop.json'), { sessionId: 'local_selftest-archived-desktop', cliSessionId: 'selftest-dead-cli', isArchived: true });
    const roleAt = (name, obj) => { const p = path.join(root, name + '.json'); if (obj !== null) w(p, obj); return p; };

    const cases = [];
    const expect = (label, r, state, codes) => {
        const got = r.faults.map((f) => f.code).sort().join(',');
        const ok = r.state === state && got === codes.slice().sort().join(',');
        cases.push({ label, ok, detail: 'state=' + r.state + ' faults=[' + got + ']' });
    };
    const run = (name, obj) => checkBrainRole({ roleFile: roleAt(name, obj), sessionsDir, store });

    // The probe must distinguish before any verdict below is worth anything.
    cases.push({ label: 'pid probe: own pid is alive', ok: isPidAlive(process.pid), detail: String(process.pid) });
    cases.push({ label: 'pid probe: 999999 is dead (negative control)', ok: !isPidAlive(999999), detail: '999999' });

    expect('known-positive: a live, complete record passes',
        run('ok', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer', desktop_session_id: 'local_selftest-live-desktop' }), 'ok', []);
    expect('dead session, dead peer, archived desktop: all three named, and NOTHING reaches -> fault',
        run('dead', { session_id: 'selftest-dead-cli', peer_name: 'selftest-dead-peer', desktop_session_id: 'local_selftest-archived-desktop' }), 'fault', ['dead-session', 'dead-peer', 'archived-desktop']);
    /* THESE THREE ARE `degraded` AND WERE `fault`, WHICH IS THE FIX. In each,
       render() has said "PARTLY STALE AND STILL REACHABLE" since 2026-09-06
       while the state said `fault`, and `stop-brain-report.js` reads the state.
       The faults are unchanged and exact; only the verdict built from them
       moves, and the exit status does not move at all. */
    expect('desktop uuid written into session_id (the 2026-09-04 conflation): both ADDRESSES still reach',
        run('conflated', { session_id: 'selftest-live-desktop', peer_name: 'selftest-live-peer', desktop_session_id: 'local_selftest-live-desktop' }), 'degraded', ['dead-session', 'desktop-mismatch']);
    expect('one address only is incomplete, and the one it has still reaches',
        run('half', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer' }), 'degraded', ['missing-field']);
    expect('a desktop id nothing in the store knows, while the peer name reaches',
        run('unknown', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer', desktop_session_id: 'local_no-such-record' }), 'degraded', ['unknown-desktop']);
    expect('THE 2026-09-08 CASE: a stale peer suffix beside a live desktop id',
        run('stale-suffix', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer-a7', desktop_session_id: 'local_selftest-live-desktop' }), 'degraded', ['dead-peer']);
    expect('no role file is absent, not a fault', run('absent', null), 'absent', []);
    {
        const p = roleAt('garbage', null); fs.writeFileSync(p, '{ not json');
        expect('an unparseable role file is a fault, not silence', checkBrainRole({ roleFile: p, sessionsDir, store }), 'fault', ['unreadable']);
    }

    /* A REGISTRY THIS CALL NEVER OPENED IS NOT AN UNREADABLE ONE. Both early
       returns -- no role file, and a role file that did not parse -- leave
       before either registry is read, while `sessionsDir` and `store` here
       both exist and are readable. `[measured 2026-09-13]` the census printed
       "(UNREADABLE)" and "NOT FOUND" for exactly this, on a real machine. */
    {
        const garbage = roleAt('garbage-render', null); fs.writeFileSync(garbage, '{ not json');
        for (const [label, r] of [['absent', run('absent-render', null)],
            ['unparseable', checkBrainRole({ roleFile: garbage, sessionsDir, store })]]) {
            const text = render(r);
            cases.push({
                label: 'role file ' + label + ': no registry is read, and it says "not read", never UNREADABLE or NOT FOUND',
                ok: r.population.scanned === false && r.population.sessionsReadable === null
                    && r.population.storeReadable === null
                    && /population: not read \(/.test(text) && !/UNREADABLE|NOT FOUND/.test(text),
                detail: text.split('\n')[1],
            });
        }
        /* The control that stops the case above passing on a renderer that has
           lost the words: a sessions dir that really is missing must still print
           UNREADABLE, and a store that really is missing must still print NOT
           FOUND, from the same render(). */
        const r = checkBrainRole({ roleFile: roleAt('really-missing', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer', desktop_session_id: 'local_selftest-live-desktop' }),
            sessionsDir: path.join(root, 'no-such-sessions'), store: path.join(root, 'no-such-store') });
        const text = render(r);
        cases.push({
            label: '  control: registries that were opened and are missing still print UNREADABLE and NOT FOUND',
            ok: r.population.scanned === true && /\(UNREADABLE\)/.test(text) && /NOT FOUND/.test(text) && !/not read \(/.test(text),
            detail: text.split('\n')[1],
        });
    }
    expect('a store that cannot be found is NOT CHECKED, not a pass and not a fault',
        checkBrainRole({ roleFile: roleAt('nostore', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer', desktop_session_id: 'local_selftest-live-desktop' }), sessionsDir, store: null }), 'ok', []);

    /* `degraded` MUST NOT BE REACHABLE BY "THE CHECK DID NOT RUN". The same
       record as the 2026-09-08 case above -- live session_id, stale peer suffix,
       a desktop id that IS live -- read with no store to check it against. The
       desktop id is the only thing that could carry the verdict and nothing
       read it, so the answer is `fault` with the field listed as unchecked, and
       the text says absent coverage rather than a dead address. A `degraded`
       here would be the gate-integrity failure this state exists inside: a
       green produced by a check that never ran. */
    {
        const r = checkBrainRole({ roleFile: roleAt('nostore-stale', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer-a7', desktop_session_id: 'local_selftest-live-desktop' }), sessionsDir, store: null });
        const text = render(r);
        cases.push({
            label: 'an UNCHECKED address is never a degraded verdict',
            ok: r.state === 'fault' && r.reach.usable.length === 0
                && r.reach.unchecked.length === 1 && r.reach.unchecked[0].field === 'desktop_session_id'
                && /NO ADDRESS HERE WAS VERIFIED REACHABLE/.test(text)
                && !/PARTLY STALE/.test(text) && !/Nobody can be reached/.test(text),
            detail: 'state=' + r.state + ' usable=' + r.reach.usable.length + ' unchecked=' + r.reach.unchecked.map((u) => u.field).join(','),
        });
        /* The control that makes the case above mean something: the SAME record
           against a store that can be read is `degraded` and offers the desktop
           id. Without it, a mutant that never returns `degraded` passes. */
        const seen = run('nostore-stale-control', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer-a7', desktop_session_id: 'local_selftest-live-desktop' });
        cases.push({
            label: '  control: the same record WITH a readable store is degraded and offers that id',
            ok: seen.state === 'degraded' && seen.reach.usable.length === 1
                && seen.reach.usable[0].field === 'desktop_session_id'
                && seen.reach.unchecked.length === 0
                && seen.reach.unusable.some((u) => u.field === 'peer_name'),
            detail: 'state=' + seen.state + ' usable=' + seen.reach.usable.map((u) => u.field).join(','),
        });
    }

    /* THE STABLE ADDRESS IS OFFERED FIRST. A reader takes the first address it
       is given, and `peer_name` is the field that decays. */
    {
        const r = run('order', { session_id: 'selftest-live-desktop', peer_name: 'selftest-live-peer', desktop_session_id: 'local_selftest-live-desktop' });
        cases.push({
            label: 'when both addresses reach, the stable one is offered first',
            ok: r.reach.usable.length === 2 && r.reach.usable[0].field === 'desktop_session_id'
                && r.reach.usable[1].field === 'peer_name',
            detail: r.reach.usable.map((u) => u.field).join(' then '),
        });
        cases.push({
            label: '  and `session_id` is offered as an address by neither state',
            ok: !r.reach.usable.some((u) => u.field === 'session_id')
                && !/Use .*session_id/.test(render(r)),
            detail: r.reach.usable.map((u) => u.field).join(','),
        });
    }

    /* `session_id` IS NOT AN ADDRESS ON THE `unchecked` BRANCH EITHER, and the
       case above did not cover it: it asserts the `Use ...` wording, which is
       the DEGRADED text, while `unchecked` renders as "Try the unchecked
       address". `[measured 2026-09-09]` `session_id` was in that list from the
       day the branch was written, so the machine with no readable sessions dir
       -- a desktop-only install, or one where the CLI has not written it yet --
       was told to try the CLI uuid, which is the 2026-09-04 defect. One
       invariant, two renderings, and the test followed the wording rather than
       the property. */
    {
        const noSessions = path.join(root, 'no-such-sessions-dir');
        const r = checkBrainRole({
            roleFile: roleAt('unreadable-sessions', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer', desktop_session_id: 'local_selftest-live-desktop' }),
            sessionsDir: noSessions, store,
        });
        const text = render(r);
        cases.push({
            label: 'an unreadable sessions dir never offers `session_id` as an address to try',
            ok: !r.reach.unchecked.some((u) => u.field === 'session_id')
                && !r.reach.usable.some((u) => u.field === 'session_id')
                && !/`session_id`/.test(text),
            detail: 'unchecked=' + (r.reach.unchecked.map((u) => u.field).join(',') || '(none)'),
        });
        /* The control that stops the case above passing on emptiness: the same
           read must still REACH the unchecked branch and still name `peer_name`,
           or a mutant that empties `unchecked` altogether passes both. */
        cases.push({
            label: '  control: it still reaches that branch and still names `peer_name`',
            ok: r.state === 'fault'
                && r.reach.unchecked.some((u) => u.field === 'peer_name')
                && /NO ADDRESS HERE WAS VERIFIED REACHABLE/.test(text),
            detail: 'state=' + r.state + ' unchecked=' + (r.reach.unchecked.map((u) => u.field).join(',') || '(none)'),
        });
    }

    /* THE ADVICE, WHICH IS A DIFFERENT ASSERTION FROM THE FAULTS.
       `[measured 2026-09-06]` the faults were exact and the advice said "Nobody
       can be reached" on any of them, so a peer was told to abandon a channel
       that worked. Every case below asserts the rendered TEXT, because that is
       what a reader acts on, and `expect` above cannot see it.

       A BUCKET IS NOT A CASE: "some fields resolve" has two members and only
       the second was ever exercised in the wild, so both are here. */
    const advice = (label, r, must, mustNot) => {
        const text = render(r);
        const ok = must.every((s) => text.includes(s)) && mustNot.every((s) => !text.includes(s));
        cases.push({ label, ok, detail: text.split('\n').filter((l) => /^ {3}\S/.test(l)).join(' | ').slice(0, 120) || '(no advice)' });
    };

    // A second LIVE session, so a "stranger" cannot coincide with the record by
    // construction. The parent process is alive for as long as this test runs;
    // if it is not, say so rather than passing a case that never ran.
    const stranger = process.ppid;
    cases.push({ label: 'fixture: a second live pid exists for the stranger cases', ok: isPidAlive(stranger), detail: 'ppid ' + stranger });
    w(path.join(sessionsDir, stranger + '.json'), { pid: stranger, sessionId: 'selftest-stranger-cli', name: 'selftest-stranger-peer' });
    w(path.join(store, 'account-fixture', 'bucket-fixture', 'local_selftest-stranger-desktop.json'),
        { sessionId: 'local_selftest-stranger-desktop', cliSessionId: 'selftest-stranger-cli', isArchived: false });

    advice('advice: peer live, desktop archived -> offers the peer name',
        run('partial-peer', { session_id: 'selftest-live-cli', peer_name: 'selftest-live-peer', desktop_session_id: 'local_selftest-archived-desktop' }),
        ['PARTLY STALE AND STILL REACHABLE', 'peer name'], ['Nobody can be reached']);

    advice('advice: desktop live, peer dead -> offers the desktop id (the case that bit us)',
        run('partial-desktop', { session_id: 'selftest-live-cli', peer_name: 'selftest-no-such-peer', desktop_session_id: 'local_selftest-live-desktop' }),
        ['PARTLY STALE AND STILL REACHABLE', 'desktop session id'], ['Nobody can be reached']);

    advice('advice: nothing resolves -> the original wording, which is true only here',
        run('all-dead', { session_id: 'selftest-dead-cli', peer_name: 'selftest-dead-peer', desktop_session_id: 'local_selftest-archived-desktop' }),
        ['Nobody can be reached'], ['PARTLY STALE']);

    /* THE `a && b` GAP: session_id dead, peer_name resolving to a LIVE session
       that is somebody else. The mismatch check cannot fire because its first
       lookup is missing, which is exactly the handover case. */
    advice('advice: a stale name resolving to a STRANGER offers no address',
        run('stranger', { session_id: 'selftest-dead-cli', peer_name: 'selftest-stranger-peer', desktop_session_id: 'local_selftest-archived-desktop' }),
        ['RESOLVES TO SOMEBODY ELSE', 'Message nobody'], ['PARTLY STALE AND STILL REACHABLE']);
    expect('  and it is named as a fault rather than reported as a live address',
        run('stranger2', { session_id: 'selftest-dead-cli', peer_name: 'selftest-stranger-peer', desktop_session_id: 'local_selftest-archived-desktop' }),
        'fault', ['dead-session', 'archived-desktop', 'unattributable-peer']);

    /* ANCHOR 2: a partly updated record. `session_id` left behind, while
       `peer_name` and the desktop record independently name the same live
       session. Two witnesses agreeing beats the stale third, so both addresses
       are usable. Without this case the anchor chain is tested only on its
       refusals, and a chain tested only on failure passes if step 2 never runs. */
    advice('advice: two addresses corroborating each other outrank a stale session_id',
        run('partly-updated', { session_id: 'selftest-dead-cli', peer_name: 'selftest-stranger-peer', desktop_session_id: 'local_selftest-stranger-desktop' }),
        ['PARTLY STALE AND STILL REACHABLE', 'peer name', 'desktop session id'], ['Nobody can be reached', 'RESOLVES TO SOMEBODY ELSE']);

    /* Census the fixture BEFORE cleanup removes it. Reading it after the
       rmSync returned a confident 0 of everything, which is worse than the
       stale literal it replaced: a literal is wrong, a zero looks measured. */
    const fx = readLiveSessions(sessionsDir);
    const fxStore = findStoreRecord(store, null);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* temp */ }
    const failed = cases.filter((c) => !c.ok);
    for (const c of cases) console.log((c.ok ? '  ok   ' : '  FAIL ') + c.label + (c.ok ? '' : '  (' + c.detail + ')'));
    /* DERIVED, NOT WRITTEN DOWN. This line read "2 session files ... 2 store
       records" as a literal, and adding a third of each for the stranger cases
       made it false without failing anything — a population line that cannot
       track its own fixture is the defect this whole file exists to catch,
       sitting in the file. Read it off the fixture so it cannot go stale. */
    console.log('selftest: ' + (cases.length - failed.length) + ' of ' + cases.length
        + ' cases, fixture of ' + fx.files + ' session file(s) ('
        + fx.live.length + ' live pid, ' + fx.dead + ' dead) and '
        + fxStore.records + ' store record(s) (' + fxStore.archived + ' archived)');
    return failed.length === 0;
}

module.exports = { checkBrainRole, isPidAlive, readLiveSessions, findStoreRecord, render };

function main() {
    const argv = process.argv.slice(2);
    const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n'use strict';\n/, ''));
        return 0;
    }
    if (argv.includes('--selftest')) return selftest() ? 0 : 1;
    const r = checkBrainRole({ roleFile: val('--role'), sessionsDir: val('--sessions-dir'), geminiHome: val('--gemini-home') });
    if (argv.includes('--json')) { console.log(JSON.stringify(r, null, 2)); }
    else process.stdout.write(render(r));
    /* DEGRADED STILL EXITS 2, and the numbers are unchanged for every input:
       `degraded` is a subdivision of what used to be `fault`, so nothing that
       reads the exit status sees a record change verdict. The Brain skill's
       step 3 leans on that -- a record with a stale field must not be
       broadcast, even though a peer could still reach it -- and the difference
       between the two belongs to the reader of the TEXT, not to `$?`. */
    return r.state === 'fault' || r.state === 'degraded' ? 2 : 0;
}

// process.exit() TRUNCATES output, and only on some platforms.
//
// node's process.stdout is ASYNCHRONOUS when it is a PIPE on POSIX (Linux and
// macOS alike) and synchronous when it is a pipe on win32; it is synchronous
// for a FILE everywhere. process.exit() terminates without draining a
// pending async write, so a run that prints more than the 64KiB OS pipe buffer
// and then exits delivers exactly 65536 bytes — under exit status 0, because
// the write never failed. A silent wrong answer, not a visible failure. The
// three things that hide it: a file redirect is synchronous so the output looks
// whole, the status is 0 so CI stays green (a Linux pipe is asynchronous too,
// so CI is exposed and cannot see it), and nothing compares byte counts.
//
// Setting process.exitCode instead lets the event loop drain the stream and
// exit on its own with the same status. Nothing here holds the loop open.
// See rendered-layout-gate.js for the case that cost this, and CLAUDE.md under
// conventions that have actually cost something.
if (require.main === module) process.exitCode = main();
