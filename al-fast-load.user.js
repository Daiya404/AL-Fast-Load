// ==UserScript==
// @name         AniList Fast Load
// @namespace    https://anilist.co/
// @version      0.4.0
// @description  [DISCONTINUED — Now built into AL Additions] Final standalone release: GraphQL & Web Worker RPC cache/de-duplication with stale fallback, 24h taxonomy cache, navigation & list auto-prefetch, plus optional lazy media, row skipping, and Tier Labels helpers.
// @author       Daiya
// @match        https://anilist.co/*
// @match        https://www.anilist.co/*
// @license      MIT
// @noframes
// @run-at       document-start
// @grant        none
// @homepageURL  https://github.com/Daiya404/AL-Fast-Load
// @supportURL   https://github.com/Daiya404/AL-Fast-Load/issues
// @downloadURL  https://raw.githubusercontent.com/Daiya404/AL-Fast-Load/main/al-fast-load.user.js
// @updateURL    https://raw.githubusercontent.com/Daiya404/AL-Fast-Load/main/al-fast-load.user.js
// ==/UserScript==

/*
 * ============================================================================
 * NOTICE: THIS STANDALONE USERSCRIPT IS DISCONTINUED
 * ============================================================================
 * AniList Fast Load is now built directly into AL Additions:
 *   https://greasyfork.org/en/scripts/594705-al-additions
 *   https://github.com/Daiya404/AL-Additions
 *
 * This v0.4.0 release is the final update to the standalone script, bringing
 * over all Fast Load improvements from AL Additions (v0.10.1 / Fast Load 0.3.1).
 * No further updates will be published here. Please uninstall this standalone
 * script and install AL Additions (enable "AniList Fast Load" in its settings)
 * to continue receiving updates.
 * ============================================================================
 *
 * AniList Fast Load
 *
 *   1. Preconnects to the API, media CDN, and Google Fonts origins.
 *   2. GraphQL layer (fetch + Web Worker RPC): de-duplicates and caches queries
 *      across both https://graphql.anilist.co and https://anilist.co/graphql,
 *      persists Genre/Tag taxonomy for 24h, serves stale copies on 429/5xx or
 *      network failure, and learns user ID <-> username mappings.
 *   3. Navigation & list auto-prefetch: warms anime/manga lists in the
 *      background via Worker RPC and prefetches hovered/tapped links.
 *   4. Optional DOM & early-start optimizations (disabled by default in CFG to
 *      match AL Additions): lazy media, off-screen row skipping, observer
 *      coalescing, and document-start early request replay.
 *   5. Standalone AniList Tier Labels helpers: cheap innerText for score/label
 *      leaves, selector probe memoization, sidebar .data blocking, and
 *      outdated badge repair.
 *
 * Counters are visible in the console as window.__ALFL_STATS__.
 * Set window.__ALFL_DEBUG__ = true in the console for verbose debug logging.
 */
(() => {
    'use strict';

    if (window.top !== window.self) return;
    if (window.__ANILIST_FAST_LOAD__ || window.__ANILIST_FAST_LOAD_V4__ || window.__ALA_FAST_LOAD__) return;
    window.__ANILIST_FAST_LOAD__ = '0.4.0';

    /* ======================================================================
     * 0. Config
     * ====================================================================== */
    const CFG = {
        // Core DOM / early-start switches (match AL Additions defaults; set true to enable)
        lazyMedia: false,
        rowSkipping: false,
        coalesceObservers: false,
        observerBatchMs: 80,
        earlyStart: false,

        // Standalone Tier Labels helpers
        fastInnerText: true,
        memoSelectorProbes: true,
        blockTierInData: true,     // keep AniList Tier Labels out of the sidebar .data block (Average / Mean Score)
        tierAssist: true,          // repair missing or out-of-date Tier Labels badges on list scores
        tierAssistMs: 250,

        // GraphQL & Worker RPC caching / prefetch
        gqlTtl: 15_000,            // 0 disables the whole GraphQL & Worker RPC layer
        gqlStaleTtl: 5 * 60_000,
        gqlMaxBytes: 64 * 1024 * 1024,
        gqlMaxEntryBytes: 24 * 1024 * 1024,

        prefetch: true,            // needs the GraphQL layer
        prefetchMaxPerMin: 12,
        prefetchDwellMs: 200,
        learnWindowMs: 8_000,
        learnMaxReqs: 6,
    };

    const GQL_ORIGIN = 'https://graphql.anilist.co';
    const MEDIA_ORIGIN = 'https://s4.anilist.co';
    const TAXONOMY_TTL = 86_400_000;
    const RPC_MAX_ENTRIES = 32;
    const PREFETCH_COOLDOWN_MS = 60_000;
    const PREFETCH_KEYS_MAX = 200;

    // Debug counters, readable from the console as window.__ALFL_STATS__.
    const stats = {
        graphqlRequests: 0, cacheHits: 0, deduped: 0, staleServed: 0,
        prefetched: 0, earlyStarts: 0,
        observerBatches: 0, observerRecordsMerged: 0,
        probesShared: 0, labelsReleased: 0,
    };
    window.__ALFL_STATS__ = stats;

    /** Runs fn and swallows any error: a failed optimisation must never break the page. */
    const attempt = (fn) => { try { return fn(); } catch { /* ignore */ } };
    const idle = (fn, timeout = 1500) => ('requestIdleCallback' in window ? requestIdleCallback(fn, { timeout }) : setTimeout(fn, 0));
    const debugLog = (...args) => { if (window.__ALFL_DEBUG__) console.debug('[ALFL]', ...args); };
    const rpcLog = (...args) => { if (window.__ALFL_DEBUG__) console.debug('[ALFL RPC]', ...args); };

    function debounce(fn, ms = 0) {
        let t = 0;
        let pendingArgs = null;
        const cancel = () => {
            clearTimeout(t);
            t = 0;
            pendingArgs = null;
        };
        const flush = () => {
            if (!pendingArgs) return;
            const args = pendingArgs;
            cancel();
            fn(...args);
        };
        const debounced = (...args) => {
            clearTimeout(t);
            pendingArgs = args;
            t = setTimeout(() => {
                t = 0;
                const argsToRun = pendingArgs;
                pendingArgs = null;
                if (argsToRun) fn(...argsToRun);
            }, ms);
        };
        debounced.cancel = cancel;
        debounced.flush = flush;
        return debounced;
    }

    const STORAGE_PREFIX = 'alfl:';
    const localStore = {
        get(key, fallback = null) {
            try {
                const raw = localStorage.getItem(STORAGE_PREFIX + key);
                if (raw == null) return fallback;
                return JSON.parse(raw);
            } catch {
                return fallback;
            }
        },
        set(key, val) {
            try {
                localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(val));
            } catch { /* ignore quota / private mode */ }
        },
        del(key) {
            try {
                localStorage.removeItem(STORAGE_PREFIX + key);
            } catch { /* ignore */ }
        },
    };

    function safeDecodeURIComponent(raw) {
        try { return decodeURIComponent(raw); } catch { return raw; }
    }

    /* ======================================================================
     * 1. Connection warm-up
     * ====================================================================== */
    attempt(() => {
        const parent = document.head || document.documentElement;
        for (const [href, cors] of [[GQL_ORIGIN, true], [MEDIA_ORIGIN, false], ['https://fonts.googleapis.com', false], ['https://fonts.gstatic.com', true]]) {
            if (parent.querySelector(`link[rel="preconnect"][href="${href}"]`)) continue;
            const link = document.createElement('link');
            link.rel = 'preconnect';
            link.href = href;
            if (cors) link.crossOrigin = '';
            parent.appendChild(link);
        }
    });

    /* ======================================================================
     * 2. Shared: SPA navigation hook
     * ====================================================================== */
    const navListeners = [];
    attempt(() => {
        const fire = () => navListeners.forEach(attempt);
        for (const name of ['pushState', 'replaceState']) {
            const orig = history[name];
            if (typeof orig !== 'function') continue;
            history[name] = function (...args) {
                const r = orig.apply(this, args);
                fire();
                return r;
            };
        }
        window.addEventListener('popstate', fire);
        window.addEventListener('hashchange', fire);
    });

    /* ======================================================================
     * 3. Lazy media
     * ====================================================================== */
    function installLazyMedia() {
        const patchedCreateFns = new WeakSet();
        const lazify = (el) => {
            if (!el || el.nodeType !== 1) return;
            switch (el.localName) {
                case 'img':
                    if (!el.hasAttribute('loading')) el.loading = 'lazy';
                    if (!el.hasAttribute('decoding')) el.decoding = 'async';
                    break;
                case 'iframe':
                    if (!el.hasAttribute('loading')) el.loading = 'lazy';
                    break;
                case 'video':
                    if (!el.hasAttribute('preload')) el.preload = 'metadata';
                    break;
            }
        };

        const seenTargets = new Set();
        const patchCreate = (target) => {
            if (!target || seenTargets.has(target)) return;
            seenTargets.add(target);
            const orig = target.createElement;
            if (typeof orig !== 'function' || patchedCreateFns.has(orig)) return;
            const patched = function (tag, options) {
                const el = orig.call(this, tag, options);
                try { lazify(el); } catch { /* ignore */ }
                return el;
            };
            patchedCreateFns.add(patched);
            try {
                target.createElement = patched;
            } catch {
                attempt(() => Object.defineProperty(target, 'createElement', { value: patched, writable: true, configurable: true }));
            }
        };

        patchCreate(window.Document?.prototype);
        patchCreate(window.HTMLDocument?.prototype);
        patchCreate(Document.prototype);
        patchCreate(document);

        const MEDIA_TAG = /<(?:img|iframe|video)[\s>/]/i;
        const MEDIA_SEL = 'img:not([loading]),iframe:not([loading]),video:not([preload])';
        const lazifyTree = (root) => {
            if (!root || typeof root.querySelectorAll !== 'function') return;
            lazify(root);
            for (const el of root.querySelectorAll(MEDIA_SEL)) lazify(el);
        };

        attempt(() => {
            const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
            if (!desc || !desc.set || !desc.configurable) return;
            Object.defineProperty(Element.prototype, 'innerHTML', {
                ...desc,
                set(value) {
                    desc.set.call(this, value);
                    if (typeof value === 'string' && MEDIA_TAG.test(value)) {
                        attempt(() => lazifyTree(this instanceof HTMLTemplateElement ? this.content : this));
                    }
                },
            });
        });

        attempt(() => {
            const native = Element.prototype.insertAdjacentHTML;
            if (typeof native !== 'function') return;
            Element.prototype.insertAdjacentHTML = function (position, html) {
                const r = native.call(this, position, html);
                if (typeof html === 'string' && MEDIA_TAG.test(html)) {
                    const outer = /^(?:beforebegin|afterend)$/i.test(position);
                    attempt(() => lazifyTree(outer ? this.parentNode : this));
                }
                return r;
            };
        });
    }

    /* ======================================================================
     * 4. Off-screen row skipping (content-visibility)
     * ====================================================================== */
    const ROW_GROUPS = [
        { selector: '.medialist .entry.row',  h: 56 },
        { selector: '.medialist .entry-card', h: 220 },
        { selector: '.activity-entry',        h: 160 },
    ];

    function injectCSS(text) {
        try {
            if ('adoptedStyleSheets' in document && typeof CSSStyleSheet !== 'undefined') {
                const sheet = new CSSStyleSheet();
                sheet.replaceSync(text);
                document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
                return;
            }
        } catch { /* fall through */ }
        const style = document.createElement('style');
        style.textContent = text;
        (document.head || document.documentElement).appendChild(style);
    }

    function installRowSkipping() {
        const rules = ROW_GROUPS.map(({ selector, h }, i) => `
            ${selector} {
                content-visibility: auto;
                contain-intrinsic-height: auto var(--alfast-h${i}, ${h}px);
                overflow-clip-margin: 16px;
            }
            ${selector}:hover,
            ${selector}:focus-within {
                content-visibility: visible;
            }`).join('\n');

        injectCSS(`@supports (content-visibility: auto) and (contain-intrinsic-height: auto 1px) { ${rules} }`);

        const measuredFor = ROW_GROUPS.map(() => '');
        let timers = [];

        function measure() {
            const rootEl = document.documentElement;
            if (!rootEl) return;
            const path = location.pathname;
            const vh = window.innerHeight || rootEl.clientHeight;
            ROW_GROUPS.forEach(({ selector }, i) => {
                if (measuredFor[i] === path) return;
                let nodes;
                try { nodes = document.querySelectorAll(selector); } catch { return; }
                let total = 0, count = 0;
                for (const el of nodes) {
                    const r = el.getBoundingClientRect();
                    if (r.top > vh) break;
                    if (r.height > 0 && r.bottom > 0) {
                        total += r.height;
                        if (++count >= 6) break;
                    }
                }
                if (!count) return;
                rootEl.style.setProperty(`--alfast-h${i}`, `${Math.max(1, Math.round(total / count))}px`);
                measuredFor[i] = path;
            });
        }

        function schedule() {
            timers.forEach(clearTimeout);
            timers = [500, 1800, 4500].map((ms) => setTimeout(() => idle(() => { if (!document.hidden) measure(); }), ms));
        }

        navListeners.push(schedule);
        if (document.readyState !== 'loading') schedule();
        else document.addEventListener('DOMContentLoaded', schedule, { once: true });
        window.addEventListener('load', schedule, { once: true });

        let resizeTimer = 0;
        const onResize = () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => { resizeTimer = 0; measuredFor.fill(''); schedule(); }, 200);
        };
        window.addEventListener('resize', onResize, { passive: true });
        window.addEventListener('orientationchange', onResize, { passive: true });
    }

    /* ======================================================================
     * 5. Observer coalescing
     * ====================================================================== */
    function installObserverCoalescing() {
        const Native = window.MutationObserver;
        if (typeof Native !== 'function') return;

        const states = new WeakMap();

        const ignoresRecords = (fn) => {
            if (typeof fn !== 'function' || fn.length !== 0) return false;
            try {
                const src = Function.prototype.toString.call(fn);
                if (/\barguments\b/.test(src)) return false;
                const params = /^[^(]*\(([^)]*)\)/.exec(src);
                return !params || params[1].trim() === '';
            } catch { return false; }
        };

        const isPageRoot = (t) => t === document || t === document.documentElement || t === document.body;

        function schedule(st) {
            if (st.timer) return;
            const wait = Math.max(0, st.last + CFG.observerBatchMs - performance.now());
            st.timer = setTimeout(() => {
                st.timer = 0;
                if (!st.queue.length) return;
                const records = st.queue.splice(0);
                stats.observerBatches++;
                stats.observerRecordsMerged += records.length;
                try { st.callback.call(st.self, records, st.self); }
                catch (e) { setTimeout(() => { throw e; }); }
                st.last = performance.now();
            }, wait);
        }

        class CoalescedMutationObserver extends Native {
            constructor(callback) {
                const st = { callback, eligible: ignoresRecords(callback), on: false, queue: [], timer: 0, last: -Infinity, self: null };
                super(typeof callback === 'function'
                    ? (records) => {
                        if (!st.on) return callback.call(st.self, records, st.self);
                        for (const r of records) st.queue.push(r);
                        schedule(st);
                    }
                    : callback);
                st.self = this;
                states.set(this, st);
            }
            observe(target, options) {
                const st = states.get(this);
                if (st && st.eligible && options && options.subtree && isPageRoot(target)) st.on = true;
                return super.observe(target, options);
            }
            disconnect() {
                const st = states.get(this);
                if (st) {
                    if (st.timer) { clearTimeout(st.timer); st.timer = 0; }
                    st.queue.length = 0;
                    st.on = false;
                }
                return super.disconnect();
            }
            takeRecords() {
                const st = states.get(this);
                const pending = super.takeRecords();
                if (st && st.timer) { clearTimeout(st.timer); st.timer = 0; }
                return st ? st.queue.splice(0).concat(pending) : pending;
            }
        }

        try {
            Object.defineProperty(window, 'MutationObserver', { value: CoalescedMutationObserver, writable: true, configurable: true });
        } catch {
            window.MutationObserver = CoalescedMutationObserver;
        }
    }

    /* ======================================================================
     * 6. Cheap innerText
     * ====================================================================== */
    function installFastInnerText() {
        const proto = HTMLElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'innerText');
        if (!desc || !desc.get || !desc.configurable) return;
        const LEAF = '.score, .value, .type, .percentage';
        Object.defineProperty(proto, 'innerText', {
            ...desc,
            get() {
                try {
                    if (this.childElementCount === 0 && this.matches(LEAF)) {
                        return this.textContent.replace(/\s+/g, ' ').trim();
                    }
                } catch { /* fall through */ }
                return desc.get.call(this);
            },
        });
    }

    /* ======================================================================
     * 7. Selector probe memo
     * ====================================================================== */
    function installProbeMemo() {
        const native = Element.prototype.querySelector;
        let memo = null;
        Element.prototype.querySelector = function querySelector(sel) {
            if (typeof sel === 'string' && sel.charCodeAt(0) === 46 && sel.startsWith('.medialist.table.POINT_')) {
                if (!memo) { memo = new WeakMap(); queueMicrotask(() => { memo = null; }); }
                let perEl = memo.get(this);
                if (!perEl) memo.set(this, perEl = new Map());
                if (perEl.has(sel)) { stats.probesShared++; return perEl.get(sel); }
                const r = native.call(this, sel);
                perEl.set(sel, r);
                return r;
            }
            return native.call(this, sel);
        };
    }

    /* ======================================================================
     * 8. Tier Labels support
     * ====================================================================== */
    function installTierSupport() {
        const DATA_VALUE = '.data .data-set .value';
        const mark = (node) => {
            if (!node || node.nodeType !== 1) return;
            if (node.matches(DATA_VALUE)) node.dataset.tierModified = 'true';
            if (node.firstElementChild) for (const el of node.querySelectorAll(DATA_VALUE)) el.dataset.tierModified = 'true';
        };

        const DONE_SCORE = '.medialist .score[data-tier-modified]';
        const releases = new WeakMap();
        let sweepTimer = 0;

        const needsBadge = (el) => {
            const attr = el.getAttribute('score');
            if (!attr || !(parseFloat(attr) > 0)) return false;
            const badge = el.firstElementChild;
            return !badge || (badge.firstElementChild?.textContent || '').trim() !== attr.trim();
        };

        function sweep() {
            sweepTimer = 0;
            if (document.hidden) return;
            let released = 0;
            for (const el of document.querySelectorAll(DONE_SCORE)) {
                const n = releases.get(el) || 0;
                if (n >= 2 || !needsBadge(el)) continue;
                releases.set(el, n + 1);
                delete el.dataset.tierModified;
                released++;
            }
            if (!released || !document.body) return;
            stats.labelsReleased += released;
            const wake = document.createComment('');
            document.body.appendChild(wake);
            wake.remove();
        }
        const scheduleSweep = () => { if (!sweepTimer) sweepTimer = setTimeout(() => attempt(sweep), CFG.tierAssistMs); };

        const observer = new MutationObserver((records) => {
            if (CFG.blockTierInData) {
                for (const r of records) {
                    for (const n of r.addedNodes) {
                        try { mark(n); } catch { /* ignore */ }
                    }
                }
            }
            if (CFG.tierAssist) scheduleSweep();
        });
        observer.observe(document, CFG.tierAssist
            ? { childList: true, subtree: true, attributes: true, attributeFilter: ['score'] }
            : { childList: true, subtree: true });
        if (CFG.tierAssist) document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSweep(); });
        if (CFG.blockTierInData) attempt(() => mark(document.documentElement));
    }

    /* ======================================================================
     * 9. GraphQL & Web Worker RPC layer
     * ====================================================================== */
    function installGraphQLLayer() {
        const nativeFetch = window.fetch.bind(window);
        const isYielded = () => Boolean(window.__ALA_FAST_LOAD__);

        // Shared runtime state
        const userMap = new Map();
        const idToUserMap = new Map();
        const store = new Map();       // key -> { time, size, snap }, oldest first
        const inflight = new Map();    // key -> Promise<{ snap, cacheable } | null>
        const rpcCache = new Map();    // key -> { time, msg }
        const rpcInflight = new Map(); // key -> { promise, resolve, reject }
        const prefetched = new Map();  // `${shape}|${id}` -> time
        const prefetchedWorkerKeys = new Map();
        const currentViewer = { id: 0, name: '' };

        let bytes = 0;
        let epoch = 0;
        let rpcEpoch = 0;
        let pausedUntil = 0;
        let freshFloor = 0;
        let lastAuth = ''; // kept in memory only; never persisted

        function clearAll() {
            epoch++;
            store.clear();
            inflight.clear();
            bytes = 0;
        }

        function clearRpc() {
            rpcEpoch++;
            freshFloor = Date.now();
            rpcCache.clear();
            rpcInflight.clear();
            prefetchedWorkerKeys.clear();
        }

        function clearGlobalCache() {
            clearAll();
            clearRpc();
            prefetched.clear();
        }

        // Expose diagnostic & interoperability bridges
        window.__ALFL_CLEAR__ = clearGlobalCache;
        window.__ALFL_GQL_STORE__ = store;
        window.__ALFL_RPC_CACHE__ = rpcCache;
        window.__ALFL_RPC_INFLIGHT__ = rpcInflight;
        window.__ALFL_USER_MAP__ = userMap;
        window.__ALFL_ID_MAP__ = idToUserMap;

        function rememberUser(name, id) {
            if (!name || !id || typeof id !== 'number') return;
            const normName = String(name).trim().toLowerCase();
            if (!normName) return;
            userMap.set(normName, id);
            idToUserMap.set(id, normName);
            attempt(() => {
                const raw = localStore.get('userMap', null);
                const stored = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
                if (stored[normName] !== id) {
                    stored[normName] = id;
                    const keys = Object.keys(stored);
                    if (keys.length > 300) delete stored[keys[0]];
                    localStore.set('userMap', stored);
                }
            });
        }

        function initUserMap() {
            attempt(() => {
                const stored = localStore.get('userMap', null);
                if (!stored || typeof stored !== 'object') return;
                for (const [k, v] of Object.entries(stored)) {
                    if (typeof v === 'number' && v > 0) {
                        userMap.set(k.toLowerCase(), v);
                        idToUserMap.set(v, k.toLowerCase());
                    }
                }
            });
        }

        function getViewerFromWindow() {
            const res = { id: 0, name: '' };
            attempt(() => {
                const user = window.__NUXT__?.state?.auth?.user || window.__NUXT__?.state?.user;
                if (user) {
                    if (typeof user.id === 'number' && user.id > 0) res.id = user.id;
                    if (typeof user.name === 'string' && user.name) res.name = user.name;
                }
            });
            if (!res.id && currentViewer.id) res.id = currentViewer.id;
            if (!res.name && currentViewer.name) res.name = currentViewer.name;
            if (!res.name) {
                const href = document.querySelector('nav a[href^="/user/"], .nav-wrap a[href^="/user/"], .nav a[href^="/user/"]')?.getAttribute('href');
                const m = href?.match(/^\/user\/([^/?#]+)/);
                if (m) res.name = safeDecodeURIComponent(m[1]);
            }
            if (!res.id && res.name) res.id = userMap.get(res.name.toLowerCase()) || 0;
            return res;
        }

        const getLocalUsername = () => getViewerFromWindow().name || null;

        initUserMap();
        attempt(() => {
            const viewer = getViewerFromWindow();
            if (viewer.name && viewer.id) rememberUser(viewer.name, viewer.id);
        });

        /* ------------------------- GQL tokenization & key helpers ------------------------- */

        const isGraphQL = (u) => {
            try {
                const raw = u && typeof u === 'object' && typeof u.href === 'string' ? u.href : u;
                const url = new URL(raw, window.location.href);
                return url.origin === GQL_ORIGIN || (url.origin === window.location.origin && url.pathname.replace(/\/$/, '') === '/graphql');
            } catch {
                return false;
            }
        };

        const UNFILTERED_MLC_KEYS = new Set(['type', 'userId', 'userName']);
        const GQL_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
        const GQL_TOKEN_RE = /#[^\n\r]*|"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|\.\.\.|[{}():@$\[\]]|-?\d+(?:\.\d+)?|[A-Za-z_][A-Za-z0-9_]*/g;

        function decodeGqlString(tok) {
            if (tok.startsWith('"""') && tok.endsWith('"""') && tok.length >= 6) return tok.slice(3, -3);
            if (tok.startsWith('"') && tok.endsWith('"') && tok.length >= 2) {
                try {
                    const parsed = JSON.parse(tok);
                    return typeof parsed === 'string' ? parsed : null;
                } catch {
                    return tok.slice(1, -1);
                }
            }
            return null;
        }

        function stripGqlCommentsAndStrings(q) {
            if (typeof q !== 'string') return '';
            return q.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n\r]*/g, ' ');
        }

        function scanGqlRoot(q) {
            const fields = new Set();
            const mlcArgs = new Map();
            let rootFieldCount = 0;
            let hasMutation = false;
            let mlcArgsOk = true;
            let hasRootFragment = false;
            let hasAliasedMlc = false;
            if (typeof q !== 'string' || !q) {
                return { fields, rootFieldCount, hasMutation, mlcArgsOk, mlcArgs, hasRootFragment, hasAliasedMlc };
            }
            const rawTokens = q.match(GQL_TOKEN_RE);
            const tokens = rawTokens ? rawTokens.filter((t) => t[0] !== '#') : null;
            if (!tokens || tokens.length === 0) {
                return { fields, rootFieldCount, hasMutation, mlcArgsOk, mlcArgs, hasRootFragment, hasAliasedMlc };
            }
            let braceDepth = 0;
            let parenDepth = 0;
            let blockKind = 'none';
            let nextHeader = null;
            let inMlcArgs = false;
            let mlcCount = 0;
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                if (tok === '{') {
                    if (braceDepth === 0 && parenDepth === 0) {
                        blockKind = nextHeader === 'other' ? 'other' : 'query';
                        nextHeader = null;
                    }
                    braceDepth++;
                    continue;
                }
                if (tok === '}') {
                    if (braceDepth > 0) braceDepth--;
                    if (braceDepth === 0) blockKind = 'none';
                    continue;
                }
                if (tok === '(') {
                    if (blockKind === 'query' && braceDepth === 1 && parenDepth === 0 && tokens[i - 1] === 'MediaListCollection') inMlcArgs = true;
                    parenDepth++;
                    continue;
                }
                if (tok === ')') {
                    if (parenDepth > 0) parenDepth--;
                    if (parenDepth === 0) inMlcArgs = false;
                    continue;
                }
                if (braceDepth === 0 && parenDepth === 0) {
                    if (tok === 'mutation') { hasMutation = true; nextHeader = 'other'; }
                    else if (tok === 'subscription' || tok === 'fragment') nextHeader = 'other';
                    else if (tok === 'query') nextHeader = 'query';
                    continue;
                }
                if (inMlcArgs && parenDepth === 1) {
                    if (!GQL_IDENT_RE.test(tok) || tokens[i + 1] !== ':') { mlcArgsOk = false; continue; }
                    if (!UNFILTERED_MLC_KEYS.has(tok) || mlcArgs.has(tok)) { mlcArgsOk = false; i += 1; continue; }
                    const valIdx = i + 2;
                    const valTok = tokens[valIdx];
                    if (valTok === '$') {
                        const varName = tokens[valIdx + 1];
                        if (varName && GQL_IDENT_RE.test(varName)) {
                            mlcArgs.set(tok, { kind: 'var', name: varName });
                            i = valIdx + 1;
                        } else mlcArgsOk = false;
                    } else if (tok === 'type' && valTok && /^(?:ANIME|MANGA)$/.test(valTok)) {
                        mlcArgs.set('type', { kind: 'literal', value: valTok });
                        i = valIdx;
                    } else if (tok === 'userId' && valTok && /^\d+$/.test(valTok)) {
                        const num = Number(valTok);
                        if (Number.isSafeInteger(num) && num > 0) {
                            mlcArgs.set('userId', { kind: 'literal', value: num });
                            i = valIdx;
                        } else mlcArgsOk = false;
                    } else if (tok === 'userName' && valTok && valTok[0] === '"') {
                        const str = decodeGqlString(valTok);
                        if (typeof str === 'string' && str.trim().length > 0) {
                            mlcArgs.set('userName', { kind: 'literal', value: str });
                            i = valIdx;
                        } else mlcArgsOk = false;
                    } else mlcArgsOk = false;
                    continue;
                }
                if (blockKind === 'query' && braceDepth === 1 && parenDepth === 0) {
                    if (tok === '...') { hasRootFragment = true; continue; }
                    if (tok === '@') { if (fields.has('MediaListCollection')) mlcArgsOk = false; continue; }
                    if (!GQL_IDENT_RE.test(tok)) continue;
                    const prev = tokens[i - 1];
                    const next = tokens[i + 1];
                    if (prev === '...' || prev === '@' || next === ':') continue;
                    if (tok === 'MediaListCollection') {
                        mlcCount++;
                        if (prev === ':' || mlcCount > 1) hasAliasedMlc = true;
                    }
                    rootFieldCount++;
                    fields.add(tok);
                }
            }
            return { fields, rootFieldCount, hasMutation, mlcArgsOk, mlcArgs, hasRootFragment, hasAliasedMlc };
        }

        function getTaxonomyKind(parsed) {
            const { fields } = scanGqlRoot(String(parsed?.query || ''));
            const hasGenre = fields.has('GenreCollection');
            const hasTag = fields.has('MediaTagCollection');
            if (hasGenre && hasTag && fields.size === 2) return 'both';
            if (hasGenre && !hasTag && fields.size === 1) return 'genres';
            if (!hasGenre && hasTag && fields.size === 1) return 'tags';
            return null;
        }

        const isTaxonomyQuery = (parsed) => getTaxonomyKind(parsed) !== null;
        const isMediaListQuery = (parsed) => scanGqlRoot(String(parsed?.query || '')).fields.has('MediaListCollection');
        const isViewerQuery = (parsed) => scanGqlRoot(String(parsed?.query || '')).fields.has('Viewer');
        const isVolatile = (parsed) => /\b(?:notifications|activities|Activity|Notification)\s*\(/.test(stripGqlCommentsAndStrings(String(parsed?.query || '')));
        const isUserQuery = (parsed) => scanGqlRoot(String(parsed?.query || '')).fields.has('User') && !isVolatile(parsed);
        const isMutation = (parsed) => scanGqlRoot(String(parsed?.query || '')).hasMutation;
        const noStore = (d) => d.cache === 'no-store' || d.cache === 'reload' || !!d.headers.get('cache-control')?.toLowerCase().includes('no-store');

        function normalizeGqlQuery(q) {
            if (typeof q !== 'string') return '';
            return q.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n\r]*/g, (m) => (m[0] === '#' ? '' : m))
                .replace(/\s+/g, ' ')
                .replace(/\s*([{}():,])\s*/g, '$1')
                .trim();
        }

        function hashString(input) {
            let h1 = 2166136261;
            let h2 = 2166136261;
            for (let i = 0; i < input.length; i++) {
                const c = input.charCodeAt(i);
                h1 ^= c;
                h1 = Math.imul(h1, 16777619);
                h2 ^= c + (i & 255);
                h2 = Math.imul(h2, 16777619);
            }
            return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
        }

        const hashGqlQuery = (q) => hashString(normalizeGqlQuery(q));

        function hashMediaListSelection(q) {
            if (typeof q !== 'string' || !q) return hashString('');
            const rawTokens = q.match(GQL_TOKEN_RE);
            const tokens = rawTokens ? rawTokens.filter((t) => t[0] !== '#') : null;
            if (!tokens || tokens.length === 0) return hashString(normalizeGqlQuery(q));
            const out = [];
            let braceDepth = 0;
            let parenDepth = 0;
            let blockKind = 'none';
            let nextHeader = null;
            let skipHeaderParens = false;
            let skipMlcParens = false;
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                if (tok === '{') {
                    if (braceDepth === 0 && parenDepth === 0) {
                        blockKind = nextHeader === 'other' ? 'other' : 'query';
                        nextHeader = null;
                    }
                    braceDepth++;
                    out.push(tok);
                    continue;
                }
                if (tok === '}') {
                    if (braceDepth > 0) braceDepth--;
                    if (braceDepth === 0) blockKind = 'none';
                    out.push(tok);
                    continue;
                }
                if (tok === '(') {
                    if (braceDepth === 0 && parenDepth === 0 && nextHeader !== 'other') skipHeaderParens = true;
                    else if (blockKind === 'query' && braceDepth === 1 && parenDepth === 0 && tokens[i - 1] === 'MediaListCollection') skipMlcParens = true;
                    parenDepth++;
                    if (!skipHeaderParens && !skipMlcParens) out.push(tok);
                    continue;
                }
                if (tok === ')') {
                    const skipping = skipHeaderParens || skipMlcParens;
                    if (parenDepth > 0) parenDepth--;
                    if (parenDepth === 0) { skipHeaderParens = false; skipMlcParens = false; }
                    if (!skipping) out.push(tok);
                    continue;
                }
                if (skipHeaderParens || skipMlcParens) continue;
                if (braceDepth === 0 && parenDepth === 0) {
                    if (tok === 'fragment' || tok === 'mutation' || tok === 'subscription') {
                        nextHeader = 'other';
                        out.push(tok);
                    } else if (tok === 'query') nextHeader = 'query';
                    else if (nextHeader === 'other') out.push(tok);
                    continue;
                }
                out.push(tok);
            }
            return hashString(out.join(' '));
        }

        function stableStringify(obj) {
            if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
            if (Array.isArray(obj)) return '[' + obj.map(stableStringify).join(',') + ']';
            return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
        }

        function normalizeVariables(vars) {
            if (!vars || typeof vars !== 'object') return {};
            const copy = {};
            for (const k of Object.keys(vars)) if (vars[k] !== undefined && vars[k] !== null) copy[k] = vars[k];
            if (copy.userName && !copy.userId) {
                const name = String(copy.userName).toLowerCase();
                const viewer = getViewerFromWindow();
                const mine = String(viewer.name || '').toLowerCase();
                const id = userMap.get(name) || (name === mine && viewer.id ? Number(viewer.id) : 0);
                if (id) {
                    copy.userId = id;
                    delete copy.userName;
                }
            }
            if (copy.userId && copy.userName) delete copy.userName;
            return copy;
        }

        function resolveMediaListQuery(parsed) {
            const scan = scanGqlRoot(String(parsed?.query || ''));
            const rawVars = parsed?.variables && typeof parsed.variables === 'object' && !Array.isArray(parsed.variables) ? parsed.variables : {};
            let hasInlineLiterals = false;
            for (const ref of scan.mlcArgs.values()) {
                if (ref.kind === 'literal') { hasInlineLiterals = true; break; }
            }
            let canonical = scan.fields.size === 1 && scan.fields.has('MediaListCollection') && scan.rootFieldCount === 1
                && !scan.hasMutation && !scan.hasRootFragment && !scan.hasAliasedMlc && scan.mlcArgsOk;
            if (!canonical) return { canonical: false, vars: normalizeVariables(rawVars), hasInlineLiterals };

            const boundVarNames = new Set();
            for (const ref of scan.mlcArgs.values()) if (ref.kind === 'var') boundVarNames.add(ref.name);
            for (const k of Object.keys(rawVars)) {
                if (rawVars[k] === undefined || rawVars[k] === null) continue;
                if (!boundVarNames.has(k) && !UNFILTERED_MLC_KEYS.has(k)) { canonical = false; break; }
            }

            const effectiveVars = {};
            if (canonical) {
                const typeArg = scan.mlcArgs.get('type');
                if (typeArg?.kind === 'literal') {
                    const lit = String(typeArg.value).toUpperCase();
                    if (rawVars.type !== undefined && rawVars.type !== null && String(rawVars.type).toUpperCase() !== lit) canonical = false;
                    else effectiveVars.type = lit;
                } else if (typeArg?.kind === 'var') {
                    const v = rawVars[typeArg.name];
                    if (v !== undefined && v !== null) {
                        if (typeof v !== 'string' || !/^(?:ANIME|MANGA)$/i.test(v.trim())) canonical = false;
                        else {
                            const norm = v.trim().toUpperCase();
                            if (typeArg.name !== 'type' && rawVars.type !== undefined && rawVars.type !== null && String(rawVars.type).toUpperCase() !== norm) canonical = false;
                            else effectiveVars.type = norm;
                        }
                    }
                } else if (rawVars.type !== undefined && rawVars.type !== null && String(rawVars.type).toUpperCase() !== 'ANIME') {
                    canonical = false;
                }
            }

            if (canonical) {
                const idArg = scan.mlcArgs.get('userId');
                if (idArg?.kind === 'literal') {
                    const lit = Number(idArg.value);
                    if (rawVars.userId !== undefined && rawVars.userId !== null && Number(rawVars.userId) !== lit) canonical = false;
                    else effectiveVars.userId = lit;
                } else if (idArg?.kind === 'var') {
                    const v = rawVars[idArg.name];
                    if (v !== undefined && v !== null) {
                        const num = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
                        if (!Number.isSafeInteger(num) || num <= 0) canonical = false;
                        else if (idArg.name !== 'userId' && rawVars.userId !== undefined && rawVars.userId !== null && Number(rawVars.userId) !== num) canonical = false;
                        else effectiveVars.userId = num;
                    }
                } else if (rawVars.userId !== undefined && rawVars.userId !== null) canonical = false;
            }

            if (canonical) {
                const nameArg = scan.mlcArgs.get('userName');
                if (nameArg?.kind === 'literal') {
                    const lit = String(nameArg.value).trim();
                    if (rawVars.userName !== undefined && rawVars.userName !== null && String(rawVars.userName).trim().toLowerCase() !== lit.toLowerCase()) canonical = false;
                    else effectiveVars.userName = lit;
                } else if (nameArg?.kind === 'var') {
                    const v = rawVars[nameArg.name];
                    if (v !== undefined && v !== null) {
                        if (typeof v !== 'string' || !v.trim()) canonical = false;
                        else if (nameArg.name !== 'userName' && rawVars.userName !== undefined && rawVars.userName !== null && String(rawVars.userName).trim().toLowerCase() !== v.trim().toLowerCase()) canonical = false;
                        else effectiveVars.userName = v.trim();
                    }
                } else if (rawVars.userName !== undefined && rawVars.userName !== null) canonical = false;
            }

            if (canonical && effectiveVars.userId && effectiveVars.userName) {
                const mappedId = userMap.get(String(effectiveVars.userName).toLowerCase());
                if (mappedId && mappedId !== effectiveVars.userId) canonical = false;
                else if (scan.mlcArgs.get('userId')?.kind === 'literal' && scan.mlcArgs.get('userName')?.kind === 'literal' && mappedId !== effectiveVars.userId) canonical = false;
            }

            return { canonical, vars: normalizeVariables(canonical ? effectiveVars : rawVars), hasInlineLiterals };
        }

        const isUnfilteredMediaListQuery = (parsed) => resolveMediaListQuery(parsed).canonical;

        function buildQueryCacheKey(prefix, endpoint, query, variables, authHeader) {
            const queryStr = typeof query === 'string' ? query : String(query || '');
            const q = { query: queryStr, variables };
            if (isMediaListQuery(q)) {
                const { canonical, vars } = resolveMediaListQuery(q);
                const { type = 'ANIME', userId, userName, ...rest } = vars;
                let resolvedId = userId;
                if (!resolvedId && userName) resolvedId = userMap.get(String(userName).toLowerCase());
                const who = resolvedId || (userName ? String(userName).toLowerCase() : getViewerFromWindow().id || 'me');
                const selHash = canonical ? hashMediaListSelection(queryStr) : hashGqlQuery(queryStr);
                const suffix = `${stableStringify(rest)}:${selHash}`;
                return `${prefix}:MediaListCollection:${String(type).toUpperCase()}:${who}:${suffix}`;
            }
            const taxKind = getTaxonomyKind(q);
            if (taxKind) {
                const normVars = stableStringify(normalizeVariables(variables));
                return `${prefix}:Taxonomy:${taxKind}:${hashGqlQuery(queryStr)}:${normVars}`;
            }
            const auth = String(authHeader || '');
            if (isViewerQuery(q)) {
                const authId = auth ? hashString(auth) : 'anon';
                const normVars = stableStringify(normalizeVariables(variables));
                return `${prefix}:Viewer:${authId}:${hashGqlQuery(queryStr)}:${normVars}`;
            }
            const normQuery = normalizeGqlQuery(queryStr);
            const normVars = stableStringify(normalizeVariables(variables));
            return `${String(endpoint ?? '')}\u0001${auth ? hashString(auth) : ''}\u0001${normQuery}\u0001${normVars}`;
        }

        function isRpcBlocked(query, variables) {
            const blocker = window.__ALFL_RPC_BLOCK__;
            if (typeof blocker === 'function') {
                try {
                    return Boolean(blocker(typeof query === 'string' ? query : String(query ?? ''), variables));
                } catch {
                    return false;
                }
            }
            return false;
        }

        function isSupplementalMediaListQuery(queryStr) {
            const stripped = stripGqlCommentsAndStrings(queryStr);
            return !/\btitle\b/.test(stripped) && /\b(?:genres|countryOfOrigin|tags|startedAt|completedAt)\b/.test(stripped);
        }

        /* ------------------------- Web Worker RPC layer ------------------------- */

        const workerPending = new WeakMap();
        const watched = new WeakSet();
        let workerUrl = null;
        let workerOpts;
        let WorkerCtor = null;

        const clone = (v) => {
            try { return structuredClone(v); } catch { return JSON.parse(JSON.stringify(v)); }
        };

        const findWorkerUrl = () => workerUrl
            || performance.getEntriesByType('resource').map((e) => e.name).find((n) => /\.worker\.js(?:\?|$)/.test(n))
            || localStore.get('workerUrl', null)
            || null;

        const isRpcFetch = (d) => !!d && d.type === 'RPC' && d.method === 'fetch' && Array.isArray(d.params) && typeof d.params[1] === 'string';

        const rpcKey = (params) => {
            const [endpoint, query, variables, headers] = params;
            return buildQueryCacheKey('rpc', endpoint, query, variables, String(headers?.Authorization ?? headers?.authorization ?? ''));
        };

        const hasMediaListNextChunk = (res) => !!res && typeof res === 'object'
            && (res.hasNextChunk === true || res.MediaListCollection?.hasNextChunk === true || res.data?.MediaListCollection?.hasNextChunk === true);

        function extractUsersFromRpcResult(res) {
            if (!res || typeof res !== 'object') return;
            attempt(() => {
                const scanUsers = (obj, depth = 0) => {
                    if (!obj || typeof obj !== 'object' || depth > 5) return;
                    if (typeof obj.name === 'string' && obj.avatar && obj.id && (typeof obj.id === 'number' || /^\d+$/.test(String(obj.id)))) {
                        rememberUser(String(obj.name), Number(obj.id));
                    }
                    for (const v of Object.values(obj)) if (v && typeof v === 'object') scanUsers(v, depth + 1);
                };
                scanUsers(res);
                const viewer = res.Viewer || res.data?.Viewer;
                if (viewer && (viewer.id || viewer.name)) {
                    if (viewer.id && viewer.name) rememberUser(String(viewer.name), Number(viewer.id));
                    if (viewer.id) currentViewer.id = Number(viewer.id);
                    if (viewer.name) currentViewer.name = String(viewer.name);
                }
                const user = res.User || res.data?.User || res.MediaListCollection?.user || res.data?.MediaListCollection?.user;
                if (user && user.id && user.name) rememberUser(String(user.name), Number(user.id));
            });
        }

        function getMediaListKeys(type, userId, userName, selHash) {
            const keys = new Set();
            const t = String(type).toUpperCase();
            const suffix = selHash ? `{}:${selHash}` : '{}';
            if (userId) {
                keys.add(`rpc:MediaListCollection:${t}:${userId}:${suffix}`);
                const mappedName = idToUserMap.get(userId);
                if (mappedName) keys.add(`rpc:MediaListCollection:${t}:${mappedName}:${suffix}`);
            }
            if (userName) {
                const norm = String(userName).trim().toLowerCase();
                keys.add(`rpc:MediaListCollection:${t}:${norm}:${suffix}`);
                const mappedId = userMap.get(norm);
                if (mappedId) keys.add(`rpc:MediaListCollection:${t}:${mappedId}:${suffix}`);
            }
            return [...keys];
        }

        function dispatchWorkerMessage(worker, msg) {
            try {
                worker.dispatchEvent(new MessageEvent('message', { data: msg }));
            } catch {
                const ev = document.createEvent('Event');
                ev.initEvent('message', false, false);
                ev.data = msg;
                worker.dispatchEvent(ev);
            }
        }

        const onIn = function (ev) {
            if (isYielded()) return;
            const d = ev.data;
            if (!d || d.type !== 'RPC') return;
            const id = String(d.id);
            const worker = ev.currentTarget || ev.target || this;
            const pMap = workerPending.get(worker);
            if (!pMap) return;
            const p = pMap.get(id);
            if (!p) return;
            pMap.delete(id);
            rpcLog('IN', id, Object.keys(d));
            if (d.result) extractUsersFromRpcResult(d.result);
            if (p.mutation) return clearGlobalCache();
            if (p.key && d.error == null && p.epoch === rpcEpoch) {
                attempt(() => {
                    const hasNextChunk = hasMediaListNextChunk(d.result);
                    const unfilteredMlcMatch = p.key?.match(/^rpc:MediaListCollection:([A-Z]+):([^:]+):\{\}(?::([a-z0-9]+))?$/i);
                    if (unfilteredMlcMatch && hasNextChunk) return;
                    const cached = { time: Date.now(), msg: clone(d) };
                    let moreKeys = [];
                    const mlcUser = d.result?.MediaListCollection?.user || d.result?.data?.MediaListCollection?.user;
                    const uid = mlcUser?.id ? Number(mlcUser.id) : undefined;
                    const uname = mlcUser?.name ? String(mlcUser.name) : undefined;
                    if (uid && uname) rememberUser(uname, uid);
                    if (unfilteredMlcMatch && !hasNextChunk) {
                        const type = unfilteredMlcMatch[1];
                        const target = unfilteredMlcMatch[2];
                        const selHash = unfilteredMlcMatch[3];
                        const isNumeric = /^\d+$/.test(target);
                        const resolvedUserId = isNumeric ? Number(target) : uid || userMap.get(target.toLowerCase());
                        moreKeys = getMediaListKeys(type, resolvedUserId, !isNumeric ? target : uname || (resolvedUserId ? idToUserMap.get(resolvedUserId) : undefined), selHash);
                    }
                    const keysToSet = [...new Set([p.key, ...(p.extraKeys || []), ...moreKeys])];
                    for (const k of keysToSet) {
                        rpcCache.delete(k);
                        rpcCache.set(k, cached);
                    }
                    while (rpcCache.size > RPC_MAX_ENTRIES) rpcCache.delete(rpcCache.keys().next().value);
                });
            }
        };

        function attachWatchedWorker(w) {
            if (!w || typeof w !== 'object' || watched.has(w)) return;
            watched.add(w);
            try {
                const prevOnMsg = typeof w.onmessage === 'function' ? w.onmessage : null;
                if (prevOnMsg) {
                    w.onmessage = null;
                    w.addEventListener('message', onIn);
                    w.onmessage = prevOnMsg;
                } else {
                    w.addEventListener('message', onIn);
                }
            } catch {
                attempt(() => w.addEventListener?.('message', onIn));
            }
        }

        function recordPrefetchedWorkerKeys(keys, now) {
            if (prefetchedWorkerKeys.size >= PREFETCH_KEYS_MAX) {
                for (const [k, t] of prefetchedWorkerKeys) if (now - t >= PREFETCH_COOLDOWN_MS) prefetchedWorkerKeys.delete(k);
                while (prefetchedWorkerKeys.size >= PREFETCH_KEYS_MAX) {
                    const oldest = prefetchedWorkerKeys.keys().next().value;
                    if (oldest === undefined) break;
                    prefetchedWorkerKeys.delete(oldest);
                }
            }
            for (const k of keys) {
                prefetchedWorkerKeys.delete(k);
                prefetchedWorkerKeys.set(k, now);
            }
            while (prefetchedWorkerKeys.size > PREFETCH_KEYS_MAX) {
                const oldest = prefetchedWorkerKeys.keys().next().value;
                if (oldest === undefined) break;
                prefetchedWorkerKeys.delete(oldest);
            }
        }

        function refreshCsrfHeader(headers) {
            if (typeof window.al_token !== 'string' || !window.al_token) return;
            for (const k of Object.keys(headers)) {
                if (k.toLowerCase() === 'x-csrf-token') headers[k] = window.al_token;
            }
        }

        function prefetchWorkerList(type, userId, userName) {
            if (isYielded()) return;
            const url = findWorkerUrl();
            if (!url || !WorkerCtor) {
                rpcLog('Prefetch skipped: worker script unknown');
                return;
            }
            if (!userId && userName) userId = userMap.get(userName.toLowerCase()) || 0;
            if (userId && !userName) userName = idToUserMap.get(userId) || undefined;
            const tpl = localStore.get('rpc:listTpl:v2', null);
            if (!tpl || typeof tpl.query !== 'string' || !isUnfilteredMediaListQuery({ query: tpl.query, variables: tpl.vars })) {
                rpcLog('Prefetch skipped: no list template yet');
                return;
            }
            const vars = { ...(tpl.vars || {}), type };
            if (userId) {
                vars.userId = userId;
                delete vars.userName;
            } else if (userName) {
                vars.userName = userName;
                delete vars.userId;
            }
            const headers = { ...(tpl.headers || {}) };
            refreshCsrfHeader(headers);
            if (lastAuth) {
                headers.Authorization = lastAuth;
                headers.authorization = lastAuth;
            }
            const options = tpl.options
                ? { ...tpl.options, ...(tpl.options.schemaArgs ? { schemaArgs: [type] } : {}) }
                : tpl.options;
            const params = [tpl.endpoint, tpl.query, vars, headers, options];
            const key = rpcKey(params);
            const now = Date.now();
            const selHash = hashMediaListSelection(tpl.query);
            const possibleKeys = getMediaListKeys(type, userId, userName, selHash);
            if (rpcInflight.has(key)) return;
            for (const k of possibleKeys) {
                const hit = rpcCache.get(k);
                if (hit && hit.time >= freshFloor && now - hit.time < 300_000) return;
                if (rpcInflight.has(k)) return;
            }
            if (now - (prefetchedWorkerKeys.get(key) || 0) < PREFETCH_COOLDOWN_MS) return;
            recordPrefetchedWorkerKeys([key, ...possibleKeys], now);

            let w;
            try {
                w = new WorkerCtor(url, workerOpts);
            } catch (err) {
                rpcLog('Prefetch worker failed to start', err);
                return;
            }
            const id = `alfl_prefetch_${type}_${now}`;
            let resolver, rejecter;
            const flightPromise = new Promise((resolve, reject) => { resolver = resolve; rejecter = reject; });
            flightPromise.catch(() => {});
            const flight = { promise: flightPromise, resolve: resolver, reject: rejecter };
            const allFlightKeys = [...new Set([key, ...possibleKeys])];
            rpcInflight.set(key, flight);
            for (const k of possibleKeys) if (!rpcInflight.has(k)) rpcInflight.set(k, flight);

            const clearOwnInflight = () => {
                for (const k of allFlightKeys) if (rpcInflight.get(k) === flight) rpcInflight.delete(k);
            };
            let finished = false;
            const timer = setTimeout(() => {
                if (finished) return;
                finished = true;
                clearOwnInflight();
                flight.reject(new Error('timeout'));
                attempt(() => w.terminate());
                rpcLog('Prefetch timed out', type);
            }, 30_000);

            const startEpoch = rpcEpoch;
            w.addEventListener('message', (ev) => {
                const d = ev.data;
                if (!d || d.type !== 'RPC' || String(d.id) !== id) return;
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                if (startEpoch !== rpcEpoch || isYielded()) {
                    clearOwnInflight();
                    flight.reject(new Error('stale'));
                    attempt(() => w.terminate());
                    return;
                }
                if (d.error == null) {
                    if (!hasMediaListNextChunk(d.result)) {
                        attempt(() => {
                            extractUsersFromRpcResult(d.result);
                            const mlcUser = d.result?.MediaListCollection?.user || d.result?.data?.MediaListCollection?.user;
                            const extractedUserId = mlcUser?.id ? Number(mlcUser.id) : 0;
                            const resolvedUserId = userId || extractedUserId || (userName ? userMap.get(userName.toLowerCase()) : 0) || 0;
                            if (userName && resolvedUserId) rememberUser(userName, resolvedUserId);
                            const resolvedUserName = userName || (resolvedUserId ? idToUserMap.get(resolvedUserId) : undefined);
                            const cached = { time: Date.now(), msg: clone(d) };
                            const allKeys = [...new Set([
                                key,
                                ...possibleKeys,
                                ...getMediaListKeys(type, resolvedUserId, resolvedUserName, selHash),
                                ...getMediaListKeys(type, resolvedUserId, resolvedUserName),
                            ])];
                            for (const k of allKeys) {
                                rpcCache.delete(k);
                                rpcCache.set(k, cached);
                            }
                            while (rpcCache.size > RPC_MAX_ENTRIES) rpcCache.delete(rpcCache.keys().next().value);
                        });
                        rpcLog('Prefetch cached', type, Object.keys(d));
                    }
                    clearOwnInflight();
                    flight.resolve(d);
                } else {
                    rpcLog('Prefetch failed', d.error);
                    clearOwnInflight();
                    flight.reject(d.error);
                }
                attempt(() => w.terminate());
            });

            w.addEventListener('error', (e) => {
                rpcLog('Prefetch worker error', e?.message);
                if (!isYielded() && startEpoch === rpcEpoch) {
                    localStore.del('workerUrl');
                    workerUrl = null;
                }
                if (!finished) {
                    finished = true;
                    clearTimeout(timer);
                    clearOwnInflight();
                    flight.reject(new Error('error'));
                    attempt(() => w.terminate());
                }
            });

            rpcLog('Prefetch dispatching', type, vars);
            try {
                w.postMessage({ type: 'RPC', id, method: 'fetch', params });
            } catch {
                if (!finished) {
                    finished = true;
                    clearTimeout(timer);
                    clearOwnInflight();
                    flight.reject(new Error('post-error'));
                    attempt(() => w.terminate());
                }
            }
        }

        function hookWorker() {
            const origCtor = window.Worker;
            WorkerCtor = origCtor;
            if (origCtor && !origCtor.__alfl_ctor_hooked) {
                try {
                    const ProxiedWorker = function (scriptURL, options) {
                        const instance = options !== undefined ? new origCtor(scriptURL, options) : new origCtor(scriptURL);
                        if (!isYielded()) {
                            const urlStr = String(scriptURL || '');
                            if (urlStr.includes('worker.js') && !urlStr.includes('cloudflare')) {
                                attempt(() => {
                                    const resolved = new URL(urlStr, window.location.href).href;
                                    workerUrl = resolved;
                                    if (!/^blob:/i.test(resolved)) localStore.set('workerUrl', resolved);
                                });
                                workerOpts = options;
                                rpcLog('Page worker created:', urlStr);
                            }
                            attachWatchedWorker(instance);
                        }
                        return instance;
                    };
                    ProxiedWorker.prototype = origCtor.prototype;
                    ProxiedWorker.__alfl_ctor_hooked = true;
                    window.Worker = ProxiedWorker;
                } catch { /* ignore */ }
            }

            const W = window.Worker;
            if (!W?.prototype || W.prototype.__alfl_hooked) return;
            W.prototype.__alfl_hooked = true;
            const origPost = W.prototype.postMessage;

            W.prototype.postMessage = function (data, ...rest) {
                try {
                    if (!isYielded() && isRpcFetch(data)) {
                        const id = String(data.id || '');
                        if (id.startsWith('alfl_prefetch_')) return origPost.apply(this, [data, ...rest]);

                        if (isRpcBlocked(String(data.params[1]), data.params[2])) {
                            rpcLog('Blocked request:', JSON.stringify(data.params[2]).slice(0, 60));
                            const targetId = data.params[2]?.id || data.params[2]?.userId;
                            const pageId = data.params[4]?.page?.id || (targetId ? `listComparison-${targetId}` : 'listComparison');
                            const pageNum = data.params[2]?.page || 1;
                            const dummyResult = {
                                entities: { page: { [pageId]: { pageInfo: { total: 0, perPage: 30, currentPage: pageNum, lastPage: 1, hasNextPage: false }, pageData: [] } } },
                                result: pageId,
                                data: { Page: { pageInfo: { total: 0, perPage: 30, currentPage: pageNum, lastPage: 1, hasNextPage: false }, mediaList: [] } },
                            };
                            setTimeout(() => {
                                if (!isYielded()) dispatchWorkerMessage(this, { type: 'RPC', id: data.id, result: dummyResult });
                            }, 0);
                            return;
                        }

                        attachWatchedWorker(this);
                        const h = data.params[3] || {};
                        const a = h.Authorization ?? h.authorization;
                        if (a && /^Bearer\s+/i.test(String(a))) lastAuth = String(a);

                        const q = { query: data.params[1], variables: data.params[2] };
                        const queryStr = String(q.query || '');
                        const mlcInfo = resolveMediaListQuery(q);
                        const unfilteredMediaList = mlcInfo.canonical;

                        if (unfilteredMediaList && !mlcInfo.hasInlineLiterals && !isSupplementalMediaListQuery(queryStr)) {
                            attempt(() => {
                                const headers = { ...h };
                                delete headers.Authorization;
                                delete headers.authorization;
                                localStore.set('rpc:listTpl:v2', {
                                    endpoint: data.params[0],
                                    query: data.params[1],
                                    vars: data.params[2],
                                    headers,
                                    options: data.params[4],
                                });
                            });
                        }

                        if (isMutation(q)) {
                            clearGlobalCache();
                            let pMap = workerPending.get(this);
                            if (!pMap) { pMap = new Map(); workerPending.set(this, pMap); }
                            pMap.set(id, { key: null, mutation: true });
                        } else if (!isVolatile(q)) {
                            const key = rpcKey(data.params);
                            const label = String(q.query).replace(/\s+/g, ' ').slice(0, 50);
                            let hit = null;
                            let flying = null;
                            let extraKeys;

                            if (unfilteredMediaList) {
                                let { type = 'ANIME', userId, userName } = mlcInfo.vars;
                                if (!userName && userId) userName = idToUserMap.get(userId);
                                if (!userId && userName) userId = userMap.get(userName.toLowerCase());
                                extraKeys = [...new Set([key, ...getMediaListKeys(type || 'ANIME', userId, userName, hashMediaListSelection(queryStr))])];
                                for (const k of extraKeys) {
                                    if (!hit) {
                                        const hEntry = rpcCache.get(k);
                                        if (hEntry && hEntry.time >= freshFloor && Date.now() - hEntry.time < 300_000) hit = hEntry;
                                    }
                                    if (!flying) {
                                        const fEntry = rpcInflight.get(k);
                                        if (fEntry) flying = fEntry;
                                    }
                                }
                            } else {
                                const rpcTtl = isMediaListQuery(q) || isViewerQuery(q) || isTaxonomyQuery(q)
                                    ? 300_000
                                    : isUserQuery(q) ? 60_000 : CFG.gqlTtl;
                                const hEntry = rpcCache.get(key);
                                if (hEntry && hEntry.time >= freshFloor && Date.now() - hEntry.time < rpcTtl) hit = hEntry;
                                flying = rpcInflight.get(key);
                            }

                            if (hit) {
                                stats.cacheHits++;
                                rpcLog('HIT', label, `${Math.round((Date.now() - hit.time) / 1000)}s old`);
                                const worker = this;
                                const reply = { ...clone(hit.msg), id: data.id };
                                setTimeout(() => {
                                    if (isYielded()) return void origPost.apply(worker, [data, ...rest]);
                                    dispatchWorkerMessage(worker, reply);
                                }, 0);
                                return;
                            }

                            if (flying) {
                                stats.deduped++;
                                rpcLog('Attached to in-flight prefetch:', label);
                                const worker = this;
                                const replyId = data.id;
                                let dispatched = false;
                                const forwardOriginal = () => {
                                    if (dispatched) return;
                                    dispatched = true;
                                    origPost.apply(worker, [data, ...rest]);
                                };
                                flying.promise.then((msg) => {
                                    if (dispatched) return;
                                    if (isYielded()) return void forwardOriginal();
                                    rpcLog('In-flight prefetch delivered to page:', label);
                                    const reply = { ...clone(msg), id: replyId };
                                    setTimeout(() => {
                                        if (dispatched) return;
                                        if (isYielded()) return void forwardOriginal();
                                        dispatched = true;
                                        dispatchWorkerMessage(worker, reply);
                                    }, 0);
                                }, forwardOriginal);
                                return;
                            }

                            rpcLog('MISS', label, JSON.stringify(q.variables).slice(0, 80));
                            let pMap = workerPending.get(this);
                            if (!pMap) { pMap = new Map(); workerPending.set(this, pMap); }
                            pMap.set(id, { key, mutation: false, epoch: rpcEpoch, extraKeys });
                        }
                    }
                } catch { /* fall through */ }
                return origPost.apply(this, [data, ...rest]);
            };
        }

        attempt(hookWorker);

        /* ------------------------- Fetch caching helpers ------------------------- */

        const SKIP_HEADERS = /^(?:content-encoding|content-length|transfer-encoding)$/i;
        const RATE_HEADERS = /^(?:retry-after|x-ratelimit-.+)$/i;

        function toResponse(snap, live) {
            const headers = new Headers(snap.headers);
            if (live) for (const [k, v] of live.headers.entries()) if (RATE_HEADERS.test(k)) headers.set(k, v);
            const status = snap.status || 200;
            return new Response(status === 204 || status === 304 ? null : snap.buf, {
                status,
                statusText: snap.statusText || 'OK',
                headers,
            });
        }

        function abortable(promise, signal) {
            if (!signal) return promise;
            return new Promise((resolve, reject) => {
                const fail = () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
                if (signal.aborted) return fail();
                signal.addEventListener('abort', fail, { once: true });
                const done = () => signal.removeEventListener('abort', fail);
                promise.then((v) => { done(); resolve(v); }, (e) => { done(); reject(e); });
            });
        }

        function evict() {
            const now = Date.now();
            for (const [key, entry] of store) {
                if (now - entry.time <= CFG.gqlStaleTtl && bytes <= CFG.gqlMaxBytes) break;
                bytes -= entry.size;
                store.delete(key);
            }
        }

        function put(key, snap) {
            const old = store.get(key);
            if (old) { bytes -= old.size; store.delete(key); }
            const size = snap.buf.byteLength;
            if (size > CFG.gqlMaxEntryBytes) return;
            store.set(key, { time: Date.now(), size, snap });
            bytes += size;
            evict();
        }

        function parseBody(body) {
            try {
                const parsed = JSON.parse(body);
                return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.query === 'string' ? parsed : null;
            } catch {
                return null;
            }
        }

        const decoder = new TextDecoder();
        function hasGraphQLErrors(buf) {
            try {
                const json = JSON.parse(decoder.decode(buf));
                if (!json || typeof json !== 'object') return true;
                return Array.isArray(json.errors) && json.errors.length > 0;
            } catch {
                return true;
            }
        }

        function makeKey(d, parsed) {
            const authHeader = String(d.headers?.get?.('authorization') || '');
            return buildQueryCacheKey('gql', d.url, parsed?.query || '', parsed?.variables, authHeader);
        }

        function getTaxonomyStorageKey(parsed) {
            const taxKind = getTaxonomyKind(parsed);
            if (!taxKind) return null;
            if (stableStringify(normalizeVariables(parsed?.variables)) !== '{}') return null;
            return `taxonomy:v2:${taxKind}:${hashGqlQuery(parsed?.query || '')}`;
        }

        function getQueryTtl(parsed) {
            if (isTaxonomyQuery(parsed)) return TAXONOMY_TTL;
            if (isMediaListQuery(parsed) || isViewerQuery(parsed)) return 300_000;
            return CFG.gqlTtl;
        }

        function loadStoredTaxonomy(storageKey) {
            const parsed = localStore.get(storageKey, null);
            return parsed && typeof parsed.time === 'number' && typeof parsed.text === 'string' ? parsed : null;
        }

        function persistStoredTaxonomy(storageKey, snap) {
            attempt(() => {
                localStore.set(storageKey, {
                    time: Date.now(),
                    text: decoder.decode(snap.buf),
                    status: snap.status,
                    statusText: snap.statusText,
                    headers: snap.headers,
                });
            });
        }

        const note429 = (res) => { if (res.status === 429) pausedUntil = Date.now() + 60_000; };

        /* --------------------- route learning & replay ---------------------- */

        const sameId = (a, b) => a === b || (typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase());
        const isIdKey = (key) => /^(?:id|name|userName|username|userId)$|Id$/.test(key);
        const STATIC_ROUTE = /^\/(?:home|search\/(?:anime|manga))\/?$/;

        function parseRoute(path, search = '') {
            const parts = path.split('/').filter(Boolean).map(safeDecodeURIComponent);
            if (['anime', 'manga', 'character', 'staff', 'studio'].includes(parts[0]) && /^\d+$/.test(parts[1] || '')) {
                return { shape: `${parts[0]}/${parts[3] || ''}`, id: Number(parts[1]) };
            }
            if (parts[0] === 'user' && parts[1]) return { shape: `user/${parts[2] || ''}`, id: parts[1] };
            if (parts[0] === 'animelist' || parts[0] === 'mangalist') {
                const myName = getLocalUsername();
                if (myName) return { shape: `user/${parts[0]}`, id: myName };
            }
            if (STATIC_ROUTE.test(path)) return { shape: `static:${path.replace(/\/$/, '')}${search}`, id: null, static: true };
            return null;
        }
        const here = () => parseRoute(location.pathname, location.search);

        function hasPageId(value, id) {
            if (!value || typeof value !== 'object') return false;
            const targetUserId = typeof id === 'string' ? userMap.get(id.toLowerCase()) : undefined;
            return Object.keys(value).some((key) => {
                const x = value[key];
                if (x && typeof x === 'object') return hasPageId(x, id);
                if (isIdKey(key)) {
                    if (sameId(x, id)) return true;
                    if (targetUserId != null && (key === 'userId' || key === 'id') && x === targetUserId) return true;
                }
                return false;
            });
        }

        function replacePageId(value, from, to) {
            if (!value || typeof value !== 'object') return 0;
            const fromUserId = typeof from === 'string' ? userMap.get(from.toLowerCase()) : undefined;
            const toUserId = typeof to === 'string' ? userMap.get(to.toLowerCase()) : undefined;
            let count = 0;
            for (const key of Object.keys(value)) {
                const x = value[key];
                if (x && typeof x === 'object') count += replacePageId(x, from, to);
                else if (isIdKey(key)) {
                    if (sameId(x, from)) { value[key] = to; count++; }
                    else if (fromUserId != null && toUserId != null && (key === 'userId' || key === 'id') && x === fromUserId) {
                        value[key] = toUserId;
                        count++;
                    }
                }
            }
            return count;
        }

        const learned = new Map();
        const ROUTES_KEY = 'routes:v4';
        const ROUTES_TTL = 30 * 86400e3;

        const persistRoutes = debounce(() => attempt(() => {
            const out = {};
            for (const [shape, v] of [...learned].slice(-40)) {
                out[shape] = { t: v.t, id: v.route.id, static: !!v.route.static, reqs: v.reqs };
            }
            localStore.set(ROUTES_KEY, out);
        }), 1000);

        function loadRoutes() {
            attempt(() => {
                localStore.del('routes:v1');
                const data = localStore.get(ROUTES_KEY, null);
                if (!data || typeof data !== 'object') return;
                const now = Date.now();
                for (const [shape, v] of Object.entries(data)) {
                    if (!v || !Array.isArray(v.reqs) || typeof v.t !== 'number' || now - v.t > ROUTES_TTL) continue;
                    const reqs = v.reqs.filter((r) => r && typeof r.body === 'string' && typeof r.url === 'string' && isGraphQL(r.url) && r.headers && typeof r.headers === 'object');
                    if (reqs.length) learned.set(shape, { route: { shape, id: v.id, static: !!v.static }, reqs, t: v.t });
                }
            });
        }

        let learning = { key: '', started: 0, route: null, reqs: [] };

        function refreshLearning() {
            const key = location.pathname + (STATIC_ROUTE.test(location.pathname) ? location.search : '');
            if (learning.key === key) return;
            learning = { key, started: 0, route: here(), reqs: [] };
        }

        function rememberQuery(desc, parsed) {
            refreshLearning();
            if (!(CFG.prefetch || CFG.earlyStart) || !learning.route) return;
            if (!learning.started) learning.started = Date.now();
            if (Date.now() - learning.started > CFG.learnWindowMs) return;
            if (learning.reqs.length >= CFG.learnMaxReqs) return;
            if (!learning.route.static && !hasPageId(parsed.variables, learning.route.id)) return;

            const headers = Object.fromEntries(desc.headers.entries());
            delete headers['content-length'];
            delete headers['host'];
            delete headers['connection'];
            delete headers['content-encoding'];
            const authValue = headers.authorization;
            delete headers.authorization;
            const auth = authValue !== undefined;

            learning.reqs.push({
                url: desc.url,
                body: JSON.stringify(parsed),
                headers,
                auth,
                credentials: desc.credentials || 'same-origin',
                mode: desc.mode || 'cors',
            });
            learned.delete(learning.route.shape);
            learned.set(learning.route.shape, { route: learning.route, reqs: [...learning.reqs], t: Date.now() });

            if (learning.route.shape === 'user/animelist') {
                learned.set('user/mangalist', {
                    route: { shape: 'user/mangalist', id: learning.route.id, static: false },
                    reqs: learning.reqs.map((r) => ({ ...r, body: r.body.replace(/"type"\s*:\s*"ANIME"/g, '"type":"MANGA"') })),
                    t: Date.now(),
                });
            } else if (learning.route.shape === 'user/mangalist') {
                learned.set('user/animelist', {
                    route: { shape: 'user/animelist', id: learning.route.id, static: false },
                    reqs: learning.reqs.map((r) => ({ ...r, body: r.body.replace(/"type"\s*:\s*"MANGA"/g, '"type":"ANIME"') })),
                    t: Date.now(),
                });
            }
            persistRoutes();
        }

        function getReplayAuthToken() {
            if (lastAuth) return lastAuth.replace(/^Bearer\s+/i, '').trim() || null;
            return null;
        }

        const stamps = [];
        function replayRoute(known, route) {
            if (isYielded()) return 0;
            let sent = 0;
            for (const request of known.reqs) {
                let parsed;
                try { parsed = JSON.parse(request.body); } catch { continue; }
                if (isMutation(parsed) || isVolatile(parsed)) continue;
                if (!known.route.static && !sameId(known.route.id, route.id)) {
                    if (!replacePageId(parsed.variables, known.route.id, route.id)) continue;
                }
                const body = JSON.stringify(parsed);
                const headers = { ...request.headers };
                refreshCsrfHeader(headers);

                if (request.auth) {
                    const token = getReplayAuthToken();
                    if (!token) continue;
                    headers.authorization = `Bearer ${token}`;
                }

                stamps.push(Date.now());
                sent++;
                attempt(() => {
                    debugLog('Replay/Prefetch dispatching for:', route.shape, 'vars:', parsed.variables);
                    window.fetch(request.url, {
                        method: 'POST',
                        headers,
                        body,
                        credentials: request.credentials || 'same-origin',
                        mode: request.mode || 'cors',
                        __alfl: 'replay',
                    }).catch(() => {});
                });
            }
            return sent;
        }

        /* ---------------------- fetch wrapper ---------------------- */

        async function classify(input, init) {
            const isRequest = Boolean(input && typeof input === 'object') && typeof Request === 'function' && input instanceof Request;
            const method = String(init?.method || (typeof input?.method === 'string' ? input.method : 'GET')).toUpperCase();
            if (method !== 'POST') return null;

            const rawUrl = typeof input === 'string'
                ? input
                : typeof input?.url === 'string'
                    ? input.url
                    : typeof input?.href === 'string'
                        ? input.href
                        : String(input);
            if (!isGraphQL(rawUrl)) return null;

            let resolvedUrl = rawUrl;
            attempt(() => { resolvedUrl = new URL(rawUrl, window.location.href).href; });

            let body = null;
            if (typeof init?.body === 'string') body = init.body;
            else if (isRequest && !input.bodyUsed && typeof input.clone === 'function') {
                try { body = await input.clone().text(); } catch { /* ignore */ }
            }
            if (typeof body !== 'string') return null;

            const parsed = parseBody(body);
            if (!parsed) return null;

            const desc = {
                url: resolvedUrl,
                method,
                body,
                headers: new Headers(init?.headers ?? (isRequest ? input.headers : undefined)),
                credentials: init?.credentials ?? (isRequest ? input.credentials : undefined) ?? 'same-origin',
                mode: init?.mode ?? (isRequest ? input.mode : undefined) ?? 'cors',
                cache: init?.cache ?? (isRequest ? input.cache : undefined),
            };
            const authHeader = desc.headers.get('authorization');
            if (authHeader && /^Bearer\s+/i.test(authHeader)) lastAuth = authHeader;

            const mediaList = isMediaListQuery(parsed);
            const bypass = noStore(desc) || (!mediaList && isVolatile(parsed));
            return { desc, parsed, mutation: isMutation(parsed), bypass };
        }

        function cachedFetch(job, input, init, alflMode) {
            const { desc, parsed } = job;
            if (init?.signal?.aborted) return nativeFetch(input, init);
            if (!(alflMode === true || alflMode === 'replay' || alflMode === 'internal')) {
                attempt(() => rememberQuery(desc, parsed));
            }
            if (isRpcBlocked(parsed?.query, parsed?.variables)) {
                debugLog('Blocked GQL fetch:', JSON.stringify(parsed?.variables));
                const dummy = { data: { Page: { pageInfo: { total: 0, perPage: 30, currentPage: parsed?.variables?.page || 1, lastPage: 1, hasNextPage: false }, mediaList: [] } } };
                return Promise.resolve(new Response(JSON.stringify(dummy), { status: 200, headers: { 'content-type': 'application/json' } }));
            }

            let key = '';
            let ttl = CFG.gqlTtl;
            try {
                key = makeKey(desc, parsed);
                ttl = getQueryTtl(parsed);
            } catch {
                return nativeFetch(input, init);
            }

            const now = Date.now();
            const cached = store.get(key);
            const taxStorageKey = getTaxonomyStorageKey(parsed);
            if (taxStorageKey) {
                const storedTax = loadStoredTaxonomy(taxStorageKey);
                if (storedTax && now - storedTax.time < TAXONOMY_TTL) {
                    stats.cacheHits++;
                    debugLog('Cache HIT (24h storage):', getTaxonomyKind(parsed));
                    return Promise.resolve(new Response(storedTax.text, {
                        status: storedTax.status || 200,
                        statusText: storedTax.statusText || 'OK',
                        headers: new Headers(storedTax.headers),
                    }));
                }
            }

            if (cached && cached.time >= freshFloor && now - cached.time < ttl) {
                stats.cacheHits++;
                debugLog('Cache HIT (RAM):', isMediaListQuery(parsed) ? 'MediaListCollection' : 'GraphQL query', `${Math.round((now - cached.time) / 1000)}s old`);
                return Promise.resolve(toResponse(cached.snap));
            }

            const flying = inflight.get(key);
            if (flying) {
                stats.deduped++;
                debugLog('Attached to in-flight request:', isMediaListQuery(parsed) ? 'MediaListCollection' : 'GraphQL query');
                return abortable(flying.then((result) => {
                    if (result) return toResponse(result.snap);
                    if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
                    if (Date.now() < pausedUntil) throw new Error('FastLoad paused due to rate limit');
                    return nativeFetch(input, init);
                }, (err) => {
                    if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
                    if (Date.now() < pausedUntil) throw err;
                    return nativeFetch(input, init);
                }), init?.signal);
            }

            const myEpoch = epoch;
            const stale = cached && now - cached.time < CFG.gqlStaleTtl ? cached.snap : null;
            const opName = parsed.operationName || (isMediaListQuery(parsed) ? 'MediaListCollection' : 'query');
            debugLog(alflMode === 'replay' ? 'Cache MISS (prefetch fetch):' : 'Cache MISS (network fetch):', opName, 'key:', key);
            const original = nativeFetch(input, init);

            const snapshot = original.then(async (res) => {
                note429(res);
                if (res.bodyUsed || typeof res.clone !== 'function') return null;
                const buf = await res.clone().arrayBuffer();
                const hasErrors = res.status === 200 ? hasGraphQLErrors(buf) : false;
                const cacheable = res.status === 200 && !hasErrors;
                return {
                    snap: {
                        buf,
                        status: res.status,
                        statusText: res.statusText,
                        headers: [...res.headers.entries()].filter(([k]) => !SKIP_HEADERS.test(k) && (!cacheable || !RATE_HEADERS.test(k))),
                    },
                    cacheable,
                };
            });

            inflight.set(key, snapshot);
            snapshot.then((result) => {
                if (inflight.get(key) === snapshot) inflight.delete(key);
                if (!result || !result.cacheable) return;
                const { snap } = result;
                if (epoch === myEpoch) {
                    put(key, snap);
                    debugLog('Cached in RAM:', opName, `${Math.round(snap.buf.byteLength / 1024)} KB`);
                }
                attempt(() => {
                    if (isViewerQuery(parsed)) extractUsersFromRpcResult(JSON.parse(decoder.decode(snap.buf))?.data);
                });
                if (taxStorageKey && snap.status === 200) persistStoredTaxonomy(taxStorageKey, snap);
            }, () => {
                if (inflight.get(key) === snapshot) inflight.delete(key);
            });

            if (!stale) return original;

            return original.then(
                (res) => {
                    if (res.status === 429 || res.status >= 500) { stats.staleServed++; return toResponse(stale, res); }
                    return res;
                },
                (err) => {
                    if (init?.signal?.aborted || err?.name === 'AbortError') throw err;
                    stats.staleServed++;
                    return toResponse(stale);
                }
            );
        }

        window.fetch = async function fetch(input, init) {
            if (isYielded()) return nativeFetch(input, init);
            let job = null;
            try { job = await classify(input, init); } catch { /* fall back to native */ }
            if (!job) return nativeFetch(input, init);
            stats.graphqlRequests++;

            if (job.mutation) {
                clearGlobalCache();
                const p = nativeFetch(input, init);
                p.then((res) => { note429(res); clearGlobalCache(); }, () => clearGlobalCache());
                return p;
            }
            if (job.bypass) {
                const p = nativeFetch(input, init);
                p.then(note429, () => {});
                return p;
            }
            return cachedFetch(job, input, init, init?.__alfl);
        };

        /* ==================================================================
         * Visibility handling, early start, pointer prefetch, list auto-prefetch
         * ================================================================== */

        let hiddenAt = 0;
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                hiddenAt = Date.now();
                return;
            }
            if (hiddenAt && Date.now() - hiddenAt > 600_000) {
                epoch++;
                freshFloor = Date.now();
            }
            inflight.clear();
        });

        const triggerEarlyStart = () => attempt(() => {
            if (isYielded() || navigator.connection?.saveData) return;
            const route = here();
            const known = route && learned.get(route.shape);
            if (known) stats.earlyStarts += replayRoute(known, route);
        });

        if (CFG.earlyStart) {
            loadRoutes();
            triggerEarlyStart();
            navListeners.push(triggerEarlyStart);
        } else if (CFG.prefetch) {
            loadRoutes();
        }

        if (!CFG.prefetch) return;

        function canRunAutoPrefetch() {
            if (!CFG.prefetch || isYielded()) return false;
            const now = Date.now();
            if (document.hidden || now < pausedUntil || navigator.connection?.saveData) return false;
            if (window.location.pathname.toLowerCase().includes('/compare')) return false;
            return true;
        }

        let autoPrefetchTimer = 0;
        const pendingAutoPrefetchTimers = new Set();

        function clearPendingAutoPrefetchTimers() {
            for (const id of pendingAutoPrefetchTimers) clearTimeout(id);
            pendingAutoPrefetchTimers.clear();
        }

        function autoPrefetchListsForCurrentRoute() {
            clearPendingAutoPrefetchTimers();
            if (!canRunAutoPrefetch()) return;
            const path = window.location.pathname;
            const scheduledPath = path;
            const viewer = getViewerFromWindow();
            const myId = viewer.id;
            const myName = viewer.name || null;
            const userMatch = path.match(/^\/user\/([^/]+)(?:\/([^/]+))?/i);
            let isAnotherUserPage = false;
            let otherUser = '';
            let otherUserId = 0;
            let subRoute = '';
            if (userMatch) {
                const targetUser = safeDecodeURIComponent(userMatch[1]);
                subRoute = (userMatch[2] || '').toLowerCase();
                if (!((myName && targetUser.toLowerCase() === myName.toLowerCase()) || (myId > 0 && userMap.get(targetUser.toLowerCase()) === myId))) {
                    isAnotherUserPage = true;
                    otherUser = targetUser;
                    otherUserId = userMap.get(targetUser.toLowerCase()) || 0;
                }
            }

            const scheduleWorkerPrefetch = (type, userId, userName, delay) => {
                const id = setTimeout(() => {
                    pendingAutoPrefetchTimers.delete(id);
                    if (window.location.pathname !== scheduledPath || !canRunAutoPrefetch()) return;
                    attempt(() => prefetchWorkerList(type, userId, userName));
                }, delay);
                pendingAutoPrefetchTimers.add(id);
            };

            if (isAnotherUserPage) {
                rpcLog('Auto-prefetching for target user:', otherUser, 'subRoute:', subRoute);
                if (subRoute !== 'animelist') scheduleWorkerPrefetch('ANIME', otherUserId, otherUser, 100);
                if (subRoute !== 'mangalist') scheduleWorkerPrefetch('MANGA', otherUserId, otherUser, 300);
                if (myId || myName) {
                    scheduleWorkerPrefetch('ANIME', myId, myName || undefined, 500);
                    scheduleWorkerPrefetch('MANGA', myId, myName || undefined, 800);
                }
            } else if (myId || myName) {
                const isMyAnimePage = path.includes('/animelist') && (myName ? path.toLowerCase().includes(myName.toLowerCase()) : true);
                const isMyMangaPage = path.includes('/mangalist') && (myName ? path.toLowerCase().includes(myName.toLowerCase()) : true);
                if (!isMyAnimePage) scheduleWorkerPrefetch('ANIME', myId, myName || undefined, 100);
                if (!isMyMangaPage) scheduleWorkerPrefetch('MANGA', myId, myName || undefined, 300);
            }
        }

        function scheduleAutoPrefetch(delay = 600) {
            clearTimeout(autoPrefetchTimer);
            clearPendingAutoPrefetchTimers();
            autoPrefetchTimer = setTimeout(() => {
                autoPrefetchTimer = 0;
                attempt(autoPrefetchListsForCurrentRoute);
            }, delay);
        }

        navListeners.push(() => scheduleAutoPrefetch(500));
        if (document.readyState !== 'loading') scheduleAutoPrefetch(1000);
        else document.addEventListener('DOMContentLoaded', () => scheduleAutoPrefetch(1000), { once: true });

        function prefetchFor(anchor) {
            if (isYielded()) return;
            const now = Date.now();
            if (document.hidden || now < pausedUntil || navigator.connection?.saveData) return;

            let url;
            try { url = new URL(anchor.href, location.href); } catch { return; }
            if (url.origin !== location.origin) return;

            const listMatch = url.pathname.match(/^\/(?:user\/([^/]+)\/)?(animelist|mangalist)/i);
            if (listMatch) {
                const targetUser = (listMatch[1] ? safeDecodeURIComponent(listMatch[1]) : '') || getLocalUsername();
                const listType = listMatch[2].toLowerCase() === 'mangalist' ? 'MANGA' : 'ANIME';
                const viewer = getViewerFromWindow();
                const userId = targetUser
                    ? userMap.get(targetUser.toLowerCase()) || (targetUser.toLowerCase() === viewer.name?.toLowerCase() ? viewer.id : 0)
                    : 0;
                if (userId || targetUser) prefetchWorkerList(listType, userId, targetUser || undefined);
                return;
            }

            const route = parseRoute(url.pathname, url.search);
            if (!route || route.static) return;
            const known = learned.get(route.shape);
            if (!known || known.route.static) return;
            if (typeof known.route.id !== typeof route.id) {
                if (typeof known.route.id === 'number' && typeof route.id === 'string') {
                    if (userMap.get(route.id.toLowerCase()) !== known.route.id) return;
                } else if (typeof known.route.id === 'string' && typeof route.id === 'number') {
                    if (userMap.get(known.route.id.toLowerCase()) !== route.id) return;
                } else {
                    return;
                }
            }

            const current = here();
            if (current && current.shape === route.shape && sameId(current.id, route.id)) return;

            const key = `${route.shape}|${String(route.id).toLowerCase()}`;
            const cooldown = route.shape.includes('list') ? PREFETCH_COOLDOWN_MS : CFG.gqlTtl;
            if (now - (prefetched.get(key) || 0) < cooldown) return;

            while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
            if (prefetched.size > 200) {
                for (const [k, t] of prefetched) if (now - t > cooldown) prefetched.delete(k);
                while (prefetched.size > 200) {
                    const oldest = prefetched.keys().next().value;
                    if (oldest === undefined) break;
                    prefetched.delete(oldest);
                }
            }
            if (stamps.length + known.reqs.length > CFG.prefetchMaxPerMin) return;

            const sent = replayRoute(known, route);
            if (sent) {
                prefetched.set(key, now);
                stats.prefetched += sent;
                debugLog('Prefetch sent for:', route.shape, route.id);
            }
        }

        const linkOf = (event) => event.target?.closest?.('a[href]') || null;
        const opts = { capture: true, passive: true };
        let dwellTimer = 0;

        document.addEventListener('pointerover', (event) => {
            if (event.pointerType && event.pointerType !== 'mouse') return;
            const anchor = linkOf(event);
            clearTimeout(dwellTimer);
            if (anchor) dwellTimer = setTimeout(() => prefetchFor(anchor), CFG.prefetchDwellMs);
        }, opts);
        document.addEventListener('pointerout', () => clearTimeout(dwellTimer), opts);
        document.addEventListener('pointerdown', (event) => {
            const anchor = linkOf(event);
            if (anchor) prefetchFor(anchor);
        }, opts);
    }

    /* ======================================================================
     * Start
     * ====================================================================== */
    if (CFG.coalesceObservers) attempt(installObserverCoalescing);
    if (CFG.fastInnerText) attempt(installFastInnerText);
    if (CFG.memoSelectorProbes) attempt(installProbeMemo);
    if (CFG.blockTierInData || CFG.tierAssist) attempt(installTierSupport);
    if (CFG.lazyMedia) attempt(installLazyMedia);
    if (CFG.rowSkipping) attempt(installRowSkipping);
    if (CFG.gqlTtl > 0 && typeof window.fetch === 'function') attempt(installGraphQLLayer);
})();