'use strict';
// bar-pixels.js: the last look at a page bar before CUT-BAR reports it.
//
// The probe works out what is painted beside a bar from the page's styles. A
// picture, a layer that takes no pointer or a border image can carry the bar on
// without showing there. So each bar about to be reported is looked at on the
// screen: does the picture really change across both of its ends?
const zlib = require('zlib');

const MAX_BARS = 12;
const SIDE = 6;

/** Decode an 8-bit RGB or RGBA PNG, not interlaced, which is what a browser writes. */
function decodePng(buf) {
    if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const channels = { 2: 3, 6: 4 }[buf[25]];
    if (buf[24] !== 8 || !channels || buf[28] !== 0) throw new Error('a PNG of another kind');
    const parts = [];
    for (let p = 8; p + 12 <= buf.length;) {
        const n = buf.readUInt32BE(p);
        if (buf.toString('latin1', p + 4, p + 8) === 'IDAT') parts.push(buf.subarray(p + 8, p + 8 + n));
        p += 12 + n;
    }
    const raw = zlib.inflateSync(Buffer.concat(parts));
    const line = width * channels;
    const out = Buffer.alloc(line * height);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (line + 1)];
        for (let x = 0; x < line; x++) {
            const a = x >= channels ? out[y * line + x - channels] : 0;
            const b = y ? out[(y - 1) * line + x] : 0;
            const c = y && x >= channels ? out[(y - 1) * line + x - channels] : 0;
            let guess = 0;
            if (filter === 1) guess = a;
            else if (filter === 2) guess = b;
            else if (filter === 3) guess = (a + b) >> 1;
            else if (filter === 4) {
                const pa = Math.abs(b - c);
                const pb = Math.abs(a - c);
                const pc = Math.abs(a + b - 2 * c);
                guess = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            }
            out[y * line + x] = (raw[y * (line + 1) + 1 + x] + guess) & 255;
        }
    }
    return { width, height, at: (x, y) => [0, 1, 2].map((k) => out[y * line + x * channels + k]) };
}

/** In the page: the element the probe measured, by its box. Its label is for people: neither unique nor a selector. */
function findBar({ tag, box }) {
    const same = (r) => Math.abs(r.left - box.l) <= 1 && Math.abs(r.top - box.t) <= 1 && Math.abs(r.right - box.r) <= 1 && Math.abs(r.bottom - box.b) <= 1;
    return [...document.querySelectorAll(tag)].find((e) => same(e.getBoundingClientRect())) || null;
}

/** In the page: bring the bar on the screen and say where it is. */
function showBar(el) {
    if (!el) return null;
    let b = el.getBoundingClientRect();
    if (b.top < 0 || b.bottom > window.innerHeight) {
        window.scrollTo({ top: window.scrollY + b.top - (window.innerHeight - b.height) / 2, behavior: 'instant' });
        b = el.getBoundingClientRect();
    }
    return { l: b.left, r: b.right, t: b.top, b: b.bottom, h: window.innerHeight };
}

/** In the page: where the bar is now. */
function whereIsBar(el) {
    const b = el.getBoundingClientRect();
    return { l: b.left, r: b.right, t: b.top, b: b.bottom };
}

/** How much the picture changes across each end of the bar at `at`. */
async function lookAtEnds(page, at) {
    const top = Math.max(0, Math.floor(at.t) - SIDE);
    const height = Math.min(at.h, Math.ceil(at.b) + SIDE) - top;
    const px = { box: [], near: [] };
    for (const [edge, out] of [[Math.round(at.l), -1], [Math.round(at.r), 1]]) {
        const png = decodePng(await page.screenshot({ clip: { x: edge - SIDE, y: top, width: 2 * SIDE, height }, animations: 'disabled' }));
        const scale = png.width / (2 * SIDE);
        const col = (dx) => Math.floor((SIDE + dx) * scale);
        let box = 0;
        let near = 0;
        for (let y = 0; y < png.height; y++) {
            const p = png.at(col(out < 0 ? -4 : 3), y);
            const q = png.at(col(out < 0 ? 3 : -4), y);
            const gap = Math.max(...p.map((v, k) => Math.abs(v - q[k])));
            const row = top + y / scale;
            if (row >= Math.floor(at.t) && row < Math.ceil(at.b)) box = Math.max(box, gap); else near = Math.max(near, gap);
        }
        px.box.push(box);
        px.near.push(near);
    }
    return px;
}

/**
 * Put `vis.px` on every bar that would be reported: how much the picture
 * changes across its left and its right end, 0 to 255, at the row where it
 * changes most. `box` reads the bar's own rows, `near` the rows just outside
 * it, where only a shadow shows. Null where it could not be looked at.
 *
 * `judge` says which bars would be reported now. It is asked again after each
 * round, because a bar that turns out to go on leaves the row inside it to be
 * judged. No bar is ever reported without a look.
 */
async function lookAtBars(page, judge) {
    let looks = 0;
    for (;;) {
        const bars = judge().filter((b) => b.el.vis.px === undefined);
        if (!bars.length) return;
        for (const { el: e } of bars) {
            e.vis.px = null;
            if (looks++ >= MAX_BARS) continue;
            let back = null;
            try {
                back = await page.evaluate(() => [window.scrollX, window.scrollY]);
                const bar = await page.evaluateHandle(findBar, { tag: e.tag, box: e.box });
                // A page may answer to being scrolled, by loading more or by moving the bar. Then the two pictures
                // are not of one thing: try once more, and give up after that.
                for (let go = 0; go < 2 && !e.vis.px; go++) {
                    const at = await bar.evaluate(showBar);
                    if (!at || Math.abs(at.r - at.l - e.box.w) > 1) break;
                    const px = await lookAtEnds(page, at);
                    const now = await bar.evaluate(whereIsBar);
                    if (['l', 'r', 't', 'b'].every((k) => Math.abs(now[k] - at[k]) <= 1)) e.vis.px = px;
                }
            } catch { /* it stays null: the bar counts as unseen */ }
            finally {
                if (back) await page.evaluate(([left, top]) => { if (window.scrollX !== left || window.scrollY !== top) window.scrollTo({ left, top, behavior: 'instant' }); }, back).catch(() => {});
            }
        }
    }
}

module.exports = { lookAtBars, decodePng, MAX_BARS };

if (require.main === module) {
    console.log('bar-pixels.js - a library. unslop-sweep.js sweep runs it on every page bar that CUT-BAR would report.');
}
