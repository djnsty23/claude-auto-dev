'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { withLedgerLock, writeAtomic, acquireLock, releaseLock } = require('../plugins/autodev-core/scripts/ledger-lock.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-lock-'));
const file = path.join(root, 'ledger.json');
const originalOpen = fs.openSync;
const originalRename = fs.renameSync;
let passed = 0;
let failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log('PASS ' + name); }
    catch (e) { failed++; console.error('FAIL ' + name + '\n' + e.stack); }
}
try {
    check('control locks before mutation and releases after success', () => {
        assert.equal(withLedgerLock(file, () => {
            assert.ok(fs.existsSync(file + '.write-lock'));
            writeAtomic(file, '{"control":true}');
            return 42;
        }), 42);
        assert.deepEqual(JSON.parse(fs.readFileSync(file)), { control: true });
        assert.ok(!fs.existsSync(file + '.write-lock'));
    });
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
        check('exclusive create retries ' + code, () => {
            let attempts = 0;
            fs.openSync = function (target, flags, ...rest) {
                if (target === file + '.write-lock' && flags === 'wx' && ++attempts <= 2) {
                    throw Object.assign(new Error('create plant'), { code });
                }
                return originalOpen.call(this, target, flags, ...rest);
            };
            try { assert.equal(withLedgerLock(file, () => 'written'), 'written'); }
            finally { fs.openSync = originalOpen; }
            assert.equal(attempts, 3);
        });
        check('atomic replacement retries ' + code, () => {
            let attempts = 0;
            fs.renameSync = function (...args) {
                if (++attempts <= 2) throw Object.assign(new Error('rename plant'), { code });
                return originalRename.apply(this, args);
            };
            try { writeAtomic(file, JSON.stringify({ code })); }
            finally { fs.renameSync = originalRename; }
            assert.equal(attempts, 3);
            assert.equal(JSON.parse(fs.readFileSync(file)).code, code);
        });
    }
    check('held lock never executes mutation and fails within a bounded wait', () => {
        fs.writeFileSync(file + '.write-lock', 'owner');
        const start = performance.now();
        let called = false;
        assert.throws(() => withLedgerLock(file, () => { called = true; }, { waitMs: 30 }), { code: 'LEDGER_LOCKED' });
        assert.equal(called, false);
        assert.ok(performance.now() - start < 1000);
        assert.equal(fs.readFileSync(file + '.write-lock', 'utf8'), 'owner');
        fs.unlinkSync(file + '.write-lock');
    });
    check('callback failure releases the lock without swallowing the cause', () => {
        assert.throws(() => withLedgerLock(file, () => { throw new Error('callback plant'); }), /callback plant/);
        assert.ok(!fs.existsSync(file + '.write-lock'));
    });
    check('a lock recording an exited child pid is reclaimed', () => {
        const child = spawnSync(process.execPath, ['-e', '0']);
        assert.equal(child.status, 0, child.error?.message);
        assert.ok(child.pid > 0);
        assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
        console.log('CONTROL exited child pid=' + child.pid + ' probe=ESRCH');
        fs.writeFileSync(file + '.write-lock', JSON.stringify({ pid: child.pid }));
        try {
            assert.equal(withLedgerLock(file, () => 'reclaimed', { waitMs: 30 }), 'reclaimed');
            assert.ok(!fs.existsSync(file + '.write-lock'));
        } finally { fs.rmSync(file + '.write-lock', { force: true }); }
    });
    check('a live pid lock is preserved even when one hour old', () => {
        const content = JSON.stringify({ pid: process.pid, token: 'live-owner' });
        const old = new Date(Date.now() - 60 * 60 * 1000);
        assert.doesNotThrow(() => process.kill(process.pid, 0));
        fs.writeFileSync(file + '.write-lock', content);
        fs.utimesSync(file + '.write-lock', old, old);
        try {
            assert.throws(() => withLedgerLock(file, () => assert.fail('must not mutate'), { waitMs: 30 }), { code: 'LEDGER_LOCKED' });
            assert.equal(fs.readFileSync(file + '.write-lock', 'utf8'), content);
        } finally { fs.rmSync(file + '.write-lock', { force: true }); }
    });
    for (const content of ['', 'unparseable']) {
        check('an ownerless lock older than 11 minutes is reclaimed: ' + JSON.stringify(content), () => {
            const old = new Date(Date.now() - 11 * 60 * 1000);
            fs.writeFileSync(file + '.write-lock', content);
            fs.utimesSync(file + '.write-lock', old, old);
            try {
                assert.equal(withLedgerLock(file, () => 'reclaimed', { waitMs: 30 }), 'reclaimed');
                assert.ok(!fs.existsSync(file + '.write-lock'));
            } finally { fs.rmSync(file + '.write-lock', { force: true }); }
        });
    }
    check('a denied pid probe never authorizes reclaiming an old lock', () => {
        const originalKill = process.kill;
        const content = JSON.stringify({ pid: process.pid });
        const old = new Date(Date.now() - 60 * 60 * 1000);
        fs.writeFileSync(file + '.write-lock', content);
        fs.utimesSync(file + '.write-lock', old, old);
        let probes = 0;
        process.kill = () => { probes++; throw Object.assign(new Error('probe denied plant'), { code: 'EPERM' }); };
        try {
            assert.throws(() => withLedgerLock(file, () => assert.fail('must not mutate'), { waitMs: 30 }), { code: 'LEDGER_LOCKED' });
            assert.ok(probes > 0);
            assert.equal(fs.readFileSync(file + '.write-lock', 'utf8'), content);
        } finally { process.kill = originalKill; fs.rmSync(file + '.write-lock', { force: true }); }
    });
    check('reclamation preserves a replacement file and retries exclusive create', () => {
        const originalStat = fs.statSync;
        const lock = file + '.write-lock';
        const retired = lock + '.retired';
        const content = JSON.stringify({ pid: process.pid });
        const old = new Date(Date.now() - 11 * 60 * 1000);
        fs.writeFileSync(lock, '');
        fs.utimesSync(lock, old, old);
        let stats = 0;
        let creates = 0;
        fs.openSync = function (target, flags, ...rest) {
            if (target === lock && flags === 'wx') creates++;
            return originalOpen.call(this, target, flags, ...rest);
        };
        fs.statSync = function (target, ...rest) {
            if (target === lock && ++stats === 2) {
                fs.renameSync(lock, retired);
                fs.writeFileSync(lock, content);
                assert.notEqual(originalStat(lock).ino, originalStat(retired).ino);
            }
            return originalStat.call(this, target, ...rest);
        };
        try {
            assert.throws(() => withLedgerLock(file, () => assert.fail('must not mutate'), { waitMs: 30 }), { code: 'LEDGER_LOCKED' });
            assert.ok(stats >= 2);
            assert.ok(creates >= 2);
            assert.equal(fs.readFileSync(lock, 'utf8'), content);
        } finally {
            fs.statSync = originalStat;
            fs.openSync = originalOpen;
            fs.rmSync(lock, { force: true });
            fs.rmSync(retired, { force: true });
        }
    });
    check('B cannot unlink a live lock acquired by A after B judged the dead lock', () => {
        const lock = file + '.write-lock';
        const originalUnlink = fs.unlinkSync;
        const old = new Date(Date.now() - 11 * 60 * 1000);
        fs.writeFileSync(lock, '');
        fs.utimesSync(lock, old, old);
        let pausedB = false;
        let aEntered = false;
        let overlappingOwner = false;
        let deletedLiveLock = false;
        let aError;
        fs.unlinkSync = function (target, ...rest) {
            if (target !== lock || pausedB) return originalUnlink.call(this, target, ...rest);
            pausedB = true; // B has judged and re-statted L, but has not unlinked it.
            try {
                withLedgerLock(file, () => {
                    aEntered = true; // A reclaimed L and now owns L2.
                    const live = fs.statSync(lock);
                    originalUnlink(lock); // Resume B's already-authorized unlink.
                    deletedLiveLock = !fs.existsSync(lock);
                    withLedgerLock(file, () => { overlappingOwner = true; }, { waitMs: 0 });
                    console.log('CONTROL unsafe B deleted A live inode=' + live.ino);
                }, { waitMs: 20 });
            } catch (e) { aError = e; }
            if (!aEntered) return originalUnlink.call(this, target, ...rest);
        };
        try {
            assert.equal(withLedgerLock(file, () => 'B completed', { waitMs: 1000 }), 'B completed');
            assert.equal(pausedB, true, 'the stat/unlink gap must be exercised');
            assert.equal(deletedLiveLock, false, 'B must never delete A live replacement');
            assert.equal(overlappingOwner, false, 'a third writer must not enter while A owns L2');
            assert.equal(aEntered, false, 'A must be excluded by B reclaim mutex');
            assert.equal(aError?.code, 'LEDGER_LOCKED');
        } finally {
            fs.unlinkSync = originalUnlink;
            fs.rmSync(lock, { force: true });
            fs.rmSync(lock + '.reclaim', { force: true });
        }
    });
    const deadPid = () => {
        const child = spawnSync(process.execPath, ['-e', '0']);
        assert.equal(child.status, 0, child.error?.message);
        assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
        return child.pid;
    };
    const ticketOf = (lock, n) => {
        const st = fs.statSync(lock, { bigint: true });
        return `${lock}.reclaim-${st.ino}-${(st.mtimeNs + 500000n) / 1000000n}.${n}`;
    };
    const reclaimFiles = () => fs.readdirSync(root).filter((n) => n.includes('.reclaim'));
    check('a live reclaimer ticket, even one hour old, keeps every other reclaimer off the main lock', () => {
        const lock = file + '.write-lock';
        const lockPid = deadPid();
        const content = JSON.stringify({ pid: lockPid });
        fs.writeFileSync(lock, content);
        const ticket = ticketOf(lock, 0);
        const ticketBody = JSON.stringify({ pid: process.pid, token: 'other reclaimer' });
        fs.writeFileSync(ticket, ticketBody);
        const old = new Date(Date.now() - 60 * 60 * 1000);
        fs.utimesSync(ticket, old, old);
        const originalKill = process.kill;
        const probed = [];
        process.kill = function (pid, ...rest) { probed.push(pid); return originalKill.call(this, pid, ...rest); };
        try {
            assert.throws(() => withLedgerLock(file, () => assert.fail('must not mutate'), { waitMs: 30 }), { code: 'LEDGER_LOCKED' });
            assert.ok(probed.includes(process.pid), 'the ticket owner was judged');
            assert.ok(!probed.includes(lockPid), 'the main lock must not be judged without the ticket');
            assert.equal(fs.readFileSync(lock, 'utf8'), content);
            assert.equal(fs.readFileSync(ticket, 'utf8'), ticketBody);
            assert.equal(fs.existsSync(ticket + '.done'), false);
        } finally {
            process.kill = originalKill;
            fs.rmSync(lock, { force: true });
            for (const n of reclaimFiles()) fs.rmSync(path.join(root, n), { force: true });
        }
    });
    check('an abandoned reclaimer ticket is recovered by identity, not age, and leaves no tickets', () => {
        const lock = file + '.write-lock';
        fs.writeFileSync(lock, JSON.stringify({ pid: deadPid() }));
        const ticket = ticketOf(lock, 0);
        fs.writeFileSync(ticket, JSON.stringify({ pid: deadPid(), token: 'abandoned reclaimer' }));
        try {
            assert.equal(withLedgerLock(file, () => 'recovered', { waitMs: 100 }), 'recovered');
            assert.equal(fs.existsSync(lock), false);
            assert.deepEqual(reclaimFiles(), []);
        } finally {
            fs.rmSync(lock, { force: true });
            for (const n of reclaimFiles()) fs.rmSync(path.join(root, n), { force: true });
        }
    });
    check('a foreign or superseded release is a no-op that says why', () => {
        const lock = file + '.write-lock';
        const a = acquireLock(lock, { waitMs: 100 });
        assert.equal(a.acquired, true);
        const foreign = releaseLock(lock, { token: 'not-the-holder' });
        assert.equal(foreign.released, false);
        assert.match(foreign.why, /not to this token/);
        assert.ok(fs.existsSync(lock));
        fs.unlinkSync(lock); // A's file is gone, as if reclaimed.
        const b = acquireLock(lock, { waitMs: 100 });
        assert.equal(b.acquired, true);
        const stale = a.release();
        assert.equal(stale.released, false);
        assert.match(stale.why, /replaced/);
        assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, b.token);
        assert.deepEqual(b.release(), { released: true, why: null });
        assert.equal(b.release().why, 'the lock is already gone');
    });
    check('a replacement that reuses the freed inode is still named replaced, and survives', () => {
        // ext4 hands the unlinked inode to the next create, so A's identity matches B's file.
        const lock = file + '.write-lock';
        const a = acquireLock(lock, { waitMs: 100 });
        fs.unlinkSync(lock);
        const b = acquireLock(lock, { waitMs: 100 });
        try {
            const stale = releaseLock(lock, { token: a.token, identity: b.identity });
            assert.equal(stale.released, false);
            assert.match(stale.why, /replaced/);
            assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, b.token);
        } finally { b.release(); }
    });
    check('an acquisition whose file now carries another token is not acquired', () => {
        // The file keeps A's dev and ino but B's body, which is what a reused inode produces.
        const lock = file + '.write-lock';
        const other = JSON.stringify({ pid: process.pid, start: new Date().toISOString(), token: 'successor-token' });
        const originalWrite = fs.writeFileSync;
        let planted = false;
        fs.writeFileSync = function (target, ...args) {
            const out = originalWrite.call(this, target, ...args);
            if (typeof target === 'number' && !planted) { planted = true; originalWrite.call(this, lock, other); }
            return out;
        };
        let a;
        try { a = acquireLock(lock, { waitMs: 50 }); }
        finally { fs.writeFileSync = originalWrite; }
        try {
            assert.ok(planted);
            assert.equal(a.acquired, false);
            assert.equal(a.holder.token, 'successor-token');
            assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'successor-token');
        } finally {
            if (a.acquired) a.release();
            fs.rmSync(lock, { force: true });
        }
    });
    check('lock metadata write failure releases the exclusively created file', () => {
        const originalWrite = fs.writeFileSync;
        fs.writeFileSync = function (target, ...args) {
            if (typeof target === 'number') throw Object.assign(new Error('metadata plant'), { code: 'ENOSPC' });
            return originalWrite.call(this, target, ...args);
        };
        try { assert.throws(() => withLedgerLock(file, () => assert.fail('must not mutate')), /metadata plant/); }
        finally { fs.writeFileSync = originalWrite; }
        assert.ok(!fs.existsSync(file + '.write-lock'));
    });
    // A failed body write may find another acquisition's body at the lock path. Two ways:
    // a Number file id that rounds two files to one (Windows ids pass 2^53), and the same
    // file carrying a successor's token (a reused inode). Cleanup must leave both alone.
    const successor = () => JSON.stringify({ pid: process.pid, start: new Date().toISOString(), token: 'successor-token' });
    check('a failed body write never removes a successor whose file id rounds to its own', () => {
        const lock = file + '.write-lock';
        const originalWrite = fs.writeFileSync;
        const originalStat = fs.statSync;
        const originalFstat = fs.fstatSync;
        const mineIno = 2n ** 60n;
        const theirsIno = mineIno + 1n;
        assert.equal(Number(mineIno), Number(theirsIno), 'the plant needs two ids a Number cannot tell apart');
        let swapped = false;
        const fake = (st, ino, opts) => { st.ino = opts && opts.bigint ? ino : Number(ino); st.dev = opts && opts.bigint ? 7n : 7; return st; };
        fs.fstatSync = function (fd, opts) { return fake(originalFstat.call(this, fd, opts), mineIno, opts); };
        fs.statSync = function (target, opts) {
            const st = originalStat.call(this, target, opts);
            if (target !== lock) return st;
            return fake(st, swapped ? theirsIno : mineIno, opts);
        };
        fs.writeFileSync = function (target, ...args) {
            if (typeof target !== 'number') return originalWrite.call(this, target, ...args);
            // Our file is gone and a successor created its own in its place, body not
            // written yet: only the exact file id tells it from ours.
            fs.unlinkSync(lock);
            originalWrite.call(this, lock, '');
            swapped = true;
            throw Object.assign(new Error('metadata plant'), { code: 'ENOSPC' });
        };
        try { assert.throws(() => acquireLock(lock, { waitMs: 50 }), /metadata plant/); }
        finally { fs.writeFileSync = originalWrite; fs.statSync = originalStat; fs.fstatSync = originalFstat; }
        try {
            assert.ok(swapped);
            assert.ok(fs.existsSync(lock), 'the successor lock was removed');
            assert.equal(fs.readFileSync(lock, 'utf8'), '');
        } finally { fs.rmSync(lock, { force: true }); }
    });
    check('a failed body write never removes its own file once it names another acquisition', () => {
        const lock = file + '.write-lock';
        const originalWrite = fs.writeFileSync;
        let planted = false;
        fs.writeFileSync = function (target, ...args) {
            if (typeof target !== 'number') return originalWrite.call(this, target, ...args);
            originalWrite.call(this, lock, successor());
            planted = true;
            throw Object.assign(new Error('metadata plant'), { code: 'ENOSPC' });
        };
        try { assert.throws(() => acquireLock(lock, { waitMs: 50 }), /metadata plant/); }
        finally { fs.writeFileSync = originalWrite; }
        try {
            assert.ok(planted);
            assert.ok(fs.existsSync(lock), 'the lock naming the successor was removed');
            assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).token, 'successor-token');
        } finally { fs.rmSync(lock, { force: true }); }
    });
    check('release refuses a file whose id differs from its own past 2^53', () => {
        const lock = file + '.write-lock';
        const originalStat = fs.statSync;
        const originalFstat = fs.fstatSync;
        const mineIno = 2n ** 60n;
        const theirsIno = mineIno + 1n;
        assert.equal(Number(mineIno), Number(theirsIno), 'the plant needs two ids a Number cannot tell apart');
        let replaced = false;
        const fake = (st, ino, opts) => { st.ino = opts && opts.bigint ? ino : Number(ino); st.dev = opts && opts.bigint ? 7n : 7; return st; };
        fs.fstatSync = function (fd, opts) { return fake(originalFstat.call(this, fd, opts), mineIno, opts); };
        fs.statSync = function (target, opts) {
            const st = originalStat.call(this, target, opts);
            return target === lock ? fake(st, replaced ? theirsIno : mineIno, opts) : st;
        };
        let a;
        try {
            a = acquireLock(lock, { waitMs: 100 });
            assert.ok(a.acquired);
            replaced = true;
            const r = a.release();
            assert.equal(r.released, false, 'a file with another id past 2^53 was released as ours');
            assert.match(r.why, /replaced/);
            assert.ok(fs.existsSync(lock));
            replaced = false;
            assert.deepEqual(a.release(), { released: true, why: null });
        } finally { fs.statSync = originalStat; fs.fstatSync = originalFstat; fs.rmSync(lock, { force: true }); }
    });
    check('permanent rename denial preserves old bytes and cleans its temp', () => {
        const before = fs.readFileSync(file, 'utf8');
        let attempts = 0;
        fs.renameSync = () => { attempts++; throw Object.assign(new Error('permanent plant'), { code: 'EPERM' }); };
        try { assert.throws(() => writeAtomic(file, 'replacement'), /permanent plant/); }
        finally { fs.renameSync = originalRename; }
        assert.equal(attempts, 6);
        assert.equal(fs.readFileSync(file, 'utf8'), before);
        assert.deepEqual(fs.readdirSync(root), ['ledger.json']);
    });
    console.log(`${failed ? 'FAIL' : 'PASS'} ${passed}/${passed + failed} ledger lock controls, ${failed} failed`);
    if (failed) process.exitCode = 1;
} finally {
    fs.openSync = originalOpen;
    fs.renameSync = originalRename;
    fs.rmSync(root, { recursive: true, force: true });
}
