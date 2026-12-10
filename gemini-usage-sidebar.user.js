// ==UserScript==
// @name         Gemini Sidebar Usage Limits
// @namespace    https://github.com/krentzj/gemini-usage-sidebar
// @version      1.2.3
// @description  Shows Gemini 5-hour and weekly usage % and reset countdowns in tiny point form next to the sidebar settings cog.
// @author       Jeremy Krentz
// @homepageURL  https://github.com/krentzj/gemini-usage-sidebar
// @downloadURL  https://raw.githubusercontent.com/krentzj/gemini-usage-sidebar/main/gemini-usage-sidebar.user.js
// @updateURL    https://raw.githubusercontent.com/krentzj/gemini-usage-sidebar/main/gemini-usage-sidebar.user.js
// @match        https://gemini.google.com/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
  "use strict";

  if (window.__geminiTinyUsageLoaded) return;
  window.__geminiTinyUsageLoaded = true;

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------
  const GQL_PATH = "/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery";
  const DEFAULT_GQL_SIG = "2/5lDNmBrHIZkSoin7wYb4bP/STTnKMgWgTsrorauoKeg=";
  const DEFAULT_GQL_VARS = JSON.stringify({
    includeUsageLimits: true,
    g1Request: {
      entrypoints: [
        "GEMINI_USAGE_SETTINGS_UPGRADE_BANNER",
        "GEMINI_USAGE_SETTINGS_AI_CREDITS_UPSELL_CARD",
        "GEMINI_USAGE_SETTINGS_UPGRADE_AND_CREDITS_BANNER"
      ]
    },
    workspaceRequest: {
      recommendationsForSurfaceRequests: [
        {
          recommendationSurface: {
            rpOnramp: "GEMINI_CHAT_USAGE_LIMITS_UPSELL",
            version: "1"
          },
          maxRecommendationCount: 1
        }
      ]
    }
  });

  const RPC_QUOTA = "qpEbW"; // Fallback: BardFrontendService.CheckGeminiQuota
  const COMPUTE_ACTION = 2;
  const SHORT_WINDOW_MAX_MS = 6 * 60 * 60 * 1000; // >6h reset => weekly window

  const POLL_INTERVAL_MS = 2 * 60 * 1000; // 2 min while visible
  const TICK_INTERVAL_MS = 30 * 1000; // 30s local countdown tick
  const POST_GEN_DELAY_MS = 2500; // refresh shortly after a reply finishes
  const STALE_ON_VISIBLE_MS = 60 * 1000;

  const WIDGET_ID = "gtu-sidebar-usage";
  const STYLE_ID = "gtu-sidebar-usage-style";
  const CACHE_PREFIX = "gtu_usage_cache_v2_u";
  const GQL_URL_KEY = "gtu_gql_query_v1";

  const GQL_RE = /\/graphql\/schemas\/GEMINI_WEB_GRAPHQL\/executeQuery\b/;
  const BATCH_RE = /\/batchexecute\b/;
  const GEN_RE = /\/StreamGenerate\b/;

  // ---------------------------------------------------------------------------
  // Account & URL helpers
  // ---------------------------------------------------------------------------
  function authPrefix() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? m[0] : "";
  }

  function authIndex() {
    const m = location.pathname.match(/^\/u\/(\d+)(?=\/|$)/);
    return m ? Number(m[1]) : 0;
  }

  function usagePageUrl() {
    return authPrefix() + "/usage";
  }

  function buildDefaultGqlUrl() {
    const qs = new URLSearchParams({
      query_signature: DEFAULT_GQL_SIG,
      variables: DEFAULT_GQL_VARS
    });
    return authPrefix() + GQL_PATH + "?" + qs.toString();
  }

  function getSavedGqlQuery() {
    try {
      const raw = localStorage.getItem(GQL_URL_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.sig && parsed.vars) {
        const qs = new URLSearchParams({
          query_signature: parsed.sig,
          variables: parsed.vars
        });
        return authPrefix() + GQL_PATH + "?" + qs.toString();
      }
    } catch (_) {}
    return null;
  }

  function saveGqlQueryFromUrl(u) {
    try {
      const url = new URL(u, location.origin);
      const sig = url.searchParams.get("query_signature");
      const vars = url.searchParams.get("variables");
      if (sig && vars && vars.includes("includeUsageLimits")) {
        localStorage.setItem(GQL_URL_KEY, JSON.stringify({ sig, vars }));
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // GraphQL getUsageInfo parsing (primary: both 5h + weekly pools)
  // ---------------------------------------------------------------------------
  function stripXssi(text) {
    if (typeof text !== "string") return "";
    return text.replace(/^\)\]\}'\s*\n?/, "").trim();
  }

  function parseIsoMs(iso) {
    if (typeof iso !== "string" || !iso) return null;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }

  function findUsagePools(node, out) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) findUsagePools(item, out);
      return;
    }
    if (Array.isArray(node.pools)) {
      for (const p of node.pools) {
        if (p && typeof p === "object" && typeof p.poolType === "string") {
          out.push(p);
        }
      }
    }
    for (const key of Object.keys(node)) {
      if (key === "pools") continue;
      findUsagePools(node[key], out);
    }
  }

  function parseGraphQLUsage(text, now) {
    const cleaned = stripXssi(text);
    if (!cleaned || (cleaned[0] !== "[" && cleaned[0] !== "{")) return null;
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (_) {
      return null;
    }

    const pools = [];
    findUsagePools(parsed, pools);
    if (!pools.length) return null;

    let shortWin = null;
    let weeklyWin = null;

    for (const p of pools) {
      if (typeof p.percentageUsed !== "number" || !Number.isFinite(p.percentageUsed)) continue;
      const pctRaw = p.percentageUsed <= 1.5 ? p.percentageUsed * 100 : p.percentageUsed;
      const resetsAt = parseIsoMs(p.gxu && p.gxu.windowRefreshesAt);
      const expired = resetsAt != null && resetsAt <= now;
      const entry = {
        pct: expired ? 0 : Math.max(0, Math.min(100, pctRaw)),
        resetsAt
      };

      const type = p.poolType.toUpperCase();
      if (type.includes("FIVE_HOURLY") || type.includes("HOURLY") || type.includes("SHORT")) {
        shortWin = entry;
      } else if (type.includes("WEEKLY")) {
        weeklyWin = entry;
      } else if (resetsAt != null) {
        if (resetsAt - now > SHORT_WINDOW_MAX_MS) weeklyWin = weeklyWin || entry;
        else shortWin = shortWin || entry;
      }
    }

    if (!shortWin && !weeklyWin) return null;
    return { short: shortWin, weekly: weeklyWin };
  }

  // ---------------------------------------------------------------------------
  // batchexecute fallback parsing (qpEbW)
  // ---------------------------------------------------------------------------
  function parseBatchEnvelopes(text) {
    const out = [];
    if (typeof text !== "string") return out;
    const lines = text.split("\n");
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith("[")) continue;
      let arr;
      try {
        arr = JSON.parse(s);
      } catch (_) {
        continue;
      }
      if (!Array.isArray(arr)) continue;
      for (const env of arr) {
        if (!Array.isArray(env) || env[0] !== "wrb.fr") continue;
        let data = null;
        if (typeof env[2] === "string") {
          try {
            data = JSON.parse(env[2]);
          } catch (_) {}
        }
        out.push({
          rpc: env[1],
          data,
          error: Array.isArray(env[5]) ? env[5][0] : null
        });
      }
    }
    return out;
  }

  function extractQuotaRows(text) {
    const rows = [];
    let sawQuota = false;
    for (const env of parseBatchEnvelopes(text)) {
      if (env.rpc !== RPC_QUOTA) continue;
      sawQuota = true;
      if (env.error != null) continue;
      if (Array.isArray(env.data) && Array.isArray(env.data[0])) {
        rows.push(...env.data[0]);
      }
    }
    return { sawQuota, rows };
  }

  function toNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function tsToMs(t) {
    if (!Array.isArray(t) || typeof t[0] !== "number") return null;
    return t[0] * 1000 + Math.round((t[1] || 0) / 1e6);
  }

  function parseBatchRow(r) {
    if (!Array.isArray(r)) return null;
    const ctx = Array.isArray(r[0]) ? r[0] : [];
    const action = ctx.length ? toNum(ctx[1]) : COMPUTE_ACTION;
    if (action !== COMPUTE_ACTION) return null;
    const pct = toNum(r[2]);
    if (pct == null) return null;
    return {
      unit: toNum(r[1]),
      pct: Math.max(0, pct),
      resetsAt: tsToMs(r[3])
    };
  }

  function parseBatchWindows(rawRows, now) {
    const parsed = (rawRows || []).map(parseBatchRow).filter(Boolean);
    if (!parsed.length) return null;

    const byKey = new Map();
    for (const r of parsed) {
      const k = r.unit + ":" + (r.resetsAt || 0);
      byKey.set(k, r);
    }

    const list = [...byKey.values()].sort(
      (a, b) => (a.resetsAt || 0) - (b.resetsAt || 0) || (a.unit || 0) - (b.unit || 0)
    );
    let shortWin = null;
    let weeklyWin = null;

    if (list.length >= 2) {
      shortWin = list[0];
      weeklyWin = list[list.length - 1];
    } else {
      const only = list[0];
      const dist = only.resetsAt ? only.resetsAt - now : 0;
      if (dist > SHORT_WINDOW_MAX_MS) weeklyWin = only;
      else shortWin = only;
    }

    const pick = (w) => {
      if (!w) return null;
      const expired = w.resetsAt != null && w.resetsAt <= now;
      return {
        pct: expired ? 0 : w.pct,
        resetsAt: w.resetsAt
      };
    };

    return {
      short: pick(shortWin),
      weekly: pick(weeklyWin)
    };
  }

  // ---------------------------------------------------------------------------
  // Formatting helpers
  // ---------------------------------------------------------------------------
  function formatCountdown(resetsAt, now) {
    if (!resetsAt) return "";
    const diff = resetsAt - now;
    if (diff <= 0) return "now";
    if (diff < 60000) return "<1m";
    const totalMin = Math.round(diff / 60000);
    if (totalMin < 60) return totalMin + "m";
    const totalHours = Math.floor(totalMin / 60);
    const remMin = totalMin % 60;
    if (totalHours < 24) {
      return remMin > 0 ? totalHours + "h" + remMin + "m" : totalHours + "h";
    }
    const days = Math.floor(totalHours / 24);
    const remHours = totalHours % 24;
    return remHours > 0 ? days + "d" + remHours + "h" : days + "d";
  }

  function formatShortClock(resetsAt) {
    if (!resetsAt) return "";
    const d = new Date(resetsAt);
    let h = d.getHours();
    const m = String(d.getMinutes()).padStart(2, "0");
    const suffix = h >= 12 ? "pm" : "am";
    h = h % 12 || 12;
    return h + ":" + m + suffix;
  }

  function formatClock(resetsAt, now) {
    if (!resetsAt) return "";
    const d = new Date(resetsAt);
    const n = new Date(now);
    const sameDay =
      d.getFullYear() === n.getFullYear() &&
      d.getMonth() === n.getMonth() &&
      d.getDate() === n.getDate();
    const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    if (sameDay) return time;
    const date = d.toLocaleDateString([], { month: "short", day: "numeric" });
    return date + " at " + time;
  }

  function formatPct(pct) {
    if (pct == null || !Number.isFinite(pct)) return "--";
    return Math.round(pct) + "%";
  }

  function severityClass(pct) {
    if (pct == null) return "";
    if (pct >= 90) return "gtu-crit";
    if (pct >= 75) return "gtu-warn";
    return "";
  }

  // ---------------------------------------------------------------------------
  // State & cache
  // ---------------------------------------------------------------------------
  const state = {
    short: null,
    weekly: null,
    updatedAt: 0,
    loading: false,
    error: null
  };

  function cacheKey() {
    return CACHE_PREFIX + authIndex();
  }

  function loadCache() {
    try {
      const raw = localStorage.getItem(cacheKey());
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      if (parsed.short) state.short = parsed.short;
      if (parsed.weekly) state.weekly = parsed.weekly;
      if (parsed.updatedAt) state.updatedAt = parsed.updatedAt;
    } catch (_) {}
  }

  function saveCache() {
    try {
      localStorage.setItem(
        cacheKey(),
        JSON.stringify({
          short: state.short,
          weekly: state.weekly,
          updatedAt: state.updatedAt
        })
      );
    } catch (_) {}
  }

  function applyWindows(windows) {
    if (!windows) return false;
    if (windows.short) state.short = windows.short;
    if (windows.weekly) state.weekly = windows.weekly;
    state.updatedAt = Date.now();
    state.error = null;
    saveCache();
    renderWidget();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Network: GraphQL getUsageInfo (primary) + qpEbW fallback + passive sniffing
  // ---------------------------------------------------------------------------
  const nativeFetch = window.fetch.bind(window);
  let reqSeq = Math.floor(Math.random() * 9000) + 1000;
  let inFlight = null;
  let postGenTimer = null;

  function scheduleRefresh(delayMs) {
    clearTimeout(postGenTimer);
    postGenTimer = setTimeout(() => {
      refreshQuota();
    }, delayMs);
  }

  async function fetchViaGraphQL() {
    const candidates = [];
    const saved = getSavedGqlQuery();
    if (saved) candidates.push(saved);
    const def = buildDefaultGqlUrl();
    if (!candidates.includes(def)) candidates.push(def);

    for (const url of candidates) {
      try {
        const res = await nativeFetch(url, {
          method: "GET",
          credentials: "include",
          headers: { "x-same-domain": "1" }
        });
        if (!res.ok) continue;
        const text = await res.text();
        const windows = parseGraphQLUsage(text, Date.now());
        if (windows) return windows;
      } catch (_) {}
    }
    return null;
  }

  async function fetchViaBatchFallback() {
    const W = window.WIZ_global_data;
    const at = W && W.SNlM0e;
    if (!at) return null;
    try {
      const qs = new URLSearchParams({
        rpcids: RPC_QUOTA,
        "source-path": location.pathname.replace(/^\/u\/\d+/, "") || "/app",
        bl: W.cfb2h || "",
        "f.sid": W.FdrFJe || "",
        hl: document.documentElement.lang || "en",
        _reqid: String((reqSeq += 100000)),
        rt: "c"
      });
      const body = new URLSearchParams({
        "f.req": JSON.stringify([[[RPC_QUOTA, "[]", null, "generic"]]]),
        at
      });
      const res = await nativeFetch(authPrefix() + "/_/BardChatUi/data/batchexecute?" + qs.toString(), {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/x-www-form-urlencoded;charset=UTF-8",
          "x-same-domain": "1"
        },
        body
      });
      if (!res.ok) return null;
      const { sawQuota, rows } = extractQuotaRows(await res.text());
      if (sawQuota && rows.length) {
        return parseBatchWindows(rows, Date.now());
      }
    } catch (_) {}
    return null;
  }

  async function refreshQuota() {
    if (inFlight) return inFlight;

    state.loading = true;
    updateLoadingVisual();

    inFlight = (async () => {
      try {
        const gqlWindows = await fetchViaGraphQL();
        if (gqlWindows) return applyWindows(gqlWindows);

        const batchWindows = await fetchViaBatchFallback();
        if (batchWindows) return applyWindows(batchWindows);

        return false;
      } catch (err) {
        state.error = String((err && err.message) || err);
        return false;
      } finally {
        state.loading = false;
        inFlight = null;
        updateLoadingVisual();
        renderWidget();
      }
    })();

    return inFlight;
  }

  function urlOf(input) {
    try {
      return typeof input === "string" ? input : (input && input.url) || String(input);
    } catch (_) {
      return "";
    }
  }

  function isQuotaBatchUrl(u) {
    return BATCH_RE.test(u) && u.indexOf(RPC_QUOTA) !== -1;
  }

  function sniffGraphQL(url, text) {
    try {
      const windows = parseGraphQLUsage(text, Date.now());
      if (windows) {
        saveGqlQueryFromUrl(url);
        applyWindows(windows);
      }
    } catch (_) {}
  }

  function sniffBatch(text) {
    try {
      const { sawQuota, rows } = extractQuotaRows(text);
      if (sawQuota && rows.length) {
        const windows = parseBatchWindows(rows, Date.now());
        if (windows) applyWindows(windows);
      }
    } catch (_) {}
  }

  // Hook fetch
  window.fetch = function (input, init) {
    const u = urlOf(input);
    const p = nativeFetch(input, init);
    if (GQL_RE.test(u)) {
      p.then((res) => res.clone().text()).then((t) => sniffGraphQL(u, t)).catch(() => {});
    } else if (isQuotaBatchUrl(u)) {
      p.then((res) => res.clone().text()).then(sniffBatch).catch(() => {});
    } else if (GEN_RE.test(u)) {
      p.then((res) => res.clone().text())
        .then(() => scheduleRefresh(POST_GEN_DELAY_MS))
        .catch(() => {});
    }
    return p;
  };

  // Hook XHR
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (_method, url) {
    try {
      this.__gtuUrl = String(url || "");
    } catch (_) {}
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const u = this.__gtuUrl || "";
    if (GQL_RE.test(u)) {
      this.addEventListener("load", () => {
        try {
          if (this.responseType === "" || this.responseType === "text") {
            sniffGraphQL(u, this.responseText);
          }
        } catch (_) {}
      });
    } else if (isQuotaBatchUrl(u)) {
      this.addEventListener("load", () => {
        try {
          if (this.responseType === "" || this.responseType === "text") {
            sniffBatch(this.responseText);
          }
        } catch (_) {}
      });
    } else if (GEN_RE.test(u)) {
      this.addEventListener("loadend", () => scheduleRefresh(POST_GEN_DELAY_MS));
    }
    return origSend.apply(this, arguments);
  };

  // ---------------------------------------------------------------------------
  // Styling (Trusted-Types safe: uses textContent only, zero innerHTML)
  // ---------------------------------------------------------------------------
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${WIDGET_ID} {
        display: inline-flex;
        flex-direction: column;
        justify-content: center;
        align-items: flex-start;
        flex: 0 0 auto;
        margin-left: auto;
        margin-right: -4px;
        padding: 1px 2px;
        border-radius: 5px;
        font-family: "Google Sans", "Google Sans Text", Roboto, system-ui, -apple-system, sans-serif;
        font-size: 9.5px;
        line-height: 1.18;
        letter-spacing: -0.01em;
        gap: 1.5px;
        font-variant-numeric: tabular-nums;
        color: #5f6368;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
        text-decoration: none;
        background: transparent;
        transition: background-color 120ms ease, opacity 150ms ease;
        box-sizing: border-box;
      }
      #${WIDGET_ID}:hover {
        background: rgba(60, 64, 67, 0.08);
      }
      #${WIDGET_ID}.gtu-dark {
        color: #9aa0a6;
      }
      #${WIDGET_ID}.gtu-dark:hover {
        background: rgba(232, 234, 237, 0.08);
      }
      #${WIDGET_ID}.gtu-loading {
        opacity: 0.55;
      }
      #${WIDGET_ID}.gtu-fixed {
        position: fixed;
        margin: 0;
        z-index: 990;
        transform: translateY(-50%);
      }
      #${WIDGET_ID} .gtu-line {
        display: flex;
        align-items: flex-start;
        gap: 2.5px;
      }
      #${WIDGET_ID} .gtu-time-stack {
        display: inline-flex;
        flex-direction: column;
        align-items: flex-start;
        line-height: 1.12;
      }
      #${WIDGET_ID} .gtu-cd {
        font-size: inherit;
        opacity: 0.85;
      }
      #${WIDGET_ID} .gtu-bullet {
        opacity: 0.65;
        margin-right: -1px;
      }
      #${WIDGET_ID} .gtu-lbl {
        opacity: 0.85;
      }
      #${WIDGET_ID} .gtu-pct {
        font-weight: 600;
        color: #3c4043;
      }
      #${WIDGET_ID}.gtu-dark .gtu-pct {
        color: #e3e3e3;
      }
      #${WIDGET_ID} .gtu-pct.gtu-warn {
        color: #b06000;
      }
      #${WIDGET_ID}.gtu-dark .gtu-pct.gtu-warn {
        color: #f6ad55;
      }
      #${WIDGET_ID} .gtu-pct.gtu-crit {
        color: #c5221f;
      }
      #${WIDGET_ID}.gtu-dark .gtu-pct.gtu-crit {
        color: #f28b82;
      }
      #${WIDGET_ID} .gtu-sep {
        opacity: 0.5;
      }
      #${WIDGET_ID} .gtu-rst {
        opacity: 0.85;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function isDarkTheme() {
    try {
      if (document.body.classList.contains("dark-theme") || document.documentElement.classList.contains("dark-theme")) {
        return true;
      }
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum < 128;
      }
    } catch (_) {}
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  }

  // ---------------------------------------------------------------------------
  // Sidebar settings cog discovery & mounting
  // ---------------------------------------------------------------------------
  let widgetEl = null;
  let row5h = null;
  let rowWk = null;
  let mountMode = "none"; // "inline" | "fixed" | "none"
  let trackedCog = null;
  let cogResizeObserver = null;

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 12 || r.height < 12) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
  }

  function isBottomLeftSidebarRect(r) {
    return (
      r.left >= 0 &&
      r.right <= Math.min(440, window.innerWidth * 0.6) &&
      r.top >= window.innerHeight * 0.55 &&
      r.bottom <= window.innerHeight + 8
    );
  }

  function findSettingsCog() {
    const selectors = [
      '[data-test-id*="settings" i]',
      'button[aria-label*="Settings" i]',
      'a[aria-label*="Settings" i]',
      '[role="button"][aria-label*="Settings" i]',
      'button[mattooltip*="Settings" i]',
      'button[data-tooltip*="Settings" i]'
    ];

    const candidates = new Set();

    // 1. Direct attribute matches
    for (const sel of selectors) {
      document.querySelectorAll(sel).forEach((el) => {
        const btn = el.closest('button, a, [role="button"]') || el;
        candidates.add(btn);
      });
    }

    // 2. Material icon "settings" / "settings_outlined" inside any button
    document.querySelectorAll("mat-icon, .material-icons, .material-symbols-outlined, .google-symbols").forEach((ic) => {
      const fonticon = (ic.getAttribute("fonticon") || "").toLowerCase();
      const txt = (ic.textContent || "").trim().toLowerCase();
      if (fonticon === "settings" || fonticon === "settings_outlined" || txt === "settings" || txt === "settings_outlined") {
        const btn = ic.closest('button, a, [role="button"]');
        if (btn) candidates.add(btn);
      }
    });

    // Pick the visible candidate in the bottom-left sidebar closest to the bottom
    let best = null;
    let bestScore = -Infinity;
    for (const el of candidates) {
      if (el.id === WIDGET_ID || (widgetEl && widgetEl.contains(el))) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      if (!isBottomLeftSidebarRect(r)) continue;
      const score = r.bottom * 2 + r.right;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    if (best) return best;

    // 3. Structural fallback: rightmost small icon button at the bottom of the left sidebar
    const navRoot = document.querySelector('bard-sidenav, mat-sidenav, [role="navigation"]');
    if (navRoot) {
      navRoot.querySelectorAll('button, a, [role="button"]').forEach((el) => {
        if (el.id === WIDGET_ID || (widgetEl && widgetEl.contains(el))) return;
        if (!isVisible(el)) return;
        const r = el.getBoundingClientRect();
        if (!isBottomLeftSidebarRect(r)) return;
        if (r.width > 56 || r.height > 56) return;
        const score = r.bottom * 2 + r.right;
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      });
    }
    return best;
  }

  function findFooterRowAndSlot(cogBtn) {
    let slot = cogBtn;
    while (slot.parentElement && slot.parentElement !== document.body) {
      const parent = slot.parentElement;
      const pr = parent.getBoundingClientRect();
      // Climb through tight wrappers around the icon button
      if (pr.width <= 90 && pr.height <= 80) {
        slot = parent;
        continue;
      }
      const cs = getComputedStyle(parent);
      const isHorizFlex =
        (cs.display === "flex" || cs.display === "inline-flex") &&
        (cs.flexDirection === "row" || cs.flexDirection === "row-reverse");
      if (isHorizFlex && pr.width >= 160 && pr.height <= 100) {
        return { footerRow: parent, cogSlot: slot };
      }
      break;
    }
    return null;
  }

  function createRowElements(labelText, stackedTime) {
    const line = document.createElement("div");
    line.className = "gtu-line";

    const bullet = document.createElement("span");
    bullet.className = "gtu-bullet";
    bullet.textContent = "\u2022";

    const lbl = document.createElement("span");
    lbl.className = "gtu-lbl";
    lbl.textContent = labelText;

    const pct = document.createElement("span");
    pct.className = "gtu-pct";
    pct.textContent = "--";

    if (stackedTime) {
      const timeStack = document.createElement("span");
      timeStack.className = "gtu-time-stack";

      const rst = document.createElement("span");
      rst.className = "gtu-rst";
      rst.textContent = "--";

      const cd = document.createElement("span");
      cd.className = "gtu-cd";
      cd.textContent = "";

      timeStack.append(rst, cd);
      line.append(bullet, lbl, pct, timeStack);
      return { line, pct, timeStack, rst, cd };
    }

    const rst = document.createElement("span");
    rst.className = "gtu-rst";
    rst.textContent = "--";

    line.append(bullet, lbl, pct, rst);
    return { line, pct, timeStack: null, rst, cd: null };
  }

  function ensureWidgetElement() {
    if (widgetEl) return widgetEl;
    ensureStyles();

    const el = document.createElement("div");
    el.id = WIDGET_ID;
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute("aria-label", "Gemini usage limits");

    row5h = createRowElements("5h", true);
    rowWk = createRowElements("Wk", false);
    el.append(row5h.line, rowWk.line);

    const handleActivate = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.shiftKey || ev.altKey) {
        refreshQuota();
        return;
      }
      const target = usagePageUrl();
      if (location.pathname === target) {
        refreshQuota();
      } else {
        location.assign(target);
      }
    };

    el.addEventListener("click", handleActivate);
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") handleActivate(ev);
    });

    widgetEl = el;
    return el;
  }

  function updateRow(row, win, now) {
    if (!win) {
      row.pct.textContent = "--";
      row.pct.className = "gtu-pct";
      if (row.timeStack) row.timeStack.style.display = "none";
      else row.rst.style.display = "none";
      return;
    }

    const expired = win.resetsAt != null && win.resetsAt <= now;
    const displayPct = expired ? 0 : win.pct;
    row.pct.textContent = formatPct(displayPct);
    const sev = severityClass(displayPct);
    row.pct.className = sev ? "gtu-pct " + sev : "gtu-pct";

    const cd = formatCountdown(win.resetsAt, now);
    if (row.timeStack) {
      const clk = formatShortClock(win.resetsAt);
      if (clk || cd) {
        row.timeStack.style.display = "";
        row.rst.textContent = clk || cd;
        row.cd.textContent = clk && cd ? cd : "";
        row.cd.style.display = clk && cd ? "" : "none";
      } else {
        row.timeStack.style.display = "none";
      }
    } else if (cd) {
      row.rst.style.display = "";
      row.rst.textContent = cd;
    } else {
      row.rst.style.display = "none";
    }
  }

  function buildTooltip(now) {
    const lines = ["Gemini Usage Limits"];
    if (state.short) {
      const cd = formatCountdown(state.short.resetsAt, now);
      const clk = formatClock(state.short.resetsAt, now);
      lines.push(
        `5h window: ${formatPct(state.short.pct)} used` +
          (cd ? ` (resets in ${cd}${clk ? ", " + clk : ""})` : "")
      );
    } else {
      lines.push("5h window: loading...");
    }
    if (state.weekly) {
      const cd = formatCountdown(state.weekly.resetsAt, now);
      const clk = formatClock(state.weekly.resetsAt, now);
      lines.push(
        `Weekly limit: ${formatPct(state.weekly.pct)} used` +
          (cd ? ` (resets in ${cd}${clk ? ", " + clk : ""})` : "")
      );
    } else {
      lines.push("Weekly limit: loading...");
    }
    if (state.updatedAt) {
      const agoSec = Math.max(0, Math.round((now - state.updatedAt) / 1000));
      const agoTxt = agoSec < 60 ? agoSec + "s ago" : Math.round(agoSec / 60) + "m ago";
      lines.push("Updated " + agoTxt + " \u00b7 Click to open Usage limits \u00b7 Shift+Click to refresh");
    } else {
      lines.push("Click to open Usage limits \u00b7 Shift+Click to refresh");
    }
    return lines.join("\n");
  }

  function updateLoadingVisual() {
    if (!widgetEl) return;
    widgetEl.classList.toggle("gtu-loading", state.loading && !state.updatedAt);
  }

  function positionFixedWidget(cogBtn) {
    if (!widgetEl || !cogBtn || !isVisible(cogBtn)) {
      if (widgetEl) widgetEl.style.display = "none";
      return;
    }
    const r = cogBtn.getBoundingClientRect();
    // Hide when sidebar is collapsed to a narrow icon rail
    if (r.left < 115) {
      widgetEl.style.display = "none";
      return;
    }
    widgetEl.style.display = "inline-flex";
    const w = widgetEl.getBoundingClientRect().width || 80;
    const left = Math.max(8, Math.round(r.left - w - 6));
    const top = Math.round(r.top + r.height / 2);
    widgetEl.style.left = left + "px";
    widgetEl.style.top = top + "px";
  }

  function mountWidget() {
    const cogBtn = findSettingsCog();
    if (!cogBtn) {
      if (widgetEl && mountMode === "fixed") widgetEl.style.display = "none";
      return;
    }

    const el = ensureWidgetElement();

    if (trackedCog !== cogBtn) {
      trackedCog = cogBtn;
      if (cogResizeObserver) cogResizeObserver.disconnect();
      if (typeof ResizeObserver === "function") {
        cogResizeObserver = new ResizeObserver(() => {
          if (mountMode === "fixed" && trackedCog) positionFixedWidget(trackedCog);
          else if (trackedCog) mountWidget();
        });
        cogResizeObserver.observe(cogBtn);
        if (cogBtn.parentElement) cogResizeObserver.observe(cogBtn.parentElement);
        const navRoot = cogBtn.closest('bard-sidenav, mat-sidenav, [role="navigation"]');
        if (navRoot) cogResizeObserver.observe(navRoot);
      }
    }

    const cogRect = cogBtn.getBoundingClientRect();

    // Sidebar collapsed to icon rail? Hide cleanly
    if (cogRect.left < 115) {
      el.style.display = "none";
      return;
    }

    const placement = findFooterRowAndSlot(cogBtn);
    if (placement) {
      const { footerRow, cogSlot } = placement;
      el.classList.remove("gtu-fixed");
      el.style.left = "";
      el.style.top = "";
      el.style.display = "inline-flex";

      if (el.parentElement !== footerRow || el.nextElementSibling !== cogSlot) {
        footerRow.insertBefore(el, cogSlot);
      }
      // Trim excess flex gap so the widget sits snugly between the name and settings cog
      const rowGap = parseFloat(getComputedStyle(footerRow).columnGap || getComputedStyle(footerRow).gap);
      if (Number.isFinite(rowGap) && rowGap > 4) {
        footerRow.style.columnGap = "4px";
      }
      mountMode = "inline";

      // Verify inline placement sits snugly left of the cog without overflow
      const elRect = el.getBoundingClientRect();
      const slotRect = cogSlot.getBoundingClientRect();
      const gap = slotRect.left - elRect.right;
      if (gap > 18) {
        cogSlot.style.marginLeft = "0px";
      }

      // If inline causes overflow/clipping, fall back to fixed positioning anchored to cog
      if (footerRow.scrollWidth > footerRow.clientWidth + 6 || elRect.width < 30) {
        el.classList.add("gtu-fixed");
        document.body.appendChild(el);
        mountMode = "fixed";
        positionFixedWidget(cogBtn);
      }
    } else {
      el.classList.add("gtu-fixed");
      if (el.parentElement !== document.body) document.body.appendChild(el);
      mountMode = "fixed";
      positionFixedWidget(cogBtn);
    }
  }

  function renderWidget() {
    if (!document.body) return;
    mountWidget();
    if (!widgetEl) return;

    const now = Date.now();
    widgetEl.classList.toggle("gtu-dark", isDarkTheme());
    updateRow(row5h, state.short, now);
    updateRow(rowWk, state.weekly, now);
    widgetEl.title = buildTooltip(now);

    if (mountMode === "fixed" && trackedCog) {
      positionFixedWidget(trackedCog);
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle & observers
  // ---------------------------------------------------------------------------
  let moTimer = null;
  let lastAuthIndex = authIndex();

  function onDomChange() {
    if (moTimer) return;
    moTimer = setTimeout(() => {
      moTimer = null;
      const curAuth = authIndex();
      if (curAuth !== lastAuthIndex) {
        lastAuthIndex = curAuth;
        state.short = null;
        state.weekly = null;
        state.updatedAt = 0;
        loadCache();
        refreshQuota();
      }
      renderWidget();
    }, 300);
  }

  function start() {
    loadCache();
    renderWidget();

    // Fetch right away if we haven't already sniffed fresh data
    if (Date.now() - state.updatedAt > 10000) {
      refreshQuota();
    }

    const mo = new MutationObserver((muts) => {
      if (widgetEl && muts.every((m) => m.target === widgetEl || widgetEl.contains(m.target))) {
        return;
      }
      onDomChange();
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });

    window.addEventListener("resize", () => renderWidget(), { passive: true });
    document.addEventListener("transitionend", onDomChange, { passive: true });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        renderWidget();
        if (Date.now() - state.updatedAt > STALE_ON_VISIBLE_MS) {
          refreshQuota();
        }
      }
    });

    // Periodic quota poll while tab is visible
    setInterval(() => {
      if (document.visibilityState === "visible") {
        refreshQuota();
      }
    }, POLL_INTERVAL_MS);

    // Local countdown tick; auto-refresh if a window just crossed its reset time
    setInterval(() => {
      const now = Date.now();
      const shortExpired = state.short && state.short.resetsAt && state.short.resetsAt <= now && state.short.pct > 0;
      const wkExpired = state.weekly && state.weekly.resetsAt && state.weekly.resetsAt <= now && state.weekly.pct > 0;
      renderWidget();
      if (shortExpired || wkExpired) {
        refreshQuota();
      }
    }, TICK_INTERVAL_MS);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
