// workspace-state.js — read and write the small state files autodev-memory keeps
// under <project>/.claude, without ever following a link out of the project.
//
// The project is a repository the user cloned, so the project decides what
// <project>/.claude is. A repository can ship that directory, or any file or
// directory inside it, as a symlink or a Windows junction. A plain
// fs.appendFileSync follows the link and writes wherever it points, and a plain
// unlink or readdir does the same. Every state path therefore goes through here:
//
//   * each component is checked with lstat and REFUSED when it is a link, or
//     when it is not the kind of entry it should be (a directory along the way,
//     a regular file at the end, never a hard-linked file);
//   * the real path is required to stay inside the real project root, both
//     sides resolved, so a /var vs /private/var alias or a cross-drive path
//     cannot read as inside when it is not;
//   * a refusal returns null or false. The hooks treat that as "no state", stay
//     silent and carry on: a refused write is not something to tell the user.
//
// What is written is the caller's business, but a "line" is forced to be one
// line: CR and LF are replaced, so a value cannot add a record of its own.

const fs = require('fs');
const path = require('path');

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function inside(root, p) {
    const rel = path.relative(root, p);
    if (rel === '') return true;
    if (path.isAbsolute(rel)) return false;
    return rel !== '..' && !rel.startsWith('..' + path.sep);
}

function realRoot(cwd) {
    try { return fs.realpathSync(cwd); } catch { return null; }
}

// BigInt stats: an NTFS file id is a 64-bit number that a double holds exactly
// only up to 2^53, so two ids past that could round to one value and compare
// equal. Every stat whose dev and ino reach sameId is taken this way.
function lstatOrNull(p) {
    try { return fs.lstatSync(p, { bigint: true }); } catch (e) { return e && e.code === 'ENOENT' ? undefined : null; }
}

function validSegment(seg) {
    return typeof seg === 'string' && seg !== '' && seg !== '.' && seg !== '..' && !/[\\/\0]/.test(seg);
}

// Walk `segments` under the real project root. Returns
//   { root, dir, file, exists, size, id, dirId } when every existing component is safe
//                                       (id is the file's { dev, ino } when it exists,
//                                       dirId the parent directory's when it exists)
//   null                                when any component is a link, the wrong
//                                       kind, or resolves outside the root.
// `segments` names a FILE; every earlier segment names a directory. Missing
// components are allowed: `exists` is false and nothing is created.
function resolveFile(cwd, segments) {
    const root = realRoot(cwd);
    if (!root || !Array.isArray(segments) || segments.length === 0 || !segments.every(validSegment)) return null;
    let cur = root;
    const idOf = (st) => (st ? { dev: st.dev, ino: st.ino } : null);
    let parent = idOf(lstatOrNull(root));
    for (let i = 0; i < segments.length; i++) {
        cur = path.join(cur, segments[i]);
        const st = lstatOrNull(cur);
        if (st === null) return null;
        const last = i === segments.length - 1;
        if (st === undefined) {
            return { root, dir: path.dirname(path.join(root, ...segments)), file: path.join(root, ...segments), exists: false, size: 0,
                dirId: last ? parent : null };
        }
        if (st.isSymbolicLink()) return null;
        if (last) {
            if (!st.isFile() || st.nlink > 1) return null;
        } else if (!st.isDirectory()) {
            return null;
        }
        // Belt and braces: the lstat walk already refuses links, and this
        // catches any alias the walk cannot see (a link above the root that
        // realpath resolved differently on the two calls, for one).
        let real;
        try { real = fs.realpathSync(cur); } catch { return null; }
        if (!inside(root, real)) return null;
        if (last) return { root, dir: path.dirname(cur), file: cur, exists: true, size: Number(st.size), id: idOf(st), dirId: parent };
        parent = idOf(st);
    }
    return null;
}

// Create each missing directory in `dirSegments`, one level at a time, and
// re-check every level after creating it. Returns the directory path or null.
function ensureDir(cwd, dirSegments) {
    const root = realRoot(cwd);
    if (!root || !Array.isArray(dirSegments) || !dirSegments.every(validSegment)) return null;
    let cur = root;
    for (const seg of dirSegments) {
        cur = path.join(cur, seg);
        let st = lstatOrNull(cur);
        if (st === null) return null;
        if (st === undefined) {
            try { fs.mkdirSync(cur); } catch (e) { if (!e || e.code !== 'EEXIST') return null; }
            st = lstatOrNull(cur);
            if (!st) return null;
        }
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
        let real;
        try { real = fs.realpathSync(cur); } catch { return null; }
        if (!inside(root, real)) return null;
    }
    return cur;
}

// Open a file resolveFile checked, never truncating at open: a truncating open
// would empty whatever the path names by then, before the handle is checked.
// A file that existed must be the same file (dev and ino) the walk saw. A file
// deleted and recreated in between can get the freed number back (ext4 does),
// which passes, but that file is new, singly linked and in the vetted folder,
// so the write still stays inside the project. A file that did not exist is created exclusively, so one that appeared since fails.
// What was opened must be a regular, singly linked file.
//
// O_NOFOLLOW covers only the last component, so a parent directory swapped
// for a link between the walk and the open still redirects it. After the open,
// the parent must still be the directory the walk saw (dev and ino, not a
// link) and the path must still name the opened file. A file this call created
// through a swapped parent is removed again, so nothing is left outside.
// Returns an fd or null.
const sameId = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
function openChecked(r, flags) {
    const c = fs.constants;
    if (!r.dirId) return null;
    let fd;
    try { fd = fs.openSync(r.file, flags | NOFOLLOW | (r.exists ? 0 : c.O_CREAT | c.O_EXCL), 0o644); } catch { return null; }
    let st = null;
    try {
        st = fs.fstatSync(fd, { bigint: true });
        const same = !r.exists || sameId(st, r.id);
        const dir = lstatOrNull(r.dir);
        const dirSame = !!dir && !dir.isSymbolicLink() && dir.isDirectory() && sameId(dir, r.dirId);
        const named = lstatOrNull(r.file);
        const stillHere = !!named && !named.isSymbolicLink() && sameId(named, st);
        if (same && dirSame && stillHere && st.isFile() && st.nlink <= 1) return fd;
    } catch { /* fall through and close */ }
    try { fs.closeSync(fd); } catch { /* already closed */ }
    if (!r.exists && st) {
        const named = lstatOrNull(r.file);
        if (named && !named.isSymbolicLink() && sameId(named, st)) { try { fs.unlinkSync(r.file); } catch { /* best effort */ } }
    }
    return null;
}

const oneLine = (s) => String(s == null ? '' : s).replace(/[\r\n\u2028\u2029\u0085]+/g, ' ');

function appendLine(cwd, segments, line) {
    if (!ensureDir(cwd, segments.slice(0, -1))) return false;
    const r = resolveFile(cwd, segments);
    if (!r) return false;
    const c = fs.constants;
    const fd = openChecked(r, c.O_WRONLY | c.O_APPEND);
    if (fd === null) return false;
    try { fs.writeSync(fd, oneLine(line) + '\n'); return true; } catch { return false; } finally { try { fs.closeSync(fd); } catch { /* closed */ } }
}

// Replace the file's contents, or with { exclusive: true } create it only when
// it does not exist yet (returns false when it already does).
function writeFile(cwd, segments, content, { exclusive = false } = {}) {
    if (!ensureDir(cwd, segments.slice(0, -1))) return false;
    const r = resolveFile(cwd, segments);
    if (!r || (exclusive && r.exists)) return false;
    const fd = openChecked(r, fs.constants.O_WRONLY);
    if (fd === null) return false;
    try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, String(content)); return true; } catch { return false; } finally { try { fs.closeSync(fd); } catch { /* closed */ } }
}

function readFile(cwd, segments) {
    const r = resolveFile(cwd, segments);
    if (!r || !r.exists) return null;
    try { return fs.readFileSync(r.file, 'utf8'); } catch { return null; }
}

function removeFile(cwd, segments) {
    const r = resolveFile(cwd, segments);
    if (!r || !r.exists) return false;
    try { fs.unlinkSync(r.file); return true; } catch { return false; }
}

// A directory's entries, only when the directory itself is safe. Null otherwise.
function listDir(cwd, dirSegments) {
    const root = realRoot(cwd);
    if (!root || !dirSegments.every(validSegment)) return null;
    let cur = root;
    for (const seg of dirSegments) {
        cur = path.join(cur, seg);
        const st = lstatOrNull(cur);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    }
    let real;
    try { real = fs.realpathSync(cur); } catch { return null; }
    if (!inside(root, real)) return null;
    try { return fs.readdirSync(cur); } catch { return null; }
}

function removeEmptyDir(cwd, dirSegments) {
    if (listDir(cwd, dirSegments) === null) return false;
    try { fs.rmdirSync(path.join(realRoot(cwd), ...dirSegments)); return true; } catch { return false; }
}

module.exports = { resolveFile, ensureDir, appendLine, writeFile, readFile, removeFile, listDir, removeEmptyDir, oneLine };
