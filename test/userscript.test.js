// Automated test for gemini-usage-sidebar.user.js (runs in Node with a lightweight DOM mock)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const scriptPath = path.join(__dirname, "..", "gemini-usage-sidebar.user.js");
const src = fs.readFileSync(scriptPath, "utf8");

// 1. Ensure Trusted-Types safety (no innerHTML / outerHTML / insertAdjacentHTML)
assert.ok(!/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b/.test(src), "Must not use innerHTML (Trusted Types CSP)");
assert.ok(src.includes("// ==UserScript=="), "Must contain Tampermonkey header");
assert.ok(src.includes("@match        https://gemini.google.com/*"), "Must match gemini.google.com");

// 2. Build a minimal DOM + Browser environment to execute the userscript end-to-end
class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.style = {};
    this._textContent = "";
    this.id = "";
    this.className = "";
    this.title = "";
    this._rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
    this._computed = { display: "block", visibility: "visible", opacity: "1", flexDirection: "row", backgroundColor: "rgb(255, 255, 255)" };
    this.listeners = new Map();
    this.scrollWidth = 260;
    this.clientWidth = 260;
    this.classList = {
      _set: () => new Set(this.className.split(/\s+/).filter(Boolean)),
      add: (c) => { const s = this.classList._set(); s.add(c); this.className = [...s].join(" "); },
      remove: (c) => { const s = this.classList._set(); s.delete(c); this.className = [...s].join(" "); },
      contains: (c) => this.classList._set().has(c),
      toggle: (c, force) => {
        const has = this.classList.contains(c);
        const want = force === undefined ? !has : Boolean(force);
        if (want) this.classList.add(c); else this.classList.remove(c);
      }
    };
  }
  get isConnected() {
    let cur = this;
    while (cur) { if (cur.tagName === "HTML") return true; cur = cur.parentElement; }
    return false;
  }
  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) { this._textContent = String(v); this.children = []; }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
  }
  appendChild(el) {
    if (el.parentElement) el.parentElement.removeChild(el);
    el.parentElement = this;
    this.children.push(el);
    return el;
  }
  append(...els) { els.forEach((e) => this.appendChild(e)); }
  removeChild(el) {
    const i = this.children.indexOf(el);
    if (i >= 0) { this.children.splice(i, 1); el.parentElement = null; }
  }
  insertBefore(el, ref) {
    if (el.parentElement) el.parentElement.removeChild(el);
    const i = this.children.indexOf(ref);
    el.parentElement = this;
    if (i >= 0) this.children.splice(i, 0, el);
    else this.children.push(el);
    return el;
  }
  setAttribute(k, v) { this.attributes.set(k.toLowerCase(), String(v)); }
  getAttribute(k) { return this.attributes.get(k.toLowerCase()) || null; }
  addEventListener(t, fn) { this.listeners.set(t, fn); }
  getBoundingClientRect() { return this._rect; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (matchesSimple(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (matchesSimple(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function matchesSimple(el, sel) {
  return sel.split(",").map((s) => s.trim()).some((part) => {
    if (part === "button") return el.tagName === "BUTTON";
    if (part === "a") return el.tagName === "A";
    if (part === "mat-icon") return el.tagName === "MAT-ICON";
    if (part === "bard-sidenav") return el.tagName === "BARD-SIDENAV";
    if (part === '[role="button"]') return el.getAttribute("role") === "button";
    if (part === '[role="navigation"]') return el.getAttribute("role") === "navigation";
    if (part === '[data-test-id*="settings" i]') return /settings/i.test(el.getAttribute("data-test-id") || "");
    if (part === 'button[aria-label*="Settings" i]') return el.tagName === "BUTTON" && /settings/i.test(el.getAttribute("aria-label") || "");
    return false;
  });
}

// Build Gemini-like sidebar DOM (matching live <GEM-ICON-BUTTON><BUTTON aria-label="Settings">)
const html = new FakeElement("html");
const head = new FakeElement("head");
const body = new FakeElement("body");
html.append(head, body);

const sidenav = new FakeElement("bard-sidenav");
sidenav._rect = { left: 0, right: 268, top: 0, bottom: 900, width: 268, height: 900 };

const footerRow = new FakeElement("div");
footerRow._computed.display = "flex";
footerRow._computed.flexDirection = "row";
footerRow._rect = { left: 0, right: 268, top: 840, bottom: 896, width: 268, height: 56 };

const profile = new FakeElement("div");
profile.textContent = "Jeremy Krentz Pro";
profile._rect = { left: 12, right: 140, top: 848, bottom: 888, width: 128, height: 40 };

const gemIconBtn = new FakeElement("gem-icon-button");
gemIconBtn._computed.display = "flex";
gemIconBtn._rect = { left: 224, right: 260, top: 850, bottom: 886, width: 36, height: 36 };

const cogBtn = new FakeElement("button");
cogBtn.setAttribute("aria-label", "Settings");
cogBtn._rect = { left: 224, right: 260, top: 850, bottom: 886, width: 36, height: 36 };
gemIconBtn.append(cogBtn);

footerRow.append(profile, gemIconBtn);
sidenav.append(footerRow);
body.append(sidenav);

// Mock real Gemini GraphQL executeQuery response (including duplicate if_extra_usage_enabled pools)
const NOW = Date.now();
const shortResetIso = new Date(NOW + (1 * 60 + 45) * 60 * 1000).toISOString();
const weeklyResetIso = new Date(NOW + (4 * 24 + 12) * 60 * 60 * 1000).toISOString();

const gqlResponse = JSON.stringify([
  {
    data: {
      viewer: {
        if_can_see_usage_limits: {
          rpcs: {
            getUsageInfo: {
              subscriptionTier: "TIER1",
              pools: [
                {
                  poolType: "GXU_FIVE_HOURLY",
                  percentageUsed: 1.0,
                  remainingCredits: "0",
                  gxu: { windowRefreshesAt: shortResetIso }
                },
                {
                  poolType: "GXU_WEEKLY",
                  percentageUsed: 0.10734324,
                  remainingCredits: "43190",
                  gxu: { windowRefreshesAt: weeklyResetIso }
                }
              ]
            }
          },
          if_extra_usage_enabled: {
            rpcs: {
              getUsageInfo: {
                pools: [
                  { poolType: "GXU_FIVE_HOURLY", remainingCredits: "0" },
                  { poolType: "GXU_WEEKLY", remainingCredits: "43190" }
                ]
              }
            }
          }
        }
      }
    },
    path: []
  }
]);

let fetchCount = 0;
const storage = new Map();

const sandbox = {
  console,
  URL,
  URLSearchParams,
  setTimeout: (fn) => { sandbox._timers.push(fn); return sandbox._timers.length; },
  clearTimeout: () => {},
  setInterval: () => 1,
  clearInterval: () => {},
  _timers: [],
  Date,
  Math,
  JSON,
  Map,
  Set,
  Array,
  Number,
  String,
  Boolean,
  Object,
  RegExp,
  Promise,
  localStorage: {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v))
  },
  location: { pathname: "/app", origin: "https://gemini.google.com", assign: (u) => { sandbox._navigated = u; } },
  document: {
    readyState: "complete",
    documentElement: html,
    head,
    body,
    visibilityState: "visible",
    createElement: (tag) => {
      const el = new FakeElement(tag);
      el._rect = { left: 144, right: 220, top: 856, bottom: 880, width: 76, height: 24 };
      return el;
    },
    getElementById: (id) => {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const c of n.children) { const r = walk(c); if (r) return r; }
        return null;
      };
      return walk(html);
    },
    querySelectorAll: (sel) => html.querySelectorAll(sel),
    querySelector: (sel) => html.querySelector(sel),
    addEventListener: () => {}
  },
  getComputedStyle: (el) => el._computed,
  MutationObserver: class { observe() {} disconnect() {} },
  ResizeObserver: class { observe() {} disconnect() {} },
  XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
  fetch: async (url, opts) => {
    fetchCount++;
    assert.ok(url.includes("/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery"), "Should call GraphQL executeQuery");
    assert.equal(opts.method, "GET");
    return {
      ok: true,
      status: 200,
      clone() { return this; },
      async text() { return gqlResponse; }
    };
  }
};

sandbox.window = sandbox;
sandbox.window.innerWidth = 1400;
sandbox.window.innerHeight = 900;
sandbox.window.addEventListener = () => {};
sandbox.window.matchMedia = () => ({ matches: false });

vm.runInNewContext(src, sandbox, { filename: "gemini-usage-sidebar.user.js" });

setImmediate(() => {
  setImmediate(() => {
    assert.equal(fetchCount, 1, "Should have performed initial GraphQL usage fetch");

    // Verify widget was mounted right before <gem-icon-button> inside footerRow
    assert.equal(footerRow.children.length, 3, "footerRow should have [profile, widget, gemIconBtn]");
    const widget = footerRow.children[1];
    assert.equal(widget.id, "gtu-sidebar-usage", "Widget should sit immediately before settings cog");
    assert.equal(footerRow.children[2], gemIconBtn, "Settings cog wrapper should remain right after widget");

    const lines = widget.children.map((line) => line.textContent);
    console.log("Rendered lines:", lines);
    console.log("Tooltip:\n" + widget.title);

    const dShort = new Date(shortResetIso);
    const expectedClock = (dShort.getHours() % 12 || 12) + ":" + String(dShort.getMinutes()).padStart(2, "0") + (dShort.getHours() >= 12 ? "pm" : "am");

    const timeStack = widget.children[0].children[3];
    assert.equal(timeStack.className, "gtu-time-stack", "5h time + countdown should be stacked vertically");
    assert.equal(timeStack.children[0].textContent, expectedClock, "Top of 5h stack should show compact reset clock time");
    assert.equal(timeStack.children[1].textContent, "1h45m", "Bottom of 5h stack should show countdown");
    assert.equal(lines[1], "\u2022Wk11%4d12h", "Weekly line should show 11% and 4d12h");

    // Verify severity classes (100% => gtu-crit, 11% => normal)
    const pct5h = widget.children[0].children[2];
    const pctWk = widget.children[1].children[2];
    assert.ok(pct5h.className.includes("gtu-crit"), "100% should get crit class");
    assert.ok(!pctWk.className.includes("gtu-warn") && !pctWk.className.includes("gtu-crit"), "11% should be normal");

    // Verify cache saved
    assert.ok(storage.has("gtu_usage_cache_v2_u0"), "Usage should be cached in localStorage");

    // Verify click navigates to /usage
    const clickFn = widget.listeners.get("click");
    clickFn({ preventDefault() {}, stopPropagation() {}, shiftKey: false, altKey: false });
    assert.equal(sandbox._navigated, "/usage", "Clicking widget should open /usage");

    console.log("ALL TESTS PASSED!");
  });
});
