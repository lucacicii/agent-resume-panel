#!/usr/bin/env node
// webview-perf-bench.mjs — synthetic-DOM benchmarks + regression checks for the
// feat/perf-100x webview optimizations. Runs the real media/*.js modules inside
// vm sandboxes with an instrumented DOM and prints quantitative results.
//
//   node scripts/webview-perf-bench.mjs
//
// Exits non-zero if any regression assertion fails.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const mediaDir = path.join(scriptDir, "..", "media");

// ---------------------------------------------------------------------------
// Instrumented fake DOM
// ---------------------------------------------------------------------------

const metrics = {
  createElement: 0,
  appendChild: 0,
  insertBefore: 0,
  listenerAdds: 0,
  innerHTMLSets: 0,
  textContentSets: 0,
  forcedReflow: 0,
  markedParseCalls: 0,
  markedParseChars: 0,
  sanitizeCalls: 0
};
let domDirty = false;
let fakeNow = 10_000; // virtual ms — matches real performance.now() magnitudes
let nextRafId = 1;
const rafQueue = new Map();
const ioInstances = [];
const allElements = new Set();

function resetMetrics() {
  for (const key of Object.keys(metrics)) metrics[key] = 0;
}

const snap = () => ({ ...metrics });
const delta = (a, b) => {
  const out = {};
  for (const key of Object.keys(metrics)) out[key] = b[key] - a[key];
  return out;
};

/** Minimal HTML parser for simple, well-formed markup like `<div class="text"></div>`. */
function parseSimpleHtml(html) {
  const root = new FakeFragment();
  const stack = [root];
  const re = /<\/?([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)+)?\s*>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    const [full, tag, attrStr, text] = m;
    if (text !== undefined) {
      const parent = stack[stack.length - 1];
      const node = new FakeTextNode(text);
      node.parentNode = parent;
      parent.childNodes.push(node);
      continue;
    }
    if (full.startsWith("</")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const el = new FakeElement(tag);
    if (attrStr) {
      const attrRe = /([\w-]+)(?:="([^"]*)")?/g;
      let a;
      while ((a = attrRe.exec(attrStr))) {
        const name = a[1];
        const value = a[2] ?? "";
        if (name === "class") el.className = value;
        else if (name.startsWith("data-")) el.dataset[camelizeData(name.slice(5))] = value;
        else el.setAttribute(name, value);
      }
    }
    const parent = stack[stack.length - 1];
    el.parentNode = parent;
    parent.childNodes.push(el);
    parent.children.push(el);
    allElements.add(el);
    stack.push(el);
  }
  return root;
}

class FakeTextNode {
  nodeType = 3;
  constructor(data) {
    this.data = String(data);
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(v) {
    this.data = String(v);
    domDirty = true;
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  appendData(d) {
    this.data += d;
    domDirty = true;
  }
  remove() {
    const p = this.parentNode;
    if (!p) return;
    const i = p.childNodes.indexOf(this);
    if (i >= 0) p.childNodes.splice(i, 1);
    this.parentNode = null;
  }
}

function camelizeData(name) {
  return name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

class FakeElement {
  static nextId = 0;

  constructor(tagName, id = "") {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.id = id;
    this._className = "";
    this._children = []; // element children
    this._childNodes = []; // element + text children
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.parentNode = null;
    this.parentNode_ = null;
    this.title = "";
    this.type = "";
    this.value = "";
    this.hidden = false;
    this.disabled = false;
    this.scrollTop = 0;
    this.open = false;
    this._isSvg = this.tagName === "SVG";
    this._listeners = new Map();
    this._innerHTML = "";
    allElements.add(this);
  }

  get classList() {
    const el = this;
    return {
      add(...tokens) {
        const set = new Set(el._className.split(/\s+/).filter(Boolean));
        for (const t of tokens) if (t) set.add(t);
        el._className = [...set].join(" ");
      },
      remove(...tokens) {
        const set = new Set(el._className.split(/\s+/).filter(Boolean));
        for (const t of tokens) set.delete(t);
        el._className = [...set].join(" ");
      },
      toggle(token, force) {
        const set = new Set(el._className.split(/\s+/).filter(Boolean));
        const next = force === undefined ? !set.has(token) : Boolean(force);
        if (next) set.add(token);
        else set.delete(token);
        el._className = [...set].join(" ");
        return next;
      },
      contains(token) {
        return el._className.split(/\s+/).includes(token);
      }
    };
  }

  get children() {
    const arr = this._children;
    if (!arr.item) {
      arr.item = (i) => arr[i] ?? null;
    }
    return arr;
  }
  set children(v) {
    this._children = v;
  }
  get childNodes() {
    return this._childNodes;
  }
  set childNodes(v) {
    this._childNodes = v;
  }
  set className(v) {
    this._className = String(v || "");
  }
  get className() {
    return this._className;
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get nextElementSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    const i = siblings.indexOf(this);
    return i >= 0 ? siblings[i + 1] || null : null;
  }

  get scrollHeight() {
    if (domDirty) {
      metrics.forcedReflow++;
      domDirty = false;
    }
    let total = 0;
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        total += child.nodeType === 3 ? Math.ceil(child.data.length / 40) + 1 : 24;
        if (child.nodeType === 1) walk(child);
      }
    };
    walk(this);
    return 600 + total;
  }
  get clientHeight() {
    if (domDirty) {
      metrics.forcedReflow++;
      domDirty = false;
    }
    return 600;
  }
  getBoundingClientRect() {
    if (domDirty) {
      metrics.forcedReflow++;
      domDirty = false;
    }
    return { left: 20, top: 20, right: 180, bottom: 44, width: 160, height: 24 };
  }
  scrollIntoView() {}

  set innerHTML(v) {
    this._innerHTML = String(v || "");
    metrics.innerHTMLSets++;
    domDirty = true;
    for (const c of this.children) {
      c.parentNode = null;
      allElements.delete(c);
    }
    this.children = [];
    this.childNodes = [];
    if (this._innerHTML !== "") {
      if (this._innerHTML.includes("<")) {
        const parsed = parseSimpleHtml(this._innerHTML);
        for (const node of [...parsed.childNodes]) this._insertNode(node, null);
      } else {
        const node = new FakeTextNode(this._innerHTML);
        node.parentNode = this;
        this.childNodes.push(node);
      }
    }
  }
  get innerHTML() {
    return this._innerHTML;
  }

  set textContent(v) {
    metrics.textContentSets++;
    domDirty = true;
    for (const c of this.children) {
      c.parentNode = null;
      allElements.delete(c);
    }
    this.children = [];
    this.childNodes = [];
    const s = String(v ?? "");
    if (s !== "") {
      const node = new FakeTextNode(s);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  get textContent() {
    let out = "";
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType === 3) out += child.data;
        else walk(child);
      }
    };
    walk(this);
    return out;
  }

  _detach(node) {
    if (node.parentNode) {
      const a = node.parentNode.children.indexOf(node);
      if (a >= 0) node.parentNode.children.splice(a, 1);
      const b = node.parentNode.childNodes.indexOf(node);
      if (b >= 0) node.parentNode.childNodes.splice(b, 1);
    }
  }

  _insertNode(node, ref) {
    if (node._isFragment) {
      const kids = [...node.childNodes];
      for (const kid of kids) this.insertBefore(kid, ref);
      node.childNodes = [];
      node.children = [];
      return node;
    }
    this._detach(node);
    domDirty = true;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx < 0) {
      this.childNodes.push(node);
      if (node.nodeType === 1) this.children.push(node);
    } else {
      this.childNodes.splice(idx, 0, node);
      if (node.nodeType === 1) this.children.splice(this.children.indexOf(ref), 0, node);
    }
    node.parentNode = this;
    return node;
  }

  appendChild(child) {
    metrics.appendChild++;
    return this._insertNode(child, null);
  }
  insertBefore(node, ref) {
    metrics.insertBefore++;
    return this._insertNode(node, ref || null);
  }
  replaceChildren(...nodes) {
    for (const c of [...this.children]) {
      c.parentNode = null;
      allElements.delete(c);
    }
    this.children = [];
    this.childNodes = [];
    domDirty = true;
    for (const node of nodes) this.appendChild(node);
  }
  prepend(...nodes) {
    for (const node of [...nodes].reverse()) {
      this.insertBefore(node, this.childNodes[0] || null);
    }
  }
  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }
  remove() {
    this._detach(this);
    this.parentNode = null;
  }

  setAttribute(name, v) {
    this.attributes[name] = String(v);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  setAttributeNS(_ns, name, v) {
    this.attributes[name] = String(v);
  }

  addEventListener(type, fn) {
    metrics.listenerAdds++;
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (arr) {
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    }
  }
  get listenerCount() {
    let n = 0;
    for (const arr of this._listeners.values()) n += arr.length;
    return n;
  }
  listenerCountDeep() {
    let n = this.listenerCount;
    for (const c of this.children) n += c.listenerCountDeep ? c.listenerCountDeep() : 0;
    return n;
  }
  dispatchEvent(type, event = {}) {
    const ev = {
      type,
      target: this,
      currentTarget: this,
      clientX: 40,
      clientY: 40,
      key: "",
      preventDefault() {},
      stopPropagation() {},
      ...event
    };
    for (const fn of this._listeners.get(type) || []) fn(ev);
  }
  click() {
    this.dispatchEvent("click");
  }

  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains && c.contains(node));
  }

  matchesSelector(sel) {
    let tag = null;
    const classes = [];
    const attrs = [];
    const re = /([a-zA-Z][\w-]*|\.[\w-]+|\[[^\]]+\])/g;
    let m;
    let first = true;
    while ((m = re.exec(sel))) {
      const t = m[0];
      if (first && !t.startsWith(".") && !t.startsWith("[")) {
        tag = t.toUpperCase();
      } else if (t.startsWith(".")) {
        classes.push(t.slice(1));
      } else if (t.startsWith("[")) {
        const inner = t.slice(1, -1);
        const eq = inner.indexOf("=");
        if (eq < 0) attrs.push({ key: inner, value: null });
        else
          attrs.push({
            key: inner.slice(0, eq),
            value: inner.slice(eq + 1).replace(/^["']|["']$/g, "")
          });
      }
      first = false;
    }
    if (tag && this.tagName !== tag && !(tag === "SVG" && this._isSvg)) return false;
    for (const c of classes) {
      if (!this.classList.contains(c)) return false;
    }
    for (const a of attrs) {
      const dataKey = a.key.startsWith("data-") ? camelizeData(a.key.slice(5)) : null;
      let v;
      if (a.key === "href") v = this.getAttribute("href");
      else if (dataKey !== null && this.dataset && dataKey in this.dataset) v = this.dataset[dataKey];
      else v = this.getAttribute(a.key);
      if (a.value === null ? v === null || v === undefined : String(v) !== a.value) return false;
    }
    return true;
  }

  querySelectorAll(sel) {
    const out = [];
    const directOnly = sel.startsWith(":scope >");
    const rest = directOnly ? sel.replace(/^:\s*scope\s*>\s*/, "") : sel;
    const visit = (node) => {
      for (const child of node.children) {
        if (child.matchesSelector(rest)) out.push(child);
        if (!directOnly) visit(child);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  closest(sel) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matchesSelector(sel)) return node;
      node = node.parentElement;
    }
    return null;
  }
}

class FakeFragment extends FakeElement {
  constructor() {
    super("#document-fragment");
    this._isFragment = true;
    this.nodeType = 11;
  }
}

class FakeTreeWalker {
  constructor(root) {
    this.nodes = [];
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType === 3) this.nodes.push(child);
        else if (child.nodeType === 1) walk(child);
      }
    };
    walk(root);
    this.i = 0;
  }
  nextNode() {
    return this.i < this.nodes.length ? this.nodes[this.i++] : null;
  }
}

class FakeIntersectionObserver {
  constructor(cb, options) {
    this.cb = cb;
    this.options = options;
    this.observed = [];
    ioInstances.push(this);
  }
  observe(el) {
    this.observed.push(el);
  }
  unobserve(el) {
    this.observed = this.observed.filter((o) => o !== el);
  }
  disconnect() {
    this.observed = [];
  }
  trigger(isIntersecting = true) {
    this.cb(this.observed.map((el) => ({ target: el, isIntersecting })));
  }
}

class FakeMutationObserver {
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

function makeDocument({ autoCreateIds = true } = {}) {
  const byId = new Map();
  const docListeners = new Map();
  const body = new FakeElement("body");
  const doc = {
    hidden: false,
    body,
    documentElement: new FakeElement("html"),
    createElement(tag) {
      metrics.createElement++;
      return new FakeElement(tag);
    },
    createElementNS(_ns, tag) {
      metrics.createElement++;
      return new FakeElement(tag);
    },
    createTextNode(data) {
      return new FakeTextNode(data);
    },
    createDocumentFragment() {
      return new FakeFragment();
    },
    createTreeWalker(root) {
      return new FakeTreeWalker(root);
    },
    createRange() {
      return {
        setStart() {},
        setEnd() {},
        collapse() {},
        startContainer: { parentElement: null },
        endContainer: { parentElement: null }
      };
    },
    getElementById(id) {
      if (!byId.has(id) && autoCreateIds) byId.set(id, new FakeElement("div", id));
      return byId.get(id) || null;
    },
    querySelector(sel) {
      for (const el of byId.values()) {
        const hit = el.querySelector(sel);
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      for (const el of byId.values()) out.push(...el.querySelectorAll(sel));
      return out;
    },
    addEventListener(type, fn) {
      metrics.listenerAdds++;
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchDocumentEvent(type, event = {}) {
      const ev = { type, target: body, preventDefault() {}, stopPropagation() {}, ...event };
      for (const fn of docListeners.get(type) || []) fn(ev);
    },
    _byId: byId
  };
  return doc;
}

function flushFrames(count = 1) {
  for (let i = 0; i < count; i++) {
    fakeNow += 16;
    const entries = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of entries) cb(fakeNow);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeMarked() {
  return {
    setOptions() {},
    parse(text) {
      metrics.markedParseCalls++;
      metrics.markedParseChars += text.length;
      // Simulate the linear-cost front end of a real markdown parser.
      const x = String(text || "")
        .replace(/^#{1,6} .*$/gm, "H")
        .replace(/`{3}[\s\S]*?`{3}/g, "CODE")
        .replace(/[*_]{1,3}[^*_]+[*_]{1,3}/g, "EM")
        .replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1");
      return `<p>${x}</p>`;
    }
  };
}

function makePurify() {
  return {
    addHook() {},
    sanitize(html) {
      metrics.sanitizeCalls++;
      return String(html || "").replace(/on\w+="[^"]*"/g, "");
    }
  };
}

function runModule(file, extraContext = {}) {
  const source = fs.readFileSync(path.join(mediaDir, file), "utf8");
  const context = {
    performance: { now: () => fakeNow },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
    IntersectionObserver: FakeIntersectionObserver,
    MutationObserver: FakeMutationObserver,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_TEXT: 4 },
    CSS: { escape: (s) => String(s), highlights: new Map() },
    Highlight: class Highlight {
      constructor(...ranges) {
        this.ranges = ranges;
      }
    },
    navigator: {},
    marked: makeMarked(),
    DOMPurify: makePurify(),
    ...extraContext
  };
  vm.runInNewContext(source, context, { filename: file });
  return context;
}

const hrms = (ns) => Number(ns / 1_000n) / 1000;
const measure = (fn) => {
  const t0 = process.hrtime.bigint();
  fn();
  return hrms(process.hrtime.bigint() - t0);
};

// ---------------------------------------------------------------------------
// 1. sidebarPanel.js — full rebuild vs key/sig reconciliation on statusPatch
// ---------------------------------------------------------------------------

const results = [];
const failures = [];
function record(name, value, unit, assertion) {
  results.push({ name, value, unit });
  if (assertion !== undefined) {
    try {
      assertion();
      results.push({ name: `  assert: ${name}`, value: "PASS", unit: "" });
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
      results.push({ name: `  assert: ${name}`, value: "FAIL", unit: "" });
    }
  }
}

function runSidebarBench() {
  const doc = makeDocument();
  const posted = [];
  const winListeners = new Map();
  let webState = {};
  const ctx = runModule("sidebarPanel.js", {
    document: doc,
    window: {
      innerWidth: 800,
      innerHeight: 900,
      addEventListener(type, fn) {
        metrics.listenerAdds++;
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      }
    },
    acquireVsCodeApi: () => ({
      getState: () => webState,
      setState: (n) => {
        webState = n;
      },
      postMessage: (m) => posted.push(m)
    }),
    setTimeout,
    clearTimeout,
    Date,
    Set,
    Array,
    Object,
    String,
    Boolean,
    Number
  });
  const send = (data) => {
    for (const fn of winListeners.get("message") || []) fn({ data });
  };

  const uiStrings = {
    tabSessions: "Sessions",
    tabGtd: "GTD",
    tabNotes: "Notes",
    sectionRecent: "Recent Sessions",
    sectionProjects: "Projects",
    filterKindAll: "All",
    filterKindCli: "CLI",
    filterKindAcp: "ACP",
    filterKindAria: "Session type filter",
    currentProjectBadge: "Current",
    moreActions: "More actions",
    resumeSession: "Resume Session"
  };
  const menuConfig = {
    session: { actions: { order: [], mainActions: ["renameSession"] }, labels: {} },
    project: { actions: { order: [], mainActions: [] }, labels: {} },
    handoffCliTargets: [],
    handoffAcpTargets: [],
    sortModes: []
  };
  const mkSession = (i) => ({
    provider: "agy",
    id: `s${i}`,
    projectPath: "/tmp/p",
    label: `Session ${i}`,
    description: "1m",
    tooltip: "",
    hasNote: false,
    canHandoff: true
  });
  const mkState = (sessions, extra = {}) => ({
    type: "state",
    activeTab: "sessions",
    sessionKindFilter: "all",
    uiStrings,
    providerIcons: {},
    currentProjectFilter: { enabled: false, description: "" },
    capabilities: { herdrAvailable: false, codexIdePanelEnabled: false },
    mcpPromo: { visible: false },
    menuConfig,
    sessionsTab: {
      warnings: [],
      sectionOrder: ["recentRoot"],
      recent: { items: sessions, remaining: 0 },
      currentProjects: [],
      favorites: [],
      projects: { items: [], remaining: 0 },
      archived: { projects: [], sessions: [], remaining: 0, totalCount: 0 }
    },
    gtdTab: { warnings: [], buckets: [] },
    notesTab: { filterText: "", hasLibraryRoot: false, libraryNotes: [], projectGroups: [], sessionGroups: [] },
    ...extra
  });

  const tree = doc.getElementById("tree-root");
  const sessions500 = Array.from({ length: 500 }, (_, i) => mkSession(i));
  const rowByKey = () => {
    const m = new Map();
    for (const c of tree.children) {
      if (c.dataset && c.dataset.key) m.set(c.dataset.key, c);
    }
    return m;
  };

  // Render 1 — full build (everything new)
  resetMetrics();
  const t1 = measure(() => send(mkState(sessions500)));
  const d1 = snap();
  const keys1 = rowByKey();
  record("sidebar full build 500 rows: ms", t1, "ms");
  record("sidebar full build: createElement", d1.createElement, "calls");
  record("sidebar full build: appendChild", d1.appendChild, "calls");
  record("sidebar full build: listeners added", d1.listenerAdds, "handlers");
  record("sidebar full build: rows built", keys1.size, "rows", () =>
    assert.ok(keys1.size >= 500, `expected >=500 keyed rows, got ${keys1.size}`)
  );

  // Render 2 — identical state: reconciliation must be a no-op
  resetMetrics();
  const before2 = snap();
  const t2 = measure(() => send(mkState(sessions500)));
  const d2 = delta(before2, snap());
  const keys2 = rowByKey();
  let reused2 = 0;
  for (const [key, el] of keys2) if (keys1.get(key) === el) reused2++;
  record("sidebar identical re-render: ms", t2, "ms");
  record("sidebar identical re-render: createElement", d2.createElement, "calls", () =>
    assert.equal(d2.createElement, 0, "no rows should be rebuilt")
  );
  record("sidebar identical re-render: insertBefore", d2.insertBefore, "calls", () =>
    assert.equal(d2.insertBefore, 0, "no rows should move")
  );
  record("sidebar identical re-render: listeners added", d2.listenerAdds, "handlers", () =>
    assert.equal(d2.listenerAdds, 0, "no listener churn")
  );
  record("sidebar identical re-render: nodes reused", `${reused2}/${keys1.size}`, "nodes", () =>
    assert.equal(reused2, keys1.size, "every row node reused")
  );

  // Render 3 — statusPatch touches 2 of 500 sessions
  const patched = sessions500.map((s, i) =>
    i === 7 || i === 311 ? { ...s, runtimeStatus: { state: "working", detail: "running" } } : s
  );
  resetMetrics();
  const before3 = snap();
  const t3 = measure(() => send({ type: "statusPatch", sessions: [
    { provider: "agy", id: "s7", runtimeStatus: { state: "working", detail: "running" } },
    { provider: "agy", id: "s311", runtimeStatus: { state: "done" } }
  ] }));
  const d3 = delta(before3, snap());
  const keys3 = rowByKey();
  let reused3 = 0;
  for (const [key, el] of keys3) if (keys2.get(key) === el) reused3++;
  record("sidebar statusPatch (2/500): ms", t3, "ms");
  record("sidebar statusPatch: createElement", d3.createElement, "calls", () =>
    assert.ok(d3.createElement > 0 && d3.createElement < 80, `expected small patch rebuild, got ${d3.createElement}`)
  );
  record("sidebar statusPatch: rows reused", `${reused3}/${keys3.size}`, "nodes", () =>
    assert.ok(reused3 >= keys3.size - 3, `expected >= ${keys3.size - 3} reused, got ${reused3}`)
  );

  // Render 4 — state message WITHOUT uiStrings/menuConfig: statics cached, sigs stable
  const noStatics = mkState(patched);
  delete noStatics.uiStrings;
  delete noStatics.menuConfig;
  delete noStatics.providerIcons;
  resetMetrics();
  const before4 = snap();
  const t4 = measure(() => send(noStatics));
  const d4 = delta(before4, snap());
  const keys4 = rowByKey();
  let reused4 = 0;
  for (const [key, el] of keys4) if (keys3.get(key) === el) reused4++;
  const labelEl = keys4.get("sess:recent:agy:s42")?.querySelector(".row-label");
  record("sidebar omitted statics: ms", t4, "ms");
  record("sidebar omitted statics: nodes reused", `${reused4}/${keys4.size}`, "nodes", () =>
    assert.ok(reused4 >= keys4.size - 1, `patched rows only; got ${reused4}`)
  );
  record(
    "sidebar omitted statics: label kept",
    labelEl ? labelEl.textContent : "MISSING",
    "text",
    () => assert.equal(labelEl && labelEl.textContent, "Session 42", "uiStrings/session label survived")
  );

  // Baseline — full rebuild forced via static config change (busts every sig)
  resetMetrics();
  const before5 = snap();
  const t5 = measure(() => send(mkState(patched, { menuConfig: { ...menuConfig, session: { ...menuConfig.session, labels: { renameSession: "Rename!" } } } })));
  const d5 = delta(before5, snap());
  record("sidebar forced full rebuild (config change): ms", t5, "ms");
  record("sidebar forced full rebuild: createElement", d5.createElement, "calls", () =>
    assert.ok(d5.createElement > d3.createElement, "config change must rebuild more than a patch")
  );
  record("sidebar forced full rebuild: listeners re-attached", d5.listenerAdds, "handlers");

  // Regression (#4): multiple Show More rows with IDENTICAL remaining keep distinct keys & handlers across re-renders
  const twoProjects = [
    {
      key: "p1",
      projectPath: "/w/p1",
      displayName: "Proj 1",
      sessionCount: 6,
      favorited: false,
      hasNote: false,
      tooltip: "p1",
      sortMode: "updatedDesc",
      expanded: true,
      sessions: [mkSession(0)],
      remaining: 5
    },
    {
      key: "p2",
      projectPath: "/w/p2",
      displayName: "Proj 2",
      sessionCount: 6,
      favorited: false,
      hasNote: false,
      tooltip: "p2",
      sortMode: "updatedDesc",
      expanded: true,
      sessions: [mkSession(1)],
      remaining: 5
    }
  ];
  const multiShowMoreState = mkState([mkSession(2)], {
    sessionsTab: {
      warnings: [],
      sectionOrder: ["recentRoot", "projectsRoot"],
      recent: { items: [mkSession(2)], remaining: 5 },
      currentProjects: [],
      favorites: [],
      projects: { items: twoProjects, remaining: 5 },
      archived: { projects: [], sessions: [], remaining: 0, totalCount: 0 }
    }
  });
  send(multiShowMoreState);
  // Second render triggers reconciliation reuse path where duplicate keys used to collide.
  send(multiShowMoreState);
  const showMoreRows = tree.children.filter((c) => c.className && c.className.includes("show-more-row"));
  const showMoreKeys = new Set(showMoreRows.map((r) => r.dataset && r.dataset.key));
  posted.length = 0;
  for (const r of showMoreRows) r.click();
  const clickedTargets = posted.filter((m) => m && m.type === "showMore").map((m) => `${m.target}:${m.projectKey || ""}`);
  record("sidebar multiple show-more rows (same remaining): distinct nodes", showMoreRows.length, "rows", () => {
    assert.equal(showMoreRows.length, 4, `expected 4 show-more rows (recent + 2 projects + projects list), got ${showMoreRows.length}`);
    assert.equal(showMoreKeys.size, 4, `expected 4 unique data-keys, got ${[...showMoreKeys].join(",")}`);
    assert.deepEqual(clickedTargets, ["recent:", "projectSessions:p1", "projectSessions:p2", "projects:"]);
  });

  // Regression (#28): capabilities change must bust computeChromeSig so toolbar/banners update
  const chromeBefore = snap();
  send({ ...multiShowMoreState, capabilities: { herdrAvailable: true, codexIdePanelEnabled: true } });
  const chromeDelta = delta(chromeBefore, snap());
  record("sidebar capabilities change: chrome re-rendered", chromeDelta.innerHTMLSets + chromeDelta.createElement, "ops", () => {
    assert.ok(chromeDelta.innerHTMLSets + chromeDelta.createElement > 0, "capabilities change must re-render chrome");
  });

  // Regression: statusPatch with empty sessions:[] must still apply activeStatus & projects updates,
  // and sessions inside sessionsTab.projects.items must also receive statusPatch updates.
  const statusBar = doc.getElementById("active-status-bar");
  send({
    type: "statusPatch",
    sessions: [],
    activeStatus: {
      summary: { needsInput: 1, error: 0, working: 1, done: 0, idle: 0, totalActive: 2, attentionCount: 1 }
    },
    projects: [{ key: "p1", activeState: "working" }]
  });
  const p1RowAfter = tree.children.find((c) => c.dataset && c.dataset.key === "proj:top:p1");
  const p1HasDot = Boolean(p1RowAfter && p1RowAfter.querySelector(".status-dot.working"));
  record("sidebar empty-sessions statusPatch applies activeStatus + projects", p1HasDot ? "applied" : "dropped", "state", () => {
    assert.ok(p1HasDot, "project p1 activeState must update even when patch.sessions is empty");
    assert.ok(statusBar && !statusBar.className.includes("hidden"), "active status bar must update when patch.sessions is empty");
  });
  send({
    type: "statusPatch",
    sessions: [{ provider: "agy", id: "s0", runtimeStatus: { source: "herdr", state: "needs_input", detail: "needs input" } }]
  });
  const p1SessionRow = tree.children.find((c) => c.dataset && c.dataset.key === "sess:top:p1:agy:s0");
  const p1SessionNeedsInput = Boolean(p1SessionRow && p1SessionRow.querySelector(".status-dot.needs_input"));
  record("sidebar statusPatch updates sessions inside projects.items", p1SessionNeedsInput ? "updated" : "stale", "state", () => {
    assert.ok(p1SessionNeedsInput, "session nested under projects.items must receive statusPatch");
  });
}

// ---------------------------------------------------------------------------
// 2. acpChat.js — streaming 50KB in 200 chunks + 1000-message history
// ---------------------------------------------------------------------------

async function runAcpChatBench() {
  const doc = makeDocument();
  const winListeners = new Map();
  let webState = {};
  const ctx = runModule("acpChat.js", {
    document: doc,
    window: {
      innerWidth: 900,
      innerHeight: 900,
      addEventListener(type, fn) {
        metrics.listenerAdds++;
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      }
    },
    acquireVsCodeApi: () => ({
      getState: () => webState,
      setState: (n) => {
        webState = n;
      },
      postMessage: () => {}
    }),
    setTimeout,
    clearTimeout,
    Date,
    Set,
    Array,
    Object,
    String,
    Boolean,
    Number
  });
  const dispatch = (data) => {
    for (const fn of winListeners.get("message") || []) fn({ data });
  };
  const messagesInner = doc.getElementById("messages-inner");

  dispatch({
    type: "init",
    init: {
      chatId: "bench-chat",
      provider: "agy",
      providerLabel: "Antigravity",
      agentIcon: null,
      uiStrings: { copy: "Copy" },
      commands: []
    }
  });

  // ---- Streaming: 200 chunks x 250B = 50KB, one rAF frame per chunk ----
  const CHUNKS = 200;
  const CHUNK = "alpha beta gamma delta epsilon. "; // 32B; 250B ≈ 8 chunks worth below
  const chunkText = CHUNK.repeat(8).slice(0, 250);
  resetMetrics();
  const m0 = snap();
  const tStream = measure(() => {
    let sent = 0;
    for (let i = 0; i < CHUNKS; i++) {
      dispatch({ type: "assistantDelta", id: "turn1", deltaText: chunkText, streaming: true });
      sent += chunkText.length;
      flushFrames(1);
    }
  });
  const dStream = delta(m0, snap());
  const totalBytes = CHUNKS * chunkText.length;

  // Legacy model: full-text ship + full marked.parse + sanitize + innerHTML per frame
  const markedLegacy = makeMarked();
  const purifyLegacy = makePurify();
  resetMetrics();
  const l0 = snap();
  const tLegacy = measure(() => {
    let full = "";
    for (let i = 0; i < CHUNKS; i++) {
      full += chunkText;
      const html = markedLegacy.parse(full);
      purifyLegacy.sanitize(html);
    }
  });
  const dLegacy = delta(l0, snap());

  record("streaming 50KB/200 chunks (new): wall ms (virtual frames)", tStream, "ms");
  record("streaming new: markdown parse calls", dStream.markedParseCalls, "calls", () =>
    assert.ok(dStream.markedParseCalls <= 12, `throttled parse budget blown: ${dStream.markedParseCalls}`)
  );
  record("streaming new: chars parsed", dStream.markedParseChars, "chars", () =>
    assert.ok(dStream.markedParseChars < dLegacy.markedParseChars / 4, "delta path must parse far less than full-reparse path")
  );
  record("streaming legacy model: markdown parse calls", dLegacy.markedParseCalls, "calls");
  record("streaming legacy model: chars parsed", dLegacy.markedParseChars, "chars");
  record("streaming legacy model: wall ms (same synthetic parser)", tLegacy, "ms");
  record(
    "streaming parse-work reduction",
    `${(100 * (1 - dStream.markedParseChars / dLegacy.markedParseChars)).toFixed(0)}% fewer chars parsed (${totalBytes}B payload)`,
    "ratio"
  );

  // ---- assistantDone: full markdown render + enhancement ----
  const fullText = chunkText.repeat(CHUNKS);
  resetMetrics();
  dispatch({ type: "assistantDone", id: "turn1", message: { id: "turn1", role: "assistant", text: fullText, thinking: "", toolCalls: [] }, streaming: false });
  flushFrames(1);
  record("assistantDone: final render parse calls", metrics.markedParseCalls, "calls");
  record("assistantDone: final render chars parsed", metrics.markedParseChars, "chars");

  // ---- History: 1000 messages, windowed first paint + on-demand older chunks ----
  const historyText = "## Heading\n\nSome **markdown** paragraph with `code` and a [link](./src/a.ts) tail. ";
  const messages1k = Array.from({ length: 1000 }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 === 0 ? "user" : "assistant",
    text: historyText,
    thinking: "",
    toolCalls: [],
    timestamp: 1700000000000 + i
  }));
  resetMetrics();
  const h0 = snap();
  const tHistory = measure(() => dispatch({ type: "history", messages: messages1k }));
  const dHistory = delta(h0, snap());
  const firstPaintNodes = messagesInner.children.length;
  record("history 1000 msgs (new): first-paint nodes", firstPaintNodes, "nodes", () =>
    assert.ok(firstPaintNodes <= 90, `first paint should render the window only, got ${firstPaintNodes}`)
  );
  record("history 1000 msgs (new): first-paint markdown parses", dHistory.markedParseCalls, "calls", () =>
    assert.ok(dHistory.markedParseCalls <= 90, "window parse budget blown")
  );
  record("history 1000 msgs (new): first-paint forced reflows", dHistory.forcedReflow, "reads", () =>
    assert.ok(dHistory.forcedReflow <= 6, `layout thrash returned: ${dHistory.forcedReflow}`)
  );
  record("history 1000 msgs (new): first-paint ms", tHistory, "ms");

  // Drain the remaining older messages through the sentinel
  let reflowAtStart = metrics.forcedReflow;
  let guard = 0;
  const drainOlder = async () => {
    while (messagesInner.children.length < 1000 && guard < 40) {
      const io = ioInstances[ioInstances.length - 1];
      if (!io) break;
      io.trigger(true);
      await sleep(5);
      guard++;
    }
  };
  await drainOlder();
  record("history older chunks: final node count", messagesInner.children.length, "nodes", () =>
    assert.ok(messagesInner.children.length >= 1000, "all messages must eventually render")
  );
  record("history older chunks: sentinel-triggered passes", guard, "triggers");
  record("history older chunks: forced reflows during drain", metrics.forcedReflow - reflowAtStart, "reads");
  reflowAtStart = metrics.forcedReflow;

  // Legacy history model: per-message row build + parse + scroll read (old code path costs)
  resetMetrics();
  const lh0 = snap();
  const tLegacyHistory = measure(() => {
    for (const entry of messages1k) {
      metrics.createElement += 3;
      metrics.appendChild += 2;
      const html = ctx.marked.parse(entry.text);
      ctx.DOMPurify.sanitize(html);
      void messagesInner.scrollHeight; // old scrollToBottom per message
    }
  });
  const dLegacyHistory = delta(lh0, snap());
  record("history legacy model: markdown parses", dLegacyHistory.markedParseCalls, "calls");
  record("history legacy model: forced reflows", dLegacyHistory.forcedReflow, "reads");
  record("history legacy model: ms", tLegacyHistory, "ms");
  record(
    "history first-paint parse reduction",
    `${(100 * (1 - dHistory.markedParseCalls / dLegacyHistory.markedParseCalls)).toFixed(0)}% fewer first-paint parse calls`,
    "ratio",
    () => assert.ok(dHistory.markedParseCalls < dLegacyHistory.markedParseCalls / 3, "windowed history must parse far less up front")
  );

  // Regression (#12): same-frame deltaText coalescing + explicit full `text` overwrite (no duplication)
  dispatch({ type: "assistantDelta", id: "m-coal", deltaText: "Hello ", streaming: true });
  dispatch({ type: "assistantDelta", id: "m-coal", deltaText: "world!", streaming: true });
  flushFrames(1);
  const coalRow = messagesInner.children.find((el) => el.dataset && el.dataset.id === "m-coal");
  const coalCard = coalRow ? coalRow.querySelector(".turn-card") : null;
  const coalText1 = coalCard ? coalCard.dataset.rawText : "";
  dispatch({ type: "assistantDelta", id: "m-coal", text: "Rewritten answer", streaming: true });
  flushFrames(1);
  const coalText2 = coalCard ? coalCard.dataset.rawText : "";
  record("acpChat same-frame delta coalescing + text overwrite", `${coalText1} -> ${coalText2}`, "text", () => {
    assert.equal(coalText1, "Hello world!", "two deltas in one rAF must coalesce instead of dropping the first");
    assert.equal(coalText2, "Rewritten answer", "explicit full text overwrite must replace rather than append");
  });
}

// ---------------------------------------------------------------------------
// 3. sessionSearch.js — stale-response drop + card reuse
// ---------------------------------------------------------------------------

function makeSharedWindow(doc, countListeners = true) {
  const winListeners = new Map();
  const win = {
    innerWidth: 900,
    innerHeight: 900,
    addEventListener(type, fn) {
      if (countListeners) metrics.listenerAdds++;
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    }
  };
  return { win, winListeners };
}

function dispatchTo(winListeners, data) {
  for (const fn of winListeners.get("message") || []) fn({ data });
}

async function runSearchBench() {
  const doc = makeDocument();
  let webState = {};
  const { win, winListeners } = makeSharedWindow(doc);
  const postedQueries = [];
  // previewMarkdown.js first: registers window.AgentResumePreviewMarkdown/Find
  runModule("previewMarkdown.js", { document: doc, window: win });
  runModule("sessionSearch.js", {
    document: doc,
    window: win,
    acquireVsCodeApi: () => ({
      getState: () => webState,
      setState: (n) => {
        webState = n;
      },
      postMessage: (m) => {
        if (m && m.type === "queryPage") postedQueries.push(m);
      }
    }),
    setTimeout,
    clearTimeout,
    Date,
    Set,
    Array,
    Object,
    String,
    Boolean,
    Number
  });
  const dispatch = (data) => dispatchTo(winListeners, data);

  dispatch({ type: "init", uiStrings: { showMore: "Show More" }, providerIcons: {} });
  const list = doc.getElementById("col-list-sessions");
  const searchInput = doc.getElementById("search");
  const cards = () => list.querySelectorAll(".result-card");

  const mkItem = (id, title) => ({
    provider: "agy",
    id,
    title,
    summary: "summary text",
    updatedAtLabel: "2m",
    projectName: "proj",
    matchSource: "title"
  });
  const page = (items, requestId, append = false) => ({
    type: "pageResult",
    requestId,
    column: "all",
    append,
    sessions: { items, total: items.length, hasMore: false },
    acp: { items: [], total: 0, hasMore: false },
    notes: { items: [], total: 0, hasMore: false },
    indexedCounts: { sessions: 3, acp: 0, notes: 0 },
    queryTimeMs: 5,
    usingFallback: false
  });

  // Query alpha in flight, then query beta: out-of-order (beta first, then stale alpha) must keep beta!
  searchInput.value = "alpha";
  searchInput.dispatchEvent("input");
  await sleep(160); // debounce 120ms -> request A
  const reqA = postedQueries[postedQueries.length - 1];
  searchInput.value = "beta";
  searchInput.dispatchEvent("input");
  await sleep(160); // request B
  const reqB = postedQueries[postedQueries.length - 1];

  // Deliver B first, then stale A (out of order)
  dispatch(page([mkItem("s1", "beta one"), mkItem("s2", "beta two"), mkItem("s3", "beta three")], reqB.requestId));
  const betaCards = cards();
  record("search current response (out-of-order first): rendered", betaCards.length, "cards", () => {
    assert.equal(betaCards.length, 3, "current response must render even when it arrives before an older slow query");
  });

  dispatch(page([mkItem("s1", "alpha one"), mkItem("s2", "alpha two")], reqA.requestId));
  record("search stale response (out-of-order late): dropped", cards().length, "cards", () => {
    assert.equal(cards().length, 3, "late superseded response must not overwrite newer results");
  });

  // Same query, one item changed: unchanged cards must be reused by identity.
  searchInput.dispatchEvent("input");
  await sleep(160); // re-request same key
  const reqC = postedQueries[postedQueries.length - 1];
  const changedItems = [mkItem("s1", "beta one"), mkItem("s2", "BETA TWO CHANGED"), mkItem("s3", "beta three")];
  dispatch(page(changedItems, reqC.requestId));
  const afterCards = cards();
  let reused = 0;
  const byKeyBefore = new Map(betaCards.map((c) => [c.dataset.rowKey, c]));
  for (const c of afterCards) if (byKeyBefore.get(c.dataset.rowKey) === c) reused++;
  record("search update: cards reused", `${reused}/${afterCards.length}`, "nodes", () =>
    assert.equal(reused, 2, "changed card rebuilt, identical cards reused")
  );
}

// ---------------------------------------------------------------------------
// 4. sessionPreview.js — (message, mode) markdown cache on render-mode toggle
// ---------------------------------------------------------------------------

function runPreviewBench() {
  const doc = makeDocument();
  let webState = {};
  const { win, winListeners } = makeSharedWindow(doc);
  runModule("previewMarkdown.js", { document: doc, window: win });
  const ctx = runModule("sessionPreview.js", {
    document: doc,
    window: win,
    acquireVsCodeApi: () => ({
      getState: () => webState,
      setState: (n) => {
        webState = n;
      },
      postMessage: () => {}
    }),
    setTimeout,
    clearTimeout,
    Date,
    Set,
    Array,
    Object,
    String,
    Boolean,
    Number
  });
  const dispatch = (data) => dispatchTo(winListeners, data);

  const mdText = "## Title\n\nParagraph with **bold**, `code`, and a [file](./src/x.ts) link.\n\n- item one\n- item two\n";
  const messages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: mdText }));

  resetMetrics();
  const p0 = snap();
  const tInit = measure(() =>
    dispatch({
      type: "init",
      provider: "agy",
      sessionId: "s1",
      renderMode: "markdown",
      title: "Bench session",
      messages,
      showResumeWith: true,
      llmConfigured: false
    })
  );
  const dInit = delta(p0, snap());
  const previewMessages = doc.getElementById("preview-messages");
  const blocks = () => previewMessages.querySelectorAll(".preview-message").length;
  record("preview init 30 msgs: markdown parses", dInit.markedParseCalls, "calls", () => {
    assert.equal(dInit.markedParseCalls, 30, "one parse per message on first render");
  });
  record("preview init 30 msgs: blocks rendered", blocks(), "blocks");
  record("preview init 30 msgs: ms", tInit, "ms");

  // Toggle to raw: no markdown parses at all.
  resetMetrics();
  const r0 = snap();
  const tRaw = measure(() => doc.getElementById("preview-mode-raw").click());
  const dRaw = delta(r0, snap());
  record("preview toggle->raw: markdown parses", dRaw.markedParseCalls, "calls", () => {
    assert.equal(dRaw.markedParseCalls, 0, "raw mode must not parse markdown");
  });
  record("preview toggle->raw: ms", tRaw, "ms");

  // Toggle back to markdown: cache hits, zero new parses.
  resetMetrics();
  const m1 = snap();
  const tMd = measure(() => doc.getElementById("preview-mode-markdown").click());
  const dMd = delta(m1, snap());
  record("preview toggle->markdown (cached): markdown parses", dMd.markedParseCalls, "calls", () => {
    assert.equal(dMd.markedParseCalls, 0, "cached HTML must serve the toggle back");
  });
  record("preview toggle->markdown (cached): blocks rendered", blocks(), "blocks", () => {
    assert.equal(blocks(), 30, "all messages re-rendered");
  });
  record("preview toggle->markdown (cached): ms", tMd, "ms");

  // New message objects (fresh init payload): cache misses are expected and bounded.
  const freshMessages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: mdText }));
  resetMetrics();
  dispatch({ type: "init", provider: "agy", sessionId: "s1", renderMode: "markdown", title: "Bench session", messages: freshMessages, showResumeWith: true, llmConfigured: false });
  record("preview fresh objects: cache misses (new parses)", metrics.markedParseCalls, "calls", () => {
    assert.equal(metrics.markedParseCalls, 30, "WeakMap cache is keyed by message identity");
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main() {
  console.log(`webview-perf-bench — node ${process.version}`);
  console.log(`media dir: ${mediaDir}\n`);

  runSidebarBench();
  await runAcpChatBench();
  await runSearchBench();
  runPreviewBench();

  const width = Math.max(...results.map((r) => r.name.length)) + 2;
  console.log("\n=== RESULTS ===");
  for (const r of results) {
    console.log(`${r.name.padEnd(width)} ${String(r.value)}${r.unit ? " " + r.unit : ""}`);
  }

  if (failures.length) {
    console.log(`\n=== FAILURES (${failures.length}) ===`);
    for (const f of failures) console.log(`- ${f}`);
    process.exit(1);
  }
  console.log("\nAll regression assertions passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
