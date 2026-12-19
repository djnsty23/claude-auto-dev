#!/usr/bin/env node
'use strict';
/**
 * overlay-reach.js - can a person reach every item of an opened menu?
 *
 * A menu taller than the screen that neither scrolls nor moves with the page
 * hides its last items for good. A sweep of closed pages never sees it, and a
 * tall test viewport hides it. So this check opens each menu, drawer, sheet
 * and dropdown, and asks whether its first and last items can be brought on
 * screen and hit.
 *
 *   overlayHarvest(o)    runs INSIDE the page after toString(). op 'find' tags
 *                        the triggers, 'base' records what is showing, 'state'
 *                        finds the panel that appeared, 'reach' scrolls one
 *                        item into view the way a finger can, then measures it.
 *   measureOverlays()    the Node driver: press, settle, measure, close.
 *   judgeOverlays()      pure: records to OVERLAY-UNREACHABLE findings.
 *
 * THE PANEL IS WHAT APPEARED, whatever its CSS position. The defect this was
 * written for was an in-flow list inside a sticky bar: not fixed, not absolute,
 * not a dialog, and its scrollHeight equalled its clientHeight.
 *
 * SCROLLING IS SIMULATED, NEVER scrollIntoView(). A script can scroll an
 * overflow:hidden box and a locked page, a finger cannot, so scrollIntoView()
 * would bring the unreachable item on screen and pass the defect. Only
 * auto/scroll boxes and an unlocked page are moved.
 *
 * A PINNED PANEL MUST NOT BE WAITED OUT. A sticky bar lets go where its container
 * ends, so scrolling the whole page past does bring its last item up. Nobody
 * finds it there. The page moves in short steps and stops once it has scrolled
 * pinnedPx with the item standing still. Measured on a real admin menu: its
 * last item first appeared after 2553px of page.
 *
 * NOT COVERED, so a clean result does not speak for it: Safari resolves 100vh
 * to the height WITHOUT its bars, and no headless engine shows those bars, so
 * a panel sized in vh can pass here and still be cut on an iPhone. Also submenus
 * inside an opened panel, shadow roots, iframes, a menu opened by a checkbox and
 * its label, and an item cut off sideways. A page with mandatory scroll snap can
 * undo the short steps and fail wrongly.
 *
 * WRITES ARE HELD, NOT RULED OUT. Every routed request that could write is aborted
 * for the whole browser context, popups included, until the page has been
 * discarded. A context that cannot be guarded is not pressed at all. What gets
 * past: a shared worker, a web socket, a beacon sent on leaving when the page
 * kept its own copy of sendBeacon or the press led to another page, and a GET
 * that changes data. So the sweep runs against a local host only.
 *
 * A trigger that could not be pressed is UNMEASURED with its reason, and one
 * that opened nothing is counted as such. Neither is a pass.
 *
 * A library, not a command. unslop-sweep.js capture() runs it last, because it
 * clicks the page.
 */
const crypto = require('crypto');
const { pageOf } = require('./slider-drift.js');

const LIMITS = {
    // Triggers pressed per page, and per group of identical-looking ones.
    maxTriggers: 12,
    maxPerShape: 3,
    // How long a panel may take to appear, then to hold still.
    appearMs: 1200,
    settleMs: 3000,
    // Gap between the two readings that must agree.
    frameGapMs: 80,
    // After the page scrolls: time for a menu that follows or closes on scroll.
    scrollGapMs: 120,
    clickTimeoutMs: 2500,
    // Page scroll spent while the item stands still before it counts as pinned,
    // and the step it is measured in. [inferred 2026-12-20]: two taps' height.
    pinnedPx: 100,
    stepPx: 40,
};

/* eslint-disable no-var */
/**
 * Runs in the page. Never called in Node: it is serialised by overlaySource().
 * @param {{op: 'mute'|'find'|'base'|'state'|'reach', id?: number, role?: string, page?: boolean, pinnedPx?: number, stepPx?: number}} o
 */
function overlayHarvest(o) {
    var TRIG = 'data-unslop-trigger';
    var PANEL = 'data-unslop-panel';
    var TARGET = 'data-unslop-target';
    // English and Romanian.
    var MENU = /(^|[^a-z])(menu|meniu\S*|navigation|navigare)([^a-z]|$)/i;
    var OPEN = /(^|[^a-z])(open|deschide)([^a-z]|$)/i;
    // Never pressed, whatever else they carry: a consent choice, a removal, a
    // payment, or anything else a person would not want done for them.
    var NEVER = /(^|[^a-z])(accept\S*|agree|allow|reject|decline|delete|remove|erase|discard|archive|cancel|publish|send|submit|approve|confirm|pay|buy|purchase|checkout|subscribe|unsubscribe|refund|revoke|disable|deactivate|disconnect|reset|clear|stop|generate|deny|block|ban|suspend|unpublish|transfer|upgrade|deploy|save|apply|sign\W*out|log\W*out|[sș]terge|deconect\S*|refuz\S*|anuleaz\S*|trimite|public[aă]|arhiv\S*|aprob\S*|confirm\S*|pl[aă]te\S*|cump[aă]r\S*|reseteaz\S*|dezactiv\S*|genereaz\S*)([^a-z]|$)/i;
    var CONTROL = 'a[href], button, input, select, textarea, summary, [role="button"], [role="link"], [role="menuitem"]';
    var BURGER = /hamburger|burger|navbar-toggle|(menu|nav)-?(btn|button|toggle|toggler|trigger|icon)|lucide-menu/i;
    var FOCUS = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="button"]';
    var doc = document.documentElement;

    function r2(n) { return Math.round(n * 100) / 100; }
    function cls(el) { return typeof el.className === 'string' ? el.className : (el.getAttribute('class') || ''); }
    function arr(x) { return Array.prototype.slice.call(x); }
    function nameOf(el) {
        var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        return (el.getAttribute('aria-label') || t || el.getAttribute('title') || '').slice(0, 60);
    }
    // Every word a control goes by, uncut: "Open" can be the label of a Delete button.
    function wordsOf(el) {
        var by = (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(function (id) { var n = id && document.getElementById(id); return n ? n.textContent : ''; });
        var alts = arr(el.querySelectorAll('img[alt], svg[aria-label]')).map(function (p) { return p.getAttribute('alt') || p.getAttribute('aria-label'); });
        return [el.getAttribute('aria-label'), el.textContent, el.getAttribute('title')].concat(by, alts).filter(Boolean).join(' | ');
    }
    function selOf(el) {
        var parts = [];
        for (var e = el, i = 0; e && e.nodeType === 1 && i < 4; e = e.parentElement, i++) {
            var s = e.tagName.toLowerCase();
            // body often gains a class while a menu is open: no part of its name.
            if (s === 'body' || s === 'html') { parts.unshift(s); break; }
            // A generated id changes on every load and would split one defect.
            if (e.id && !/radix|[:«»]|\d{3,}|[0-9a-f]{8}/.test(e.id)) { parts.unshift(s + '#' + e.id); break; }
            var c = cls(e).trim().split(/\s+/).filter(Boolean).slice(0, 2);
            if (c.length) s += '.' + c.join('.');
            parts.unshift(s);
        }
        return parts.join(' > ');
    }
    function cssVisible(el) {
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return false;
        if (el.checkVisibility) return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        var cs = getComputedStyle(el);
        return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
    }
    function holds(cs) {
        return (cs.transform && cs.transform !== 'none') || (cs.filter && cs.filter !== 'none') || (cs.perspective && cs.perspective !== 'none') || /paint|layout|strict|content/.test(cs.contain || '');
    }
    // The boxes that can clip or scroll an element: its containing-block chain,
    // so a fixed panel is not read as clipped by the bar it sits in.
    function chain(el) {
        var out = [];
        var pos = getComputedStyle(el).position;
        for (var a = el.parentElement; a; a = a.parentElement) {
            var cs = getComputedStyle(a);
            if (pos === 'fixed' && !holds(cs)) continue;
            if (pos === 'absolute' && cs.position === 'static' && !holds(cs)) continue;
            if (a === doc) break;
            // body's overflow belongs to the viewport unless html sets its own.
            if (a !== document.body || getComputedStyle(doc).overflowY !== 'visible') out.push({ el: a, cs: cs });
            pos = cs.position;
        }
        return out;
    }
    function pageLocked() {
        var h = getComputedStyle(doc).overflowY;
        var v = h === 'visible' && document.body ? getComputedStyle(document.body).overflowY : h;
        return v === 'hidden' || v === 'clip';
    }
    // On screen sideways, and not shut inside a collapsed or clipping box.
    function showing(el) {
        if (!cssVisible(el)) return false;
        var r = el.getBoundingClientRect();
        if (r.right <= 1 || r.left >= doc.clientWidth - 1) return false;
        var pinned = getComputedStyle(el).position === 'fixed';
        var l = r.left, t = r.top, rt = r.right, b = r.bottom;
        var c = chain(el);
        for (var i = 0; i < c.length; i++) {
            var cs = c[i].cs;
            if (cs.position === 'fixed') pinned = true;
            if (cs.overflowY !== 'hidden' && cs.overflowY !== 'clip' && cs.overflowX !== 'hidden' && cs.overflowX !== 'clip') continue;
            var q = c[i].el.getBoundingClientRect();
            l = Math.max(l, q.left); rt = Math.min(rt, q.right);
            if (cs.overflowY === 'hidden' || cs.overflowY === 'clip') { t = Math.max(t, q.top); b = Math.min(b, q.bottom); }
            if (rt - l <= 1 || b - t <= 1) return false;
        }
        // A sheet parked above or below the screen is not showing.
        return !(pinned && (r.bottom <= 1 || r.top >= doc.clientHeight - 1));
    }

    // ------------------------------------------------------------ find
    // A control the sweep may press: it must not submit a form, leave the page or
    // do lasting harm, nor hold another control that the click would land on.
    function safe(el) {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        if (NEVER.test(wordsOf(el)) || el.querySelector(CONTROL)) return false;
        var tag = el.tagName;
        if (tag === 'A') return /^(#|$)/.test(el.getAttribute('href') || '');
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return false;
        if (tag === 'BUTTON') {
            var t = (el.getAttribute('type') || '').toLowerCase();
            if (t === 'submit' || t === 'reset') return false;
            return t === 'button' || !(el.form || el.closest('form'));
        }
        return true;
    }
    function burgerIcon(el) {
        if (BURGER.test(cls(el)) || BURGER.test(el.id || '')) return true;
        if ((el.textContent || '').trim()) return false;
        var svg = el.querySelector('svg');
        if (svg) {
            if (BURGER.test(cls(svg)) || svg.querySelectorAll('line').length === 3) return true;
            var d = arr(svg.querySelectorAll('path')).map(function (p) { return (p.getAttribute('d') || '').trim(); }).join(' ');
            return (d.match(/M\s*[\d.]+[ ,]+[\d.]+\s*[hH]\s*[\d.]+/g) || []).length === 3;
        }
        var bars = arr(el.querySelectorAll('span, i, div')).filter(function (b) { return !b.children.length; });
        return bars.length >= 2 && bars.length <= 4;
    }
    function controlled(el) {
        var id = (el.getAttribute('aria-controls') || el.getAttribute('popovertarget') || '').split(/\s+/)[0];
        return id ? document.getElementById(id) : null;
    }
    // Why an element is a trigger, and how likely it opens a menu. null is no.
    function kind(el) {
        var role = el.getAttribute('role') || '';
        if (/^(tab|switch|checkbox|radio|slider|option|menuitem.*)$/.test(role)) return null;
        var exp = el.getAttribute('aria-expanded');
        var pop = el.getAttribute('aria-haspopup');
        if (pop && pop !== 'false') return { why: 'aria-haspopup', rank: 3, open: exp === 'true' };
        var chrome = !!el.closest('header, nav, [role="banner"], [role="navigation"]');
        if (exp !== null) return { why: 'aria-expanded', rank: chrome || MENU.test(nameOf(el)) || burgerIcon(el) ? 3 : 1, open: exp === 'true' };
        if (el.hasAttribute('popovertarget')) return { why: 'popovertarget', rank: 3, open: false };
        if (el.tagName === 'SUMMARY') return { why: 'summary', rank: chrome ? 3 : 0, open: !!(el.parentElement && el.parentElement.open) };
        if (el.tagName === 'A' && role !== 'button') return null;
        if (burgerIcon(el)) return { why: 'menu icon', rank: 3, open: false };
        var own = nameOf(el);
        if (own.length <= 40 && MENU.test(own)) return { why: 'named menu', rank: 3, open: false };
        if (own.length <= 40 && OPEN.test(own)) return { why: 'named open', rank: 2, open: false };
        if (el.hasAttribute('aria-controls')) {
            // A slider arrow controls a track that is already on screen.
            var c = controlled(el);
            return c && showing(c) ? null : { why: 'aria-controls', rank: 2, open: false };
        }
        return null;
    }
    function find() {
        arr(document.querySelectorAll('[' + TRIG + ']')).forEach(function (el) { el.removeAttribute(TRIG); });
        var list = [];
        var hidden = 0, unsafe = 0;
        arr(document.querySelectorAll('button, summary, a, [role="button"], [aria-haspopup], [aria-expanded], [aria-controls], [popovertarget]')).forEach(function (el) {
            var k = kind(el);
            if (!k) return;
            if (!showing(el)) { hidden++; return; }
            if (!safe(el)) { unsafe++; return; }
            list.push({ el: el, k: k });
        });
        var out = list.map(function (x, i) {
            x.el.setAttribute(TRIG, String(i));
            var lm = x.el.closest('header, nav, footer, main, aside');
            return {
                id: i, sel: selOf(x.el), label: nameOf(x.el), why: x.k.why, rank: x.k.rank, open: x.k.open,
                lm: lm ? lm.tagName.toLowerCase() : null, shape: x.k.why + ' ' + x.el.tagName + '.' + cls(x.el),
            };
        });
        return { triggers: out, hidden: hidden, unsafe: unsafe };
    }

    // ------------------------------------------------------------ base, state
    function everything() {
        return document.body ? arr(document.body.querySelectorAll('*')).filter(function (e) { return !/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(e.tagName); }) : [];
    }
    function base() {
        var seen = new WeakSet();
        var n = 0;
        everything().forEach(function (el) { if (showing(el)) { seen.add(el); n++; } });
        window.__unslopSeen = seen;
        return { showing: n };
    }
    // A box shut to nothing inside the panel: its items belong to a closed submenu.
    function shut(el, panel) {
        for (var a = el.parentElement; a && a !== panel.parentElement; a = a.parentElement) {
            var cs = getComputedStyle(a);
            if ((cs.overflowY === 'hidden' || cs.overflowY === 'clip') && a.getBoundingClientRect().height <= 2) return true;
            if (a === panel) break;
        }
        return false;
    }
    function inPlay(el, panel) {
        if (!cssVisible(el) || shut(el, panel)) return false;
        var r = el.getBoundingClientRect();
        // 2px and smaller is text for a screen reader.
        return r.width > 2 && r.height > 2 && r.right > 1 && r.left < doc.clientWidth - 1;
    }
    function itemsOf(panel) {
        var all = arr(panel.querySelectorAll(FOCUS));
        if (panel.matches(FOCUS)) all.push(panel);
        return all.filter(function (el) { return inPlay(el, panel) && !el.querySelector(FOCUS); });
    }
    function leavesOf(panel) {
        return [panel].concat(arr(panel.querySelectorAll('*'))).filter(function (el) {
            if (/^(SCRIPT|STYLE|OPTION)$/.test(el.tagName) || el.closest('svg') && el.tagName.toLowerCase() !== 'svg') return false;
            var own = /^(IMG|VIDEO|CANVAS)$/.test(el.tagName) || arr(el.childNodes).some(function (n) { return n.nodeType === 3 && n.nodeValue.trim(); });
            return own && inPlay(el, panel);
        });
    }
    function edge(list, last) {
        return list.reduce(function (best, el) {
            if (!best) return el;
            var a = el.getBoundingClientRect(), b = best.getBoundingClientRect();
            return (last ? a.bottom > b.bottom + 0.5 : a.top < b.top - 0.5) ? el : best;
        }, null);
    }
    function state(id) {
        arr(document.querySelectorAll('[' + PANEL + '],[' + TARGET + ']')).forEach(function (el) { el.removeAttribute(PANEL); el.removeAttribute(TARGET); });
        var seen = window.__unslopSeen;
        if (!seen) return { lost: true };
        var trig = document.querySelector('[' + TRIG + '="' + id + '"]');
        var fresh = new Set(everything().filter(function (el) { return !seen.has(el) && !(trig && trig.contains(el)) && showing(el); }));
        var roots = Array.from(fresh).filter(function (el) { return !fresh.has(el.parentElement); });
        // A trigger that says it is open with no panel in sight is a miss by this
        // check, not a button that does nothing.
        var says = !!trig && (trig.getAttribute('aria-expanded') === 'true' || trig.getAttribute('data-state') === 'open' || (trig.tagName === 'SUMMARY' && !!trig.parentElement && trig.parentElement.open === true));
        if (!roots.length) return { panel: null, fresh: 0, says: says };
        // Siblings that appeared together are one panel: their parent.
        var groups = [];
        roots.forEach(function (el) {
            var g = groups.filter(function (x) { return x.parent === el.parentElement; })[0];
            if (!g) groups.push(g = { parent: el.parentElement, roots: [] });
            g.roots.push(el);
        });
        var ctl = trig && controlled(trig);
        var best = null;
        groups.forEach(function (g) {
            // A panel portalled to the body beside its backdrop is not "the body".
            var withItems = g.roots.filter(function (el) { return itemsOf(el).length; });
            if (!withItems.length) withItems = g.roots.filter(function (el) { return leavesOf(el).length; });
            if (!withItems.length) return;
            var top = g.parent === document.body ? withItems.sort(function (a, b) { return itemsOf(b).length - itemsOf(a).length; })[0] : null;
            var panel = top || (withItems.length === 1 ? withItems[0] : g.parent);
            var score = itemsOf(panel).length;
            var named = !!ctl && (panel === ctl || panel.contains(ctl) || ctl.contains(panel));
            if (named) score += 10000;
            if (panel.matches('dialog, [role="dialog"], [role="menu"], [role="listbox"], [popover]') || panel.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) score += 1000;
            if (trig && trig.parentElement && trig.parentElement.parentElement && trig.parentElement.parentElement.contains(panel)) score += 100;
            if (!best || score > best.score) best = { panel: panel, score: score, named: named };
        });
        if (!best) return { panel: null, fresh: fresh.size, says: says };
        var p = best.panel;
        p.setAttribute(PANEL, String(id));
        var items = itemsOf(p);
        var leaves = leavesOf(p);
        var picks = [['first', edge(items, false)], ['last', edge(items, true)], ['start', edge(leaves, false)], ['end', edge(leaves, true)]];
        var roles = [];
        picks.forEach(function (x) {
            if (!x[1]) return;
            // One element can be both the last item and the end of the content.
            var had = x[1].getAttribute(TARGET);
            if (had) return;
            x[1].setAttribute(TARGET, x[0]);
            roles.push(x[0]);
        });
        var cs = getComputedStyle(p);
        var r = p.getBoundingClientRect();
        var held = [{ el: p, cs: cs }].concat(chain(p)).filter(function (x) { return x.cs.position === 'fixed' || x.cs.position === 'sticky'; })[0];
        var okEl = p.closest('[data-unslop-ok]') || (trig && trig.closest('[data-unslop-ok]'));
        var lm = p.closest('header, nav, footer, main, aside');
        var busy = false;
        try {
            busy = p.getAnimations({ subtree: true }).some(function (a) { return a.playState === 'running' && a.effect && a.effect.getComputedTiming().iterations !== Infinity; });
        } catch (e) { busy = false; }
        return {
            panel: {
                sel: selOf(p), lm: lm ? lm.tagName.toLowerCase() : null, position: cs.position, overflowY: cs.overflowY,
                pinnedBy: held ? held.cs.position : null, scrollHeight: p.scrollHeight, clientHeight: p.clientHeight,
                box: { x: r2(r.left), y: r2(r.top), w: r2(r.width), h: r2(r.height) }, items: items.length,
                // What ties it to the press besides timing: the markup, its place, or nothing.
                tie: says || best.named || best.score >= 1000 ? 'markup' : /^(fixed|absolute)$/.test(cs.position) ? 'place' : null,
                ok: okEl ? (okEl.getAttribute('data-unslop-ok') || '').split(/\s+/).filter(Boolean) : [],
            },
            roles: roles, fresh: fresh.size, animating: busy, locked: pageLocked(),
            viewport: { w: doc.clientWidth, h: doc.clientHeight },
        };
    }

    // ------------------------------------------------------------ reach
    function reach(id, role, movePage) {
        var panel = document.querySelector('[' + PANEL + '="' + id + '"]');
        var t = panel && (panel.getAttribute(TARGET) === role ? panel : panel.querySelector('[' + TARGET + '="' + role + '"]'));
        if (!t || !cssVisible(t)) return { gone: true };
        var vh = doc.clientHeight;
        var late = role === 'last' || role === 'end';
        // How far to scroll so t sits mid-box, or edge to edge when t is tall.
        var want = function (top, height) {
            var r = t.getBoundingClientRect();
            if (r.height > height * 0.6) return late ? r.bottom - (top + height) : r.top - top;
            return r.top + r.height / 2 - (top + height / 2);
        };
        var c = chain(t);
        var scroller = null;
        // An app shell scrolls a box around the panel, not the window. That box is
        // the page here: a pinned panel must not be waited out in it either.
        var outer = [];
        c.forEach(function (x) {
            if (x.cs.overflowY !== 'auto' && x.cs.overflowY !== 'scroll') return;
            if (x.el.scrollHeight - x.el.clientHeight <= 1) return;
            if (!panel.contains(x.el)) { outer.push(x.el); return; }
            scroller = scroller || selOf(x.el);
            x.el.scrollTo({ top: x.el.scrollTop + want(x.el.getBoundingClientRect().top + x.el.clientTop, x.el.clientHeight), behavior: 'instant' });
        });
        var locked = pageLocked();
        var stuck = 0, movedPx = 0;
        var creep = function (pos, go, left) {
            var from = pos();
            while (Math.abs(left) > 1 && stuck <= o.pinnedPx) {
                var step = Math.max(-o.stepPx, Math.min(o.stepPx, left));
                var p1 = pos(), t1 = t.getBoundingClientRect().top;
                go(p1 + step);
                var paged = Math.abs(pos() - p1);
                if (paged < 1) break;
                stuck += Math.max(0, paged - Math.abs(t.getBoundingClientRect().top - t1));
                left -= step;
            }
            movedPx += pos() - from;
        };
        if (movePage) {
            outer.forEach(function (box) {
                creep(function () { return box.scrollTop; }, function (y) { box.scrollTo({ top: y, behavior: 'instant' }); }, want(box.getBoundingClientRect().top + box.clientTop, box.clientHeight));
            });
            if (!locked) creep(function () { return window.scrollY; }, function (y) { window.scrollTo({ top: y, behavior: 'instant' }); }, want(0, vh));
        }
        var r = t.getBoundingClientRect();
        var top = 0, bottom = vh, clippedBy = null;
        c.forEach(function (x) {
            if (x.cs.overflowY === 'visible') return;
            var q = x.el.getBoundingClientRect();
            var qt = q.top + x.el.clientTop, qb = qt + x.el.clientHeight;
            if (qb < bottom && r.bottom > qb + 1 && outer.indexOf(x.el) < 0) clippedBy = selOf(x.el);
            top = Math.max(top, qt); bottom = Math.min(bottom, qb);
        });
        var tall = r.height > bottom - top;
        var cut = Math.max(0, !tall || late ? r.bottom - bottom : 0, !tall || !late ? top - r.top : 0);
        var hit = false, coveredBy = null;
        if (cut < r.height) {
            var y = Math.min(Math.max(r.top + r.height / 2, top + 1), bottom - 1);
            [0.5, 0.2, 0.8].forEach(function (f) {
                if (hit) return;
                var e = document.elementFromPoint(Math.min(Math.max(r.left + r.width * f, 1), doc.clientWidth - 2), y);
                if (e && (t.contains(e) || (panel.contains(e) && e.contains(t)))) { hit = true; return; }
                if (e && !coveredBy) coveredBy = selOf(e);
            });
        }
        return {
            role: role, label: nameOf(t), sel: selOf(t), box: { y: r2(r.top), h: r2(r.height) },
            cutPx: r2(cut), hit: hit, coveredBy: hit ? null : coveredBy, clippedBy: clippedBy, scroller: scroller,
            locked: locked, outer: outer.length, pageMovedPx: r2(movedPx), stuckPx: r2(stuck),
        };
    }

    // What a page sends as it is left escapes request routing, so it is never made.
    function mute() {
        try { navigator.sendBeacon = function () { return true; }; } catch (e) { return { muted: false }; }
        var send = window.fetch;
        if (send) window.fetch = function (a, b) {
            if (a instanceof Request && a.keepalive) a = new Request(a, { keepalive: false });
            return send.call(window, a, b && b.keepalive ? Object.assign({}, b, { keepalive: false }) : b);
        };
        return { muted: true };
    }

    if (o.op === 'mute') return mute();
    if (o.op === 'find') return find();
    if (o.op === 'base') return base();
    if (o.op === 'state') return state(o.id);
    return reach(o.id, o.role, o.page);
}
/* eslint-enable no-var */

/** The in-page source for one operation, ready for page.evaluate(). */
function overlaySource(options) {
    return '(' + overlayHarvest.toString() + ')(' + JSON.stringify(options || {}) + ')';
}

/** Which harvester a record came from; a committed fixture pins it. */
function overlaySha() {
    return crypto.createHash('sha256').update(overlayHarvest.toString()).digest('hex').slice(0, 12);
}

const firstLine = (e) => String((e && e.message) || e).split('\n')[0];
const run = (page, options) => page.evaluate(overlaySource(options));
const sameState = (a, b) => JSON.stringify([a.panel, a.roles]) === JSON.stringify([b.panel, b.roles]);

/** Wait for a panel to appear, then to hold still. {state} or {why}. */
async function openedState(page, id, o) {
    let until = Date.now() + o.appearMs;
    let prev = null;
    let appeared = false;
    for (;;) {
        const cur = await run(page, { op: 'state', id });
        if (!cur || cur.lost) return { why: 'the page reloaded under the check' };
        if (cur.panel) {
            if (!appeared) { appeared = true; until = Date.now() + o.settleMs; }
            if (prev && prev.panel && !cur.animating && sameState(prev, cur)) return { state: cur };
        }
        prev = cur;
        if (Date.now() >= until) return appeared ? { why: `the panel did not hold still within ${o.settleMs}ms` } : { none: true, says: !!cur.says };
        await page.waitForTimeout(o.frameGapMs);
    }
}

/** An item is reached when it is whole on screen and a tap there lands on it. */
const reached = (m, tol) => !!m && !m.gone && m.cutPx <= tol && m.hit;

/** Bring one item into view: inside the panel first, then by moving the page. */
async function reachItem(page, id, role, o) {
    let m = await run(page, { op: 'reach', id, role, page: false });
    if (!m || m.gone || reached(m, o.tolPx) || (m.locked && !m.outer)) return m;
    // A sticky panel moves until it sticks. Keep scrolling while the item moves,
    // and stop when the page has gone by without it.
    for (let i = 0; i < 4; i++) {
        const before = m.box.y;
        const moved = await run(page, { op: 'reach', id, role, page: true, pinnedPx: o.pinnedPx, stepPx: o.stepPx });
        if (!moved || moved.gone) return Object.assign({}, m, { closedOnScroll: true });
        await page.waitForTimeout(o.scrollGapMs);
        const next = await run(page, { op: 'reach', id, role, page: false });
        if (!next || next.gone) return Object.assign({}, m, { closedOnScroll: true });
        // The second half catches a panel that a script puts back after each scroll.
        const stuckPx = (m.stuckPx || 0) + Math.max(moved.stuckPx || 0, Math.abs(moved.pageMovedPx) - Math.abs(next.box.y - before));
        m = Object.assign(next, { pageMovedPx: (m.pageMovedPx || 0) + moved.pageMovedPx, stuckPx });
        if (reached(m, o.tolPx) || stuckPx > o.pinnedPx || Math.abs(m.box.y - before) < 1) break;
    }
    return m;
}

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Abort every request of the page's whole context that could write, so a popup
 * the press opened is held too. It throws when it cannot: the caller then
 * presses nothing. stop() discards the page before it lets go, or a retry timer
 * would write a moment later.
 */
async function blockWrites(page) {
    const ctx = typeof page.context === 'function' ? page.context() : null;
    if (!ctx || typeof ctx.route !== 'function') throw new Error('this browser context has no request routing');
    let blocked = 0;
    const handler = (route) => {
        if (READS.has(route.request().method())) return route.fallback();
        blocked++;
        return route.abort('blockedbyclient');
    };
    await ctx.route('**/*', handler);
    const before = new Set(ctx.pages());
    const closePopups = async () => {
        for (const p of ctx.pages()) if (p !== page && !before.has(p)) { try { await p.close(); } catch { /* it closed itself */ } }
    };
    return {
        closePopups,
        stop: async () => {
            await closePopups();
            // A page that cannot be discarded keeps its guard.
            try { await page.goto('about:blank'); await ctx.unroute('**/*', handler); } catch { /* guarded until the context closes */ }
            return blocked;
        },
    };
}

/** Put the page back as it was. False when only a reload will do. */
async function closePanel(page, id, o) {
    const shutNow = async () => { const s = await run(page, { op: 'state', id }); return !!s && !s.lost && !s.panel; };
    for (const act of [
        () => page.keyboard.press('Escape'),
        () => page.locator(`[data-unslop-trigger="${id}"]`).first().click({ timeout: o.clickTimeoutMs }),
    ]) {
        try { await act(); } catch { continue; }
        for (let i = 0; i < 5; i++) {
            await page.waitForTimeout(o.frameGapMs);
            if (await shutNow()) return true;
        }
    }
    return false;
}

/**
 * Open every overlay trigger on a loaded page and measure the panel each one
 * shows. Options: LIMITS, plus tolPx, hover (press only if hovering opened
 * nothing: a desktop menu) and reload() to restore a page that will not close
 * its panel. The page is left on about:blank.
 * @returns {{status, reason, sha, found, overlays: object[]}}
 */
async function measureOverlays(page, options) {
    const o = Object.assign({ tolPx: 2, hover: false, reload: null }, LIMITS, options || {});
    const none = (reason) => ({ status: 'UNMEASURED', reason, sha: overlaySha(), found: null, overlays: [] });
    let found;
    try { found = await run(page, { op: 'find' }); } catch (e) { return none('overlay harvest failed: ' + firstLine(e)); }
    if (!found || !Array.isArray(found.triggers)) return none('the overlay harvest returned nothing');
    let guard;
    try { guard = await blockWrites(page); } catch (e) { return none('writes could not be blocked, so nothing was pressed: ' + firstLine(e)); }
    const out = { status: 'MEASURED', reason: null, sha: overlaySha(), found: found.triggers.length, hidden: found.hidden, unsafe: found.unsafe, overlays: [] };
    const home = pageOf(page.url());
    const shapes = {};
    let pressed = 0;
    let dead = null;
    try {
        await run(page, { op: 'mute' });
        // Most menu-like first, so the cap drops accordions and not the menu.
        for (const t of found.triggers.slice().sort((a, b) => b.rank - a.rank || a.id - b.id)) {
            const rec = { trigger: { sel: t.sel, label: t.label, why: t.why, lm: t.lm }, status: null, reason: null, panel: null, items: [] };
            out.overlays.push(rec);
            const set = (status, reason) => { rec.status = status; rec.reason = reason; };
            if (dead) { set('UNMEASURED', dead); continue; }
            if (t.open) { set('SKIPPED', 'already open when the page loaded'); continue; }
            shapes[t.shape] = (shapes[t.shape] || 0) + 1;
            if (shapes[t.shape] > o.maxPerShape) { set('SKIPPED', `same shape as ${o.maxPerShape} triggers already pressed`); continue; }
            if (pressed >= o.maxTriggers) { set('UNMEASURED', `over the ${o.maxTriggers}-trigger cap`); continue; }
            pressed++;
            try {
                await openAndMeasure(page, t, rec, o);
            } catch (e) {
                set('UNMEASURED', 'overlay walk failed: ' + firstLine(e));
            }
            await guard.closePopups();
            const left = pageOf(page.url()) !== home;
            if (left) { set('UNMEASURED', 'the trigger left the page'); rec.panel = null; rec.items = []; }
            let clean = false;
            const idle = rec.status === 'NO-PANEL';
            if (!left && !idle) { try { clean = await closePanel(page, t.id, o); } catch { clean = false; } }
            if (!clean && rec.panel && mustClose(rec.panel)) { set('UNMEASURED', strayOf(rec.panel)); rec.panel = null; rec.items = []; }
            if (clean || (!left && idle)) continue;
            try {
                if (!o.reload) throw new Error('no reload available');
                await o.reload();
                await run(page, { op: 'mute' });
                const again = await run(page, { op: 'find' });
                // The same triggers in the same order, or the tags name other elements.
                if (!again || !again.triggers || again.triggers.length !== found.triggers.length) throw new Error('its triggers changed');
            } catch (e) {
                dead = `the page could not be restored after "${t.label}": ${firstLine(e)}`;
            }
        }
    } finally {
        out.blockedWrites = await guard.stop();
    }
    return out;
}

const strayOf = (panel) => `${panel.sel} appeared, and nothing shows that it is this trigger's panel`;

/**
 * A tooltip floats and a ticker can hold a link, so one sign is not enough. With
 * no markup to tie it, a panel counts when it floats and has items, or when the
 * same trigger or Escape takes it away again.
 */
const mustClose = (panel) => panel.tie !== 'markup' && !(panel.tie === 'place' && panel.items);

async function openAndMeasure(page, t, rec, o) {
    const at = page.locator(`[data-unslop-trigger="${t.id}"]`).first();
    await run(page, { op: 'base' });
    let got = { none: true };
    if (o.hover) {
        // A hover menu: pressing it would close what hovering opened.
        try { await at.hover({ timeout: o.clickTimeoutMs }); got = await openedState(page, t.id, Object.assign({}, o, { appearMs: 250 })); } catch { got = { none: true }; }
        // A tooltip is not the menu.
        if (got.state && !got.state.panel.items) got = { none: true };
    }
    if (got.none) {
        try { await at.click({ timeout: o.clickTimeoutMs }); } catch (e) { rec.status = 'UNMEASURED'; rec.reason = 'pressing it failed: ' + firstLine(e); return; }
        got = await openedState(page, t.id, o);
    }
    if (got.none && got.says) { rec.status = 'UNMEASURED'; rec.reason = 'the trigger says it is open and no panel was found'; return; }
    if (got.none) { rec.status = 'NO-PANEL'; rec.reason = 'nothing appeared'; return; }
    if (got.why) { rec.status = 'UNMEASURED'; rec.reason = got.why; return; }
    const st = got.state;
    // Nothing to press in it, and only timing ties it to the trigger: a preview
    // that a "Restaurant menu" template button swapped, or a ticker next to it.
    if (!st.panel.items && !st.panel.tie) { rec.status = 'UNMEASURED'; rec.reason = strayOf(st.panel); return; }
    rec.panel = st.panel;
    rec.locked = st.locked;
    rec.viewport = st.viewport;
    for (const role of st.roles) {
        const m = await reachItem(page, t.id, role, o);
        rec.items.push(m && !m.gone ? m : { role, gone: true });
        if (m && m.closedOnScroll) break;
    }
    const lost = rec.items.some((m) => m.gone);
    rec.status = lost || !rec.items.length ? 'UNMEASURED' : 'MEASURED';
    if (rec.status === 'UNMEASURED') rec.reason = lost ? 'an item vanished while it was measured' : 'the panel holds nothing to reach';
}

/** Why one item cannot be reached, in words a story can use. */
function whyOf(m, panel, tol) {
    if (m.closedOnScroll) return 'the panel closes when the page scrolls, and it does not scroll itself';
    if (m.cutPx > tol) {
        if (m.scroller) return `scrolling ${m.scroller} to its end still leaves it cut off`;
        if (m.clippedBy) return `${m.clippedBy} clips it and does not scroll`;
        if (/hidden|clip/.test(panel.overflowY) && panel.scrollHeight > panel.clientHeight) return `the panel hides its overflow (overflow-y: ${panel.overflowY}) and does not scroll`;
        if (m.locked && !m.outer) return 'the page is scroll-locked and the panel does not scroll';
        return `the panel is held by position ${panel.pinnedBy || panel.position} and does not scroll`;
    }
    return m.coveredBy ? `${m.coveredBy} covers it` : 'a tap on it lands on nothing';
}

/**
 * The overlays of one capture to findings. Pure.
 * @param {object} rec      measureOverlays() output (snapshot.overlays)
 * @param {object} T        thresholds; reads overlayTolPx
 * @param {number} width    the capture width, carried on each finding
 * @returns {{findings: object[], counts: object}}
 */
function judgeOverlays(rec, T, width) {
    const tol = T.overlayTolPx;
    const findings = [];
    if (!rec || rec.status !== 'MEASURED') {
        return { findings, counts: { status: 'UNMEASURED', reason: rec ? rec.reason : 'no overlay record', found: null, refused: null, opened: null, panels: null, noPanel: null, skipped: null, unmeasured: null, unreachable: null, markedOk: 0 } };
    }
    const counts = { status: 'MEASURED', reason: null, found: rec.found, refused: rec.unsafe || 0, opened: 0, panels: 0, noPanel: 0, skipped: 0, unmeasured: 0, unreachable: 0, markedOk: 0 };
    for (const v of rec.overlays) {
        if (v.panel) counts.opened++;
        if (v.status === 'SKIPPED') { counts.skipped++; continue; }
        if (v.status === 'NO-PANEL') { counts.noPanel++; continue; }
        if (v.status !== 'MEASURED') { counts.unmeasured++; continue; }
        counts.panels++;
        const bad = v.items.filter((m) => !reached(m, tol));
        if (!bad.length) continue;
        if ((v.panel.ok || []).includes('OVERLAY-UNREACHABLE')) { counts.markedOk++; continue; }
        counts.unreachable++;
        // The last item names the defect best, then whatever is cut the most.
        const order = ['last', 'end', 'first', 'start'];
        const m = bad.slice().sort((a, b) => (b.cutPx > tol) - (a.cutPx > tol) || order.indexOf(a.role) - order.indexOf(b.role))[0];
        const hiddenPx = Math.max(...bad.map((x) => x.cutPx));
        const vh = v.viewport ? v.viewport.h : null;
        findings.push({
            check: 'overlay', code: 'OVERLAY-UNREACHABLE', width, sel: v.panel.sel, lm: v.panel.lm || v.trigger.lm || null,
            detail: {
                trigger: v.trigger.sel, triggerLabel: v.trigger.label, panel: v.panel.sel, hiddenPx, item: m.label, itemRole: m.role,
                coveredBy: m.cutPx > tol ? null : m.coveredBy, panelHeight: v.panel.box.h, viewportHeight: vh,
                position: v.panel.position, pinnedBy: v.panel.pinnedBy, overflowY: v.panel.overflowY, locked: v.locked, items: v.panel.items,
            },
            note: `opened with "${v.trigger.label}", the ${m.role === 'first' || m.role === 'start' ? 'first' : 'last'} item "${m.label}" cannot be reached${hiddenPx > tol ? ` (${hiddenPx}px hidden at height ${vh})` : ''}: ${whyOf(m, v.panel, tol)}`,
            threshold: `after every scroll a finger can make, an item is cut by > ${tol}px or a tap on it lands elsewhere`,
        });
    }
    return { findings, counts };
}

module.exports = { LIMITS, overlaySource, overlaySha, openedState, reached, reachItem, closePanel, measureOverlays, judgeOverlays };

if (require.main === module) {
    console.log('overlay-reach.js - a library. unslop-sweep.js sweep runs it at every viewport.');
    console.log('It opens each menu, drawer, sheet and dropdown and flags OVERLAY-UNREACHABLE when an item cannot be brought on screen and tapped.');
    console.log(`limits: ${JSON.stringify(LIMITS)}`);
}
