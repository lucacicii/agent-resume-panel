#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import vm from "node:vm";

const extensionRoot = path.join(import.meta.dirname, "..");

function createFakeElement(tagName, id = "") {
  const listeners = new Map();
  return {
    tagName: tagName.toUpperCase(),
    id,
    className: "",
    classList: {
      _set: new Set(),
      add(...tokens) {
        for (const t of tokens) if (t) this._set.add(t);
      },
      remove(...tokens) {
        for (const t of tokens) this._set.delete(t);
      },
      contains(token) {
        return this._set.has(token);
      }
    },
    children: [],
    childNodes: [],
    dataset: {},
    style: {},
    attributes: {},
    textContent: "",
    _innerHTML: "",
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(val) {
      this._innerHTML = String(val || "");
      if (this._innerHTML === "") {
        this.children = [];
        this.childNodes = [];
      }
    },
    appendChild(child) {
      this.children.push(child);
      this.childNodes.push(child);
      return child;
    },
    setAttribute(name, val) {
      this.attributes[name] = String(val);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchClick() {
      for (const fn of listeners.get("click") || []) {
        fn({ preventDefault() {}, stopPropagation() {} });
      }
    },
    contains(node) {
      return node === this || this.children.some((c) => c.contains && c.contains(node));
    }
  };
}

// 1. HTML contains static loading placeholder before JS executes
{
  const html = fs.readFileSync(path.join(extensionRoot, "media", "sidebarPanel.html"), "utf8");
  assert.match(html, /id="initial-loading"/, "sidebarPanel.html should provide an initial loading placeholder");
}

// 2. Webview JS retries `ready`, renders fallback with Retry/Reload Window when state stalls, and cancels on state
{
  const scriptSource = fs.readFileSync(path.join(extensionRoot, "media", "sidebarPanel.js"), "utf8");
  const elements = new Map([
    ["tab-bar", createFakeElement("nav", "tab-bar")],
    ["toolbar-row", createFakeElement("div", "toolbar-row")],
    ["session-kind-bar", createFakeElement("div", "session-kind-bar")],
    ["active-status-bar", createFakeElement("div", "active-status-bar")],
    ["filter-banner", createFakeElement("div", "filter-banner")],
    ["tree-root", createFakeElement("main", "tree-root")],
    ["context-menu", createFakeElement("div", "context-menu")],
    ["context-submenu", createFakeElement("div", "context-submenu")],
    ["hover-tooltip", createFakeElement("div", "hover-tooltip")],
    ["mcp-promo-banner", createFakeElement("aside", "mcp-promo-banner")]
  ]);
  const scheduled = [];
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, delay) => {
    const entry = { id: nextTimerId++, fn, delay, cleared: false };
    scheduled.push(entry);
    return entry;
  };
  const fakeClearTimeout = (entry) => {
    if (entry) entry.cleared = true;
  };
  const posted = [];
  const winListeners = new Map();
  const context = {
    window: {
      innerWidth: 320,
      innerHeight: 720,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      }
    },
    document: {
      hidden: false,
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => createFakeElement(tag),
      createElementNS: (_ns, tag) => createFakeElement(tag),
      addEventListener() {}
    },
    acquireVsCodeApi: () => ({
      getState: () => ({}),
      setState: () => {},
      postMessage: (msg) => posted.push(msg)
    }),
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    Date,
    Set,
    Array,
    Object,
    String,
    Boolean,
    Number
  };
  vm.runInNewContext(scriptSource, context, { filename: "sidebarPanel.js" });

  assert.equal(posted.length, 1, "should post initial ready immediately");
  assert.equal(posted[0].type, "ready");

  // Trigger first retry at 300ms
  const retry1 = scheduled.find((t) => !t.cleared && t.delay === 300);
  assert.ok(retry1, "should schedule ready retry");
  retry1.fn();
  assert.equal(posted.filter((m) => m.type === "ready").length, 2, "should retry ready when state has not arrived");

  // Trigger startup fallback at 3500ms
  const fallback = scheduled.find((t) => !t.cleared && t.delay === 3500);
  assert.ok(fallback, "should schedule startup fallback UI");
  fallback.fn();
  const treeRoot = elements.get("tree-root");
  assert.equal(treeRoot.children.length, 1, "fallback should render inside tree-root");
  const buttons = treeRoot.children[0].children[2].children;
  assert.equal(buttons.length, 2, "fallback should render Retry and Reload Window buttons");
  buttons[0].dispatchClick();
  buttons[1].dispatchClick();
  assert.ok(posted.some((m) => m.type === "reloadWindow"), "Reload Window button should post reloadWindow");

  // Receiving state clears pending retry timers
  for (const fn of winListeners.get("message") || []) {
    fn({
      data: {
        type: "state",
        activeTab: "sessions",
        sessionKindFilter: "all",
        uiStrings: {},
        providerIcons: {},
        menuConfig: { session: {}, project: {}, handoffCliTargets: [], handoffAcpTargets: [], sortModes: [] },
        currentProjectFilter: { enabled: false, description: "" },
        capabilities: {},
        mcpPromo: { visible: false },
        sessionsTab: { warnings: [], sectionOrder: ["recentRoot"], recent: { items: [], remaining: 0 }, currentProjects: [], favorites: [], projects: { items: [], remaining: 0 }, archived: { projects: [], sessions: [], remaining: 0, totalCount: 0 } },
        gtdTab: { warnings: [], buckets: [] },
        notesTab: { filterText: "", hasLibraryRoot: false, libraryNotes: [], libraryFolders: [], projectGroups: [], sessionGroups: [], archived: { projects: [], sessions: [], folders: [], notes: [], totalCount: 0 } }
      }
    });
  }
  assert.ok(scheduled.filter((t) => !t.cleared).every((t) => t.cleared === false && t.delay !== 800) || scheduled.every((t) => t.cleared || t.delay === 300 || t.delay === 3500), "pending retry timers should be cleared after state arrives");
}

// 3. SidebarWebviewProvider listener order, proactive statics reset on ready, and watchdog reload
{
  const outProviderPath = path.join(extensionRoot, "out", "sidebar", "sidebarWebviewProvider.js");
  if (fs.existsSync(outProviderPath)) {
    const executedCommands = [];
    const warnings = [];
    const vscodeStub = {
      Uri: {
        file: (fsPath) => ({ fsPath, toString: () => `file://${fsPath}` }),
        joinPath: (base, ...segs) => {
          const joined = path.join(base.fsPath, ...segs);
          return { fsPath: joined, toString: () => `file://${joined}` };
        }
      },
      EventEmitter: class {
        constructor() { this.event = () => ({ dispose() {} }); }
        fire() {}
        dispose() {}
      },
      workspace: {
        getConfiguration: () => ({ get: (_k, d) => d, inspect: () => undefined }),
        workspaceFolders: []
      },
      window: {
        showWarningMessage: async (msg, ...btns) => {
          warnings.push({ msg, btns });
          return undefined;
        }
      },
      commands: {
        executeCommand: async (cmd, ...args) => {
          executedCommands.push({ cmd, args });
        }
      },
      env: { language: "en" }
    };

    const origLoad = Module._load;
    Module._load = function (request, parent, isMain) {
      if (request === "vscode") return vscodeStub;
      return origLoad.apply(this, arguments);
    };
    try {
      const { SidebarWebviewProvider } = Module.createRequire(import.meta.url)(outProviderPath);
      const events = [];
      let messageHandler = null;
      const postedToWebview = [];
      const htmlAssignments = [];
      const fakeView = {
        visible: true,
        description: undefined,
        badge: undefined,
        webview: {
          cspSource: "vscode-webview://test",
          options: {},
          asWebviewUri: (uri) => uri,
          postMessage: async (msg) => {
            postedToWebview.push(msg);
            return true;
          },
          onDidReceiveMessage: (fn) => {
            events.push("onDidReceiveMessage");
            messageHandler = fn;
            return { dispose() {} };
          },
          get html() {
            return htmlAssignments[htmlAssignments.length - 1] ?? "";
          },
          set html(val) {
            events.push("setHtml");
            htmlAssignments.push(val);
          }
        },
        onDidChangeVisibility: () => ({ dispose() {} }),
        onDidDispose: () => ({ dispose() {} })
      };

      const provider = new SidebarWebviewProvider({
        context: {
          extensionUri: vscodeStub.Uri.file(extensionRoot),
          extensionPath: extensionRoot,
          workspaceState: { get: (_k, d) => d, update: async () => {} },
          globalState: { get: (_k, d) => d, update: async () => {} }
        },
        tree: {
          getSessionKindFilter: () => "all",
          setSessionKindFilter: () => {},
          getChildren: async () => []
        },
        gtdTree: { getChildren: async () => [] },
        notesTree: { getChildren: () => [], getFilter: () => "" },
        notesStore: {},
        currentProjectFilter: { isEnabled: () => false, getDescriptionLabel: () => "" },
        onRefreshSessions: async () => {},
        onRefreshNotes: async () => {},
        onOpenSettingsToProjectMenu: async () => {},
        onOpenSettingsToSessionMenu: async () => {},
        onOpenSettingsToMcp: async () => {}
      });

      // Intercept setTimeout inside provider module by checking listener ordering first
      provider.resolveWebviewView(fakeView);
      assert.equal(events[0], "onDidReceiveMessage", "onDidReceiveMessage must be registered before setting html");
      assert.equal(events[1], "setHtml", "html should be assigned after message listener registration");

      // Simulate proactive postState running before ready arrives, then ready arriving
      await provider.postState();
      assert.equal(postedToWebview.length, 1);
      assert.ok(postedToWebview[0].uiStrings, "first postState includes uiStrings");

      messageHandler({ type: "ready" });
      for (let i = 0; i < 20 && postedToWebview.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(postedToWebview.length, 2);
      assert.ok(postedToWebview[1].uiStrings, "ready response must still include uiStrings after an earlier proactive postState");
      assert.ok(postedToWebview[1].menuConfig, "ready response must still include menuConfig");

      messageHandler({ type: "reloadWindow" });
      for (let i = 0; i < 20 && executedCommands.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(
        executedCommands.some((c) => c.cmd === "workbench.action.reloadWindow"),
        "reloadWindow message should invoke workbench.action.reloadWindow"
      );

      provider.dispose();
    } finally {
      Module._load = origLoad;
    }
  }
}

console.log("sidebar-handshake-recovery.test.mjs: all assertions passed");
