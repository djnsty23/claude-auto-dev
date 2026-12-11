#!/usr/bin/env node
'use strict';
/**
 * panel-slop.js - is a floating panel squeezing or wasting its own content?
 *
 * A chat panel, a dialog or a menu can pass every page-level rule and still
 * look broken: the message column fills half the panel and leaves the rest
 * empty, the reply box is squeezed between two icon buttons until its
 * placeholder wraps a few letters per line, and a thick scrollbar eats the
 * edge. Those defects live inside one layer, so this check looks inside each
 * layer.
 *
 * Three parts, split the way the rendered-layout gate splits:
 *
 *   panelHarvest(o)  runs INSIDE the page after toString(). It finds every
 *                    open panel and returns, per panel, its wrapped texts,
 *                    text inputs, content containers and scrollers, with
 *                    the boxes the judge needs. It reads; it changes nothing
 *                    it does not put back.
 *   panelSource()    the harvester as a page.evaluate() string.
 *   judgePanels()    pure: the record to findings, in the finding shape
 *                    layout-checks.js analyse() emits.
 *
 * The rules:
 *
 *   CRUSHED-TEXT      a text or a placeholder that wraps to 3 or more lines
 *                     averaging under crushedCharsPerLine characters, or a text
 *                     input whose content box is narrower than inputMinPx.
 *   UNDERFILLED       a content container (a scroller, a form, a list, or a
 *                     box holding a text input) using under underfillRatio of
 *                     its parent's content width while the band beside it
 *                     paints nothing. A centred container is counted, not
 *                     flagged. Bubbles and chips are never containers.
 *   NATIVE-SCROLLBAR  a scrollbar inside a panel thicker than scrollbarMaxPx.
 *                     Measured from the gutter where the browser draws one.
 *                     Where it draws none (an overlay scrollbar, as in
 *                     headless Chromium), predicted from computed style:
 *                     scrollbar-width auto with no ::-webkit-scrollbar width,
 *                     or with scrollbar-color set (Chrome 121+ then ignores
 *                     the ::-webkit-scrollbar rules), is a classic 15px bar.
 *
 * A page with no panel reports panels 0, never silence. Mark a legitimate
 * case at its source: data-unslop-ok="CRUSHED-TEXT" on it or an ancestor.
 *
 * A library, not a command. unslop-sweep.js capture() runs it after the
 * probe, and a product's own e2e spec can evaluate panelSource() with the
 * panels open, then call judgePanels().
 */
const crypto = require('crypto');

const CODES = { CRUSHED_TEXT: 'CRUSHED-TEXT', UNDERFILLED: 'UNDERFILLED', NATIVE_SCROLLBAR: 'NATIVE-SCROLLBAR' };

// The thresholds, also merged into layout-checks.js DEFAULTS so one T object
// carries every rule's numbers.
const THRESHOLDS = {
    crushedCharsPerLine: 6,
    crushedMinLines: 3,
    inputMinPx: 160,
    underfillRatio: 0.7,
    underfillMinHeightPx: 40,
    underfillCentredTolPx: 8,
    scrollbarMaxPx: 8,
    // What a classic scrollbar measures when computed style says it is unstyled.
    classicScrollbarPx: 15,
};

/* eslint-disable no-var */
/**
 * Runs in the page. Never called in Node: it is serialised by panelSource().
 * @param {{extra?: string[], maxItems?: number}} o
 */
function panelHarvest(o) {
    var opt = o || {};
    var MAX = opt.maxItems || 400;
    var SEMANTIC = '[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"],[role="menu"],[role="listbox"],[popover]';
    var LAYER_MIN_W = 200;
    var LAYER_MIN_H = 120;
    var NOT_LAYER_ROLES = { banner: 1, navigation: 1, contentinfo: 1, tooltip: 1, status: 1 };
    var NOT_LAYER_TAGS = { HEADER: 1, NAV: 1, FOOTER: 1 };
    var TEXT_TYPES = { '': 1, text: 1, search: 1, email: 1, url: 1, tel: 1, password: 1 };
    var REPLACED = { IMG: 1, SVG: 1, VIDEO: 1, CANVAS: 1, PICTURE: 1, IFRAME: 1, INPUT: 1, TEXTAREA: 1, SELECT: 1, BUTTON: 1 };
    var SCROLLS = { auto: 1, scroll: 1, overlay: 1 };

    function cls(el) { return typeof el.className === 'string' ? el.className : (el.getAttribute('class') || ''); }
    function selOf(el) {
        var parts = [];
        for (var e = el, i = 0; e && e.nodeType === 1 && i < 4; e = e.parentElement, i++) {
            var s = e.tagName.toLowerCase();
            if (e.id) { parts.unshift(s + '#' + e.id); break; }
            var role = e.getAttribute('role');
            var label = e.getAttribute('aria-label');
            if (label && label.length <= 40) { parts.unshift(s + '[aria-label="' + label + '"]'); break; }
            var c = cls(e).trim().split(/\s+/).filter(Boolean).slice(0, 2);
            if (c.length) s += '.' + c.join('.');
            else if (role) s += '[role="' + role + '"]';
            parts.unshift(s);
        }
        return parts.join(' > ');
    }
    function okOf(el) {
        var holder = el.closest ? el.closest('[data-unslop-ok]') : null;
        return holder ? holder.getAttribute('data-unslop-ok').split(/[\s,]+/).filter(Boolean) : [];
    }
    function box(el) {
        var r = el.getBoundingClientRect();
        return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    }
    function px(v) { var n = parseFloat(v); return isFinite(n) ? n : 0; }
    function shown(el) {
        var cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
        if (parseFloat(cs.opacity) === 0) return false;
        var r = el.getBoundingClientRect();
        return r.width >= 1 && r.height >= 1;
    }
    function popoverOpen(el) {
        if (!el.hasAttribute('popover')) return true;
        try { return el.matches(':popover-open'); } catch (e) { return false; }
    }

    // ---- which layers are panels
    var semantic = Array.prototype.slice.call(document.querySelectorAll(SEMANTIC)).filter(function (el) { return popoverOpen(el) && shown(el); });
    (opt.extra || []).forEach(function (s) {
        try { Array.prototype.slice.call(document.querySelectorAll(s)).forEach(function (el) { if (shown(el) && semantic.indexOf(el) < 0) semantic.push(el); }); } catch (e) { /* a bad selector adds nothing */ }
    });
    var layers = [];
    var all = document.body ? document.body.getElementsByTagName('*') : [];
    for (var i = 0; i < all.length; i++) {
        var el = all[i];
        if (NOT_LAYER_TAGS[el.tagName]) continue;
        if (NOT_LAYER_ROLES[el.getAttribute('role') || '']) continue;
        var cs = getComputedStyle(el);
        if (cs.position !== 'fixed') continue;
        if (!shown(el)) continue;
        var b = el.getBoundingClientRect();
        if (b.width < LAYER_MIN_W || b.height < LAYER_MIN_H) continue;
        layers.push(el);
    }
    // A semantic panel wins over the fixed layer around it (a backdrop holding
    // a dialog measures the dialog, not the viewport), and the outermost
    // semantic panel wins over one nested in it (a menu inside a dialog is
    // read as part of the dialog).
    var picked = semantic.filter(function (el) { return !semantic.some(function (o2) { return o2 !== el && o2.contains(el); }); });
    layers.forEach(function (el) {
        if (semantic.some(function (s) { return el.contains(s) || s.contains(el); })) return;
        if (layers.some(function (o2) { return o2 !== el && o2.contains(el); })) return;
        picked.push(el);
    });

    // ---- ::-webkit-scrollbar rules, read once
    var webkit = [];
    var unreadSheets = 0;
    function walkRules(list) {
        for (var k = 0; k < list.length; k++) {
            var r = list[k];
            if (r.cssRules && !r.selectorText) { try { walkRules(r.cssRules); } catch (e) { unreadSheets++; } continue; }
            if (!r.selectorText || r.selectorText.indexOf('::-webkit-scrollbar') < 0) continue;
            r.selectorText.split(',').forEach(function (part) {
                var p = part.trim();
                var m = /^(.*?)::-webkit-scrollbar$/.exec(p);
                if (!m) return;
                webkit.push({ base: m[1].trim(), width: r.style.width || null, height: r.style.height || null, display: r.style.display || null });
            });
        }
    }
    for (var si = 0; si < document.styleSheets.length; si++) {
        try { walkRules(document.styleSheets[si].cssRules); } catch (e) { unreadSheets++; }
    }
    function webkitFor(el) {
        var hit = null;
        webkit.forEach(function (w) {
            var ok = false;
            if (w.base === '' || w.base === '*') ok = true;
            else { try { ok = el.matches(w.base); } catch (e) { ok = false; } }
            if (ok) hit = { width: w.width || (hit && hit.width) || null, height: w.height || (hit && hit.height) || null, display: w.display || (hit && hit.display) || null };
        });
        return hit;
    }

    // A control scroller tells whether this browser draws gutters at all.
    var control = null;
    if (document.body) {
        var d = document.createElement('div');
        d.setAttribute('aria-hidden', 'true');
        d.style.cssText = 'position:absolute;left:-9999px;top:0;width:100px;height:100px;overflow:scroll;visibility:hidden';
        document.body.appendChild(d);
        control = d.offsetWidth - d.clientWidth;
        d.remove();
    }

    var measure = null;
    function textWidth(text, cs) {
        if (!measure) measure = document.createElement('canvas').getContext('2d');
        measure.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
        return measure.measureText(text).width;
    }
    function lineCount(textNodes) {
        var tops = [];
        textNodes.forEach(function (n) {
            var rg = document.createRange();
            rg.selectNodeContents(n);
            var rs = rg.getClientRects();
            for (var q = 0; q < rs.length; q++) {
                if (rs[q].width < 1) continue;
                var t = Math.round(rs[q].top);
                if (!tops.some(function (x) { return Math.abs(x - t) <= 2; })) tops.push(t);
            }
        });
        return tops.length;
    }
    function contentBox(el) {
        var cs = getComputedStyle(el);
        var r = el.getBoundingClientRect();
        var left = r.left + px(cs.borderLeftWidth) + px(cs.paddingLeft);
        var w = el.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight);
        return { x: Math.round(left), w: Math.round(Math.max(0, w)) };
    }
    function paints(el) {
        if (REPLACED[el.tagName.toUpperCase()]) return true;
        for (var c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && /\S/.test(c.nodeValue)) return true;
        var cs = getComputedStyle(el);
        if (cs.backgroundImage !== 'none') return true;
        var bg = cs.backgroundColor;
        if (bg && bg !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(bg)) return true;
        return px(cs.borderTopWidth) + px(cs.borderLeftWidth) > 0 && cs.borderTopStyle !== 'none';
    }

    var out = [];
    picked.forEach(function (panel) {
        var p = { sel: selOf(panel), box: box(panel), role: panel.getAttribute('role') || (panel.tagName === 'DIALOG' ? 'dialog' : 'layer'), texts: [], inputs: [], containers: [], scrollers: [], measured: { texts: 0, inputs: 0, containers: 0, scrollers: 0 } };
        var els = [panel].concat(Array.prototype.slice.call(panel.getElementsByTagName('*'))).filter(shown);

        // texts: every element with its own text, by its rendered lines
        els.forEach(function (el) {
            if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return;
            var nodes = [];
            var text = '';
            for (var c = el.firstChild; c; c = c.nextSibling) {
                if (c.nodeType === 3 && /\S/.test(c.nodeValue)) { nodes.push(c); text += c.nodeValue; }
            }
            if (!nodes.length) return;
            var cs = getComputedStyle(el);
            if (/vertical/.test(cs.writingMode)) return;
            if (el.querySelector('br')) return;
            text = text.replace(/\s+/g, ' ').trim();
            p.measured.texts++;
            var lines = lineCount(nodes);
            if (lines < 2 || p.texts.length >= MAX) return;
            p.texts.push({ kind: 'text', sel: selOf(el), chars: text.length, lines: lines, w: box(el).w, sample: text.slice(0, 40), ok: okOf(el) });
        });

        // text inputs: the content box, and the placeholder as it wraps
        els.forEach(function (el) {
            var tag = el.tagName;
            if (tag !== 'INPUT' && tag !== 'TEXTAREA') return;
            if (tag === 'INPUT' && !TEXT_TYPES[(el.getAttribute('type') || '').toLowerCase()]) return;
            var cs = getComputedStyle(el);
            var cw = Math.round(el.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight));
            var maxlength = el.maxLength > 0 ? el.maxLength : null;
            var size = tag === 'INPUT' && el.hasAttribute('size') ? Number(el.getAttribute('size')) : null;
            var mode = (el.getAttribute('inputmode') || '').toLowerCase();
            p.measured.inputs++;
            var rec = { kind: tag.toLowerCase(), sel: selOf(el), contentW: cw, w: box(el).w, maxlength: maxlength, size: size, inputmode: mode || null, ok: okOf(el) };
            var ph = el.getAttribute('placeholder');
            if (ph && !el.value && cw > 0) {
                var tw = textWidth(ph, cs);
                var phLines = tag === 'TEXTAREA' ? Math.max(1, Math.ceil(tw / cw)) : 1;
                rec.placeholder = { chars: ph.length, lines: phLines, textW: Math.round(tw), sample: ph.slice(0, 40) };
            }
            if (p.inputs.length < MAX) p.inputs.push(rec);
        });

        // containers: a scroller, a form, a list, or a box holding a text input
        var painted = els.filter(paints);
        els.forEach(function (el) {
            if (el === panel) return;
            var cs = getComputedStyle(el);
            if (cs.position === 'absolute' || cs.position === 'fixed') return;
            if (cs.display.indexOf('inline') === 0 || cs.display === 'contents') return;
            var role = el.getAttribute('role') || '';
            var isScroller = !!(SCROLLS[cs.overflowY] || SCROLLS[cs.overflowX]) && el.tagName !== 'TEXTAREA';
            var holdsInput = !!el.querySelector('textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"]');
            var isContainer = isScroller || el.tagName === 'FORM' || role === 'log' || role === 'list' || role === 'listbox' || (holdsInput && el.tagName !== 'LABEL');
            if (!isContainer) return;
            var parent = el.parentElement;
            if (!parent || !panel.contains(parent)) return;
            var eb = el.getBoundingClientRect();
            if (eb.height < 1) return;
            p.measured.containers++;
            var pc = contentBox(parent);
            if (pc.w < 1) return;
            var ratio = eb.width / pc.w;
            if (ratio >= 0.999) return;
            var leftGap = Math.round(eb.left - pc.x);
            var rightGap = Math.round(pc.x + pc.w - eb.right);
            // What paints in the band beside the container, over its height.
            var bandHits = 0;
            painted.forEach(function (q) {
                if (q === el || el.contains(q) || q.contains(el)) return;
                var qb = q.getBoundingClientRect();
                var top = Math.max(qb.top, eb.top);
                var bottom = Math.min(qb.bottom, eb.bottom);
                if (bottom - top < 4) return;
                var inLeft = Math.min(qb.right, eb.left) - Math.max(qb.left, pc.x);
                var inRight = Math.min(qb.right, pc.x + pc.w) - Math.max(qb.left, eb.right);
                if (inLeft >= 4 || inRight >= 4) bandHits++;
            });
            if (p.containers.length < MAX) p.containers.push({ sel: selOf(el), w: Math.round(eb.width), h: Math.round(eb.height), parentContentW: pc.w, ratio: Math.round(ratio * 1000) / 1000, leftGap: leftGap, rightGap: rightGap, bandHits: bandHits, ok: okOf(el) });
        });

        // scrollers: the gutter where one is drawn, computed style where not
        els.forEach(function (el) {
            var cs = getComputedStyle(el);
            var y = SCROLLS[cs.overflowY] && (cs.overflowY === 'scroll' || el.scrollHeight > el.clientHeight + 1);
            var x = SCROLLS[cs.overflowX] && (cs.overflowX === 'scroll' || el.scrollWidth > el.clientWidth + 1);
            if (!y && !x) return;
            p.measured.scrollers++;
            var gutterY = y ? Math.round(el.offsetWidth - el.clientWidth - px(cs.borderLeftWidth) - px(cs.borderRightWidth)) : null;
            var gutterX = x ? Math.round(el.offsetHeight - el.clientHeight - px(cs.borderTopWidth) - px(cs.borderBottomWidth)) : null;
            var wk = webkitFor(el);
            if (p.scrollers.length < MAX) p.scrollers.push({ sel: selOf(el), axis: (y ? 'y' : '') + (x ? 'x' : ''), gutterY: gutterY, gutterX: gutterX, scrollbarWidth: cs.scrollbarWidth || 'auto', scrollbarColor: cs.scrollbarColor || 'auto', webkit: wk, ok: okOf(el) });
        });
        out.push(p);
    });

    return { status: 'MEASURED', reason: null, found: out.length, controlGutter: control, webkitRules: webkit.length, unreadSheets: unreadSheets, panels: out };
}
/* eslint-enable no-var */

/** The in-page source, ready for page.evaluate(). */
function panelSource(options) {
    return '(' + panelHarvest.toString() + ')(' + JSON.stringify(options || {}) + ')';
}

/** Which harvester a record came from; a committed fixture pins it. */
function panelSha() {
    return crypto.createHash('sha256').update(panelHarvest.toString()).digest('hex').slice(0, 12);
}

/** Run the harvester on an open Playwright page and stamp its sha. */
async function measurePanels(page, options) {
    const rec = await page.evaluate(panelSource(options));
    // Anything but the harvester's own shape is UNMEASURED, never a clean zero.
    if (!rec || typeof rec !== 'object' || rec.status !== 'MEASURED' || !Array.isArray(rec.panels)) {
        return { status: 'UNMEASURED', reason: 'the panel harvest returned no record', sha: panelSha(), found: null, panels: [] };
    }
    rec.sha = panelSha();
    return rec;
}

const num = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? n : null;
};

/**
 * How thick a scroller's bar is, and how that was known. A drawn gutter is
 * the measurement. With no gutter (an overlay scrollbar) the thickness is
 * what a classic-scrollbar browser would draw for this computed style.
 */
function thicknessOf(s, T) {
    const drawn = Math.max(s.gutterY || 0, s.gutterX || 0);
    if (drawn > 0) return { px: drawn, how: 'gutter' };
    if (s.scrollbarWidth === 'none' || s.scrollbarWidth === 'thin') return { px: 0, how: `scrollbar-width ${s.scrollbarWidth}` };
    const wk = s.webkit;
    if (wk && wk.display === 'none') return { px: 0, how: '::-webkit-scrollbar display none' };
    // Chrome 121+: a scrollbar-color or scrollbar-width other than auto turns
    // the ::-webkit-scrollbar rules off, so the bar is the classic one.
    const standardSet = s.scrollbarColor && s.scrollbarColor !== 'auto';
    if (wk && !standardSet) {
        const w = num(s.axis.includes('y') ? wk.width : wk.height) ?? num(wk.width) ?? num(wk.height);
        if (w != null) return { px: w, how: '::-webkit-scrollbar width' };
    }
    return { px: T.classicScrollbarPx, how: standardSet ? 'scrollbar-color set, classic bar' : 'unstyled, classic bar' };
}

/**
 * The panel record to findings.
 * @returns {{findings: object[], counts: object}}
 */
function judgePanels(rec, T, width) {
    const findings = [];
    if (!rec || rec.status !== 'MEASURED') {
        return { findings, counts: { status: 'UNMEASURED', reason: rec ? rec.reason : 'no panel record', found: null } };
    }
    const counts = {
        status: 'MEASURED', reason: null, found: rec.found, controlGutter: rec.controlGutter,
        texts: 0, inputs: 0, containers: 0, scrollers: 0,
        crushed: 0, underfilled: 0, scrollbar: 0, centred: 0, markedOk: 0,
    };
    const push = (code, panel, item, detail, note, threshold) => {
        if ((item.ok || []).includes(code)) { counts.markedOk++; return; }
        findings.push({ check: 'panel', code, width, sel: item.sel, panel: panel.sel, detail, note, threshold });
    };
    for (const p of rec.panels) {
        counts.texts += p.measured.texts;
        counts.inputs += p.measured.inputs;
        counts.containers += p.measured.containers;
        counts.scrollers += p.measured.scrollers;

        for (const t of p.texts) {
            const per = t.chars / t.lines;
            if (t.lines >= T.crushedMinLines && per < T.crushedCharsPerLine) {
                counts.crushed++;
                push(CODES.CRUSHED_TEXT, p, t, { chars: t.chars, lines: t.lines, perLine: Math.round(per * 10) / 10, w: t.w },
                    `"${t.sample}" wraps to ${t.lines} lines of ${Math.round(per * 10) / 10} characters in a ${t.w}px box`,
                    `${T.crushedMinLines}+ lines under ${T.crushedCharsPerLine} characters a line`);
            }
        }
        for (const i of p.inputs) {
            const bounded = (i.maxlength != null && i.maxlength <= 12) || (i.size != null && i.size <= 12) || i.inputmode === 'numeric' || i.inputmode === 'decimal';
            if (i.contentW < T.inputMinPx && !bounded) {
                counts.crushed++;
                const ph = i.placeholder ? `, its placeholder "${i.placeholder.sample}" on ${i.placeholder.lines} line(s)` : '';
                push(CODES.CRUSHED_TEXT, p, i, { contentW: i.contentW, w: i.w, placeholder: i.placeholder || null },
                    `${i.kind} leaves ${i.contentW}px for text${ph}`,
                    `a text input's content box under ${T.inputMinPx}px, unless maxlength, size or inputmode bound it`);
                continue;
            }
            const ph = i.placeholder;
            if (ph && ph.lines >= T.crushedMinLines && ph.chars / ph.lines < T.crushedCharsPerLine) {
                counts.crushed++;
                push(CODES.CRUSHED_TEXT, p, i, { contentW: i.contentW, placeholder: ph },
                    `placeholder "${ph.sample}" wraps to about ${ph.lines} lines in ${i.contentW}px`,
                    `${T.crushedMinLines}+ lines under ${T.crushedCharsPerLine} characters a line`);
            }
        }
        for (const c of p.containers) {
            if (c.ratio >= T.underfillRatio || c.h < T.underfillMinHeightPx) continue;
            if (c.bandHits > 0) continue;
            if (Math.abs(c.leftGap - c.rightGap) <= T.underfillCentredTolPx) { counts.centred++; continue; }
            counts.underfilled++;
            push(CODES.UNDERFILLED, p, c, { w: c.w, parentContentW: c.parentContentW, ratio: c.ratio, leftGap: c.leftGap, rightGap: c.rightGap, bandHits: c.bandHits },
                `fills ${Math.round(c.ratio * 100)}% of its ${c.parentContentW}px parent and nothing paints in the other ${c.parentContentW - c.w}px`,
                `under ${T.underfillRatio * 100}% of the parent's content width, the band beside it empty, not centred`);
        }
        for (const s of p.scrollers) {
            const t = thicknessOf(s, T);
            if (t.px <= T.scrollbarMaxPx) continue;
            counts.scrollbar++;
            push(CODES.NATIVE_SCROLLBAR, p, s, { px: t.px, how: t.how, scrollbarWidth: s.scrollbarWidth, scrollbarColor: s.scrollbarColor, webkit: s.webkit },
                `a ${t.px}px scrollbar (${t.how}) inside the panel`,
                `a scrollbar over ${T.scrollbarMaxPx}px inside a panel; use scrollbar-width: thin or none`);
        }
    }
    return { findings, counts };
}

module.exports = { CODES, THRESHOLDS, panelSource, panelSha, measurePanels, thicknessOf, judgePanels };

if (require.main === module) {
    console.log('panel-slop.js - a library. unslop-sweep.js runs it at every width.');
    console.log('It flags CRUSHED-TEXT, UNDERFILLED and NATIVE-SCROLLBAR inside open dialogs, menus and fixed layers.');
    console.log(`thresholds: ${JSON.stringify(THRESHOLDS)}`);
    console.log(`harvester sha: ${panelSha()}`);
}
