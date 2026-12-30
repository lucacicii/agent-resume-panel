#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const scriptPath = path.join(import.meta.dirname, "..", "media", "sidebarPanel.js");
const source = fs.readFileSync(scriptPath, "utf8");

function createClassList(el) {
  const set = new Set();
  return {
    add(...tokens) {
      for (const t of tokens) {
        if (t) set.add(t);
      }
      el._className = [...set].join(" ");
    },
    remove(...tokens) {
      for (const t of tokens) set.delete(t);
      el._className = [...set].join(" ");
    },
    toggle(token, force) {
      const next = force === undefined ? !set.has(token) : Boolean(force);
      if (next) set.add(token);
      else set.delete(token);
      el._className = [...set].join(" ");
      return next;
    },
    contains(token) {
      return set.has(token);
    },
    _syncFrom(value) {
      set.clear();
      for (const part of String(value || "").split(/\s+/).filter(Boolean)) {
        set.add(part);
      }
    }
  };
}

function createFakeElement(tagName, id = "") {
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    _className: "",
    children: [],
    childNodes: [],
    dataset: {},
    style: {},
    attributes: {},
    textContent: "",
    _innerHTML: "",
    title: "",
    type: "",
    isConnected: true,
    set className(val) {
      this._className = String(val || "");
      this.classList._syncFrom(this._className);
    },
    get className() {
      return this._className;
    },
    set innerHTML(val) {
      this._innerHTML = String(val || "");
      if (this._innerHTML === "") {
        this.children = [];
        this.childNodes = [];
      }
    },
    get innerHTML() {
      return this._innerHTML;
    },
    appendChild(child) {
      this.children.push(child);
      this.childNodes.push(child);
      child.parentNode = this;
      return child;
    },
    setAttribute(name, val) {
      this.attributes[name] = String(val);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, event = {}) {
      const ev = {
        type,
        target: this,
        clientX: 40,
        clientY: 40,
        preventDefault() {},
        stopPropagation() {},
        ...event
      };
      for (const fn of listeners.get(type) || []) {
        fn(ev);
      }
    },
    getBoundingClientRect() {
      return this._rect || { left: 20, top: 20, right: 200, bottom: 44, width: 180, height: 24 };
    },
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains && c.contains(node));
    },
    querySelectorAll(selector) {
      const classes = selector
        .split(".")
        .map((s) => s.trim())
        .filter(Boolean);
      const matches = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (classes.every((c) => child.classList && child.classList.contains(c))) {
            matches.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return matches;
    }
  };
  el.classList = createClassList(el);
  return el;
}

function createSidebarHarness() {
  const elements = new Map([
    ["long-chat-bar", createFakeElement("button", "long-chat-bar")],
    ["tab-bar", createFakeElement("nav", "tab-bar")],
    ["toolbar-row", createFakeElement("div", "toolbar-row")],
    ["session-kind-bar", createFakeElement("div", "session-kind-bar")],
    ["filter-banner", createFakeElement("div", "filter-banner")],
    ["tree-root", createFakeElement("main", "tree-root")],
    ["context-menu", createFakeElement("div", "context-menu")],
    ["context-submenu", createFakeElement("div", "context-submenu")],
    ["hover-tooltip", createFakeElement("div", "hover-tooltip")],
    ["mcp-promo-banner", createFakeElement("aside", "mcp-promo-banner")],
    ["whats-new-overlay", createFakeElement("div", "whats-new-overlay")],
    ["whats-new-title", createFakeElement("h2", "whats-new-title")],
    ["whats-new-version", createFakeElement("span", "whats-new-version")],
    ["whats-new-close", createFakeElement("button", "whats-new-close")],
    ["whats-new-body", createFakeElement("div", "whats-new-body")],
    ["whats-new-dismiss", createFakeElement("button", "whats-new-dismiss")]
  ]);
  elements.get("context-menu").classList.add("hidden");
  elements.get("context-submenu").classList.add("hidden");
  elements.get("hover-tooltip").classList.add("hidden");
  elements.get("whats-new-overlay").classList.add("hidden");

  const postedMessages = [];
  const docListeners = new Map();
  const winListeners = new Map();
  let webState = {};

  const document = {
    getElementById(id) {
      return elements.get(id) || null;
    },
    createElement(tag) {
      return createFakeElement(tag);
    },
    createElementNS(_ns, tag) {
      return createFakeElement(tag);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  const windowObj = {
    innerWidth: 300,
    innerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchMessage(data) {
      for (const fn of winListeners.get("message") || []) {
        fn({ data });
      }
    }
  };

  const context = {
    window: windowObj,
    document,
    acquireVsCodeApi() {
      return {
        getState: () => webState,
        setState: (next) => {
          webState = next;
        },
        postMessage: (msg) => {
          postedMessages.push(msg);
        }
      };
    },
    setTimeout,
    clearTimeout,
    Date,
    Set,
    Array,
    Object,
    String,
    Boolean,
    Number
  };

  vm.runInNewContext(source, context, { filename: "sidebarPanel.js" });

  return {
    elements,
    postedMessages,
    window: windowObj,
    sendState(state) {
      windowObj.dispatchMessage({ type: "state", ...state });
    }
  };
}

function baseUiStrings() {
  return {
    tabSessions: "Sessions",
    tabGtd: "GTD",
    tabNotes: "Notes",
    filterKindAll: "All",
    filterKindCli: "CLI",
    filterKindAcp: "ACP",
    filterKindAria: "Session type filter",
    newAcpChat: "New ACP Chat",
    newAcpChatWithAgent: "New ACP Chat ({0})",
    currentProjectBadge: "Current",
    sectionRecent: "Recent Sessions",
    sectionFavorites: "Favorite Projects",
    sectionProjects: "Projects",
    renameAcpChat: "Rename ACP Chat",
    resumeSession: "Resume Session",
    openAcpChat: "Open ACP Chat",
    openFolder: "Open Folder",
    unarchiveSession: "Unarchive Session",
    unarchiveProject: "Unarchive Project",
    addFavorite: "Add to Favorites",
    removeFavorite: "Remove from Favorites",
    handoffTo: "Hand Off to Another Agent",
    newSessionSubmenu: "New Session",
    openExternalSubmenu: "Open in / Herdr",
    showMore: "Show More",
    sortProjectSessions: "Sort Project Sessions",
    sortSessions: "Sort Sessions",
    collapseAll: "Collapse All",
    configureSessionMenu: "Customize Session Menu",
    configureProjectMenu: "Customize Project Menu",
    resumeInHerdr: "Resume in Herdr",
    resumeInCodexApp: "Resume in ChatGPT",
    resumeInCodexIdePanel: "Resume in Codex IDE Panel",
    resumeInClaudeCodePanel: "Resume in Claude Code Panel",
    revealInHerdr: "Reveal in Herdr",
    linkHerdr: "Link Herdr Terminal…",
    unlinkHerdr: "Unlink Herdr Terminal"
  };
}

const SESSION_ITEM_ORDER = [
  "copyResumeCommand",
  "openProject",
  "openInGhostty",
  "previewSession",
  "renameSession",
  "archiveSession",
  "autoRenameSession",
  "setGtdStatus",
  "openSessionNote",
  "deleteSessionNote"
];

const SESSION_LABELS = {
  copyResumeCommand: "Copy Resume Command",
  openProject: "Open Folder and Resume",
  openInGhostty: "Open in Ghostty",
  previewSession: "Preview Session",
  renameSession: "Rename Session",
  archiveSession: "Archive Session",
  autoRenameSession: "Auto Rename Session",
  setGtdStatus: "Set GTD Status…",
  openSessionNote: "Open Note…",
  deleteSessionNote: "Delete Notes"
};

const PROJECT_ITEM_ORDER = [
  "openFolder",
  "favorite",
  "setProjectAlias",
  "openProject",
  "openInGhostty",
  "newChatSession",
  "newCodexSession",
  "newClaudeSession",
  "newAgySession",
  "newGrokSession",
  "newOpenCodeSession",
  "newPiSession",
  "newPrimeSession",
  "newOmpSession",
  "newAlmaSession",
  "newCodexAppSession",
  "openProjectNote",
  "deleteProjectNote",
  "archiveProject"
];

const PROJECT_LABELS = {
  favorite: "Add to / Remove from Favorites",
  setProjectAlias: "Set Project Alias…",
  openFolder: "Open Folder",
  openProject: "Open Folder and Resume",
  openInGhostty: "Open in Ghostty",
  newChatSession: "New Chat Session",
  newCodexSession: "New Codex Session",
  newClaudeSession: "New Claude Session",
  newAgySession: "New Antigravity Session",
  newGrokSession: "New Grok Session",
  newOpenCodeSession: "New OpenCode Session",
  newPiSession: "New Pi Session",
  newPrimeSession: "New Prime Agent Session",
  newOmpSession: "New OMP Session",
  newAlmaSession: "New Alma Session",
  newCodexAppSession: "New ChatGPT Session",
  openProjectNote: "Open Project Note…",
  deleteProjectNote: "Delete Project Notes",
  archiveProject: "Archive Project"
};

function makeState({
  sessionMainActions = ["copyResumeCommand", "openProject", "previewSession", "renameSession"],
  projectMainActions = ["openFolder", "newCodexSession", "newClaudeSession"],
  capabilities = { herdrAvailable: false, codexIdePanelEnabled: false },
  recentSessions = [],
  projects = []
} = {}) {
  return {
    activeTab: "sessions",
    sessionKindFilter: "all",
    uiStrings: baseUiStrings(),
    providerIcons: {},
    providerMeta: {
      actionToProvider: {
        newCodexAppSession: "codex",
        newCodexSession: "codex",
        newClaudeSession: "claude",
        newAgySession: "agy",
        newGrokSession: "grok",
        newOpenCodeSession: "opencode",
        newPiSession: "pi",
        newPrimeSession: "prime",
        newOmpSession: "omp",
        newAlmaSession: "alma"
      },
      acpProviders: ["codex", "claude", "agy", "grok", "opencode", "pi", "prime", "omp"],
      sessionActionsByProvider: {
        codex: ["openInCodexApp", "openInCodexIdePanel"],
        claude: ["openInClaudeCodePanel"]
      },
      displayNames: {
        codex: "Codex",
        claude: "Claude",
        agy: "Antigravity",
        grok: "Grok Build",
        opencode: "OpenCode",
        pi: "Pi",
        prime: "Prime Agent",
        omp: "OMP",
        alma: "Alma"
      }
    },
    currentProjectFilter: { enabled: false, description: "" },
    capabilities,
    mcpPromo: { visible: false },
    menuConfig: {
      session: {
        actions: { order: SESSION_ITEM_ORDER, mainActions: sessionMainActions },
        labels: SESSION_LABELS
      },
      project: {
        actions: { order: PROJECT_ITEM_ORDER, mainActions: projectMainActions },
        labels: PROJECT_LABELS
      },
      handoffCliTargets: [
        { provider: "codex", label: "Codex" },
        { provider: "claude", label: "Claude Code" }
      ],
      handoffAcpTargets: [
        { provider: "codex", label: "Codex" },
        { provider: "claude", label: "Claude Code" }
      ],
      sortModes: [
        { mode: "updatedDesc", label: "Updated (Newest First)" },
        { mode: "updatedAsc", label: "Updated (Oldest First)" }
      ]
    },
    sessionsTab: {
      warnings: [],
      sectionOrder: ["recentRoot", "projectsRoot"],
      recent: { items: recentSessions, remaining: 0 },
      currentProjects: [],
      favorites: [],
      projects: { items: projects, remaining: 0 },
      archived: { projects: [], sessions: [], remaining: 0, totalCount: 0 }
    },
    acpTab: { warnings: [], recent: [], projects: [] },
    gtdTab: { warnings: [], buckets: [] },
    notesTab: { filterText: "", hasLibraryRoot: false, libraryNotes: [], projectGroups: [], sessionGroups: [] }
  };
}

function menuButtonLabels(menuEl) {
  return menuEl.children
    .filter((child) => child.classList.contains("menu-item"))
    .map((child) => {
      const labelEl = child.children.find((c) => c.classList.contains("menu-item-label"));
      const hasArrow = child.children.some((c) => c.classList.contains("menu-item-arrow"));
      return { el: child, label: labelEl ? labelEl.textContent : "", hasArrow };
    });
}

// 1. Default session menu folds unchecked actions and Herdr/external items
{
  const h = createSidebarHarness();
  h.sendState(
    makeState({
      recentSessions: [
        {
          provider: "agy",
          id: "s1",
          projectPath: "/tmp/p",
          label: "Session 1",
          description: "1m",
          tooltip: "",
          hasNote: false,
          canHandoff: true
        }
      ]
    })
  );
  const tree = h.elements.get("tree-root");
  const sessionRow = tree.querySelectorAll(".session-row")[0];
  assert.ok(sessionRow, "session row should render");
  sessionRow.dispatchEvent("contextmenu");

  const menu = h.elements.get("context-menu");
  const submenu = h.elements.get("context-submenu");
  const items = menuButtonLabels(menu);
  assert.deepEqual(
    items.map((i) => i.label),
    [
      "Resume Session",
      "Open Folder",
      "Copy Resume Command",
      "Open Folder and Resume",
      "Preview Session",
      "Rename Session",
      "Hand Off to Another Agent",
      "Open in / Herdr",
      "Show More",
      "Sort Project Sessions",
      "Customize Session Menu"
    ]
  );

  const showMoreEntry = items.find((i) => i.label === "Show More");
  assert.ok(showMoreEntry.hasArrow);
  showMoreEntry.el.dispatchEvent("mouseenter");
  assert.ok(showMoreEntry.el.classList.contains("active"), "active parent gets .active");
  assert.equal(submenu.classList.contains("hidden"), false);
  assert.deepEqual(
    menuButtonLabels(submenu).map((i) => i.label),
    [
      "Open in Ghostty",
      "Archive Session",
      "Auto Rename Session",
      "Set GTD Status…",
      "Open Note…",
      "Delete Notes"
    ]
  );
}

// 2. Codex session with Herdr + Codex IDE panel folds all 6 external items into Open in / Herdr
{
  const h = createSidebarHarness();
  h.sendState(
    makeState({
      capabilities: { herdrAvailable: true, codexIdePanelEnabled: true },
      recentSessions: [
        {
          provider: "codex",
          id: "s-codex",
          projectPath: "/tmp/p",
          label: "Codex Session",
          description: "1m",
          tooltip: "",
          hasNote: false,
          canHandoff: true
        }
      ]
    })
  );
  const sessionRow = h.elements.get("tree-root").querySelectorAll(".session-row")[0];
  sessionRow.dispatchEvent("contextmenu");
  const menu = h.elements.get("context-menu");
  const submenu = h.elements.get("context-submenu");
  const items = menuButtonLabels(menu);
  assert.equal(items.length, 11, "top-level stays compact even with herdr + codex capabilities");

  const extEntry = items.find((i) => i.label === "Open in / Herdr");
  extEntry.el.dispatchEvent("mouseenter");
  const subItems = menuButtonLabels(submenu);
  assert.deepEqual(
    subItems.map((i) => i.label),
    [
      "Resume in Herdr",
      "Resume in ChatGPT",
      "Resume in Codex IDE Panel",
      "Reveal in Herdr",
      "Link Herdr Terminal…",
      "Unlink Herdr Terminal"
    ]
  );

  subItems.find((i) => i.label === "Link Herdr Terminal…").el.dispatchEvent("click");
  const linkMsg = h.postedMessages.find((m) => m.action === "linkHerdrTerminal");
  assert.deepEqual(
    { ...linkMsg },
    {
      type: "sessionAction",
      action: "linkHerdrTerminal",
      provider: "codex",
      id: "s-codex"
    }
  );
}

// 3. Archived session promotes Unarchive Session to top-level even if archiveSession is unchecked
{
  const h = createSidebarHarness();
  h.sendState(
    makeState({
      sessionMainActions: ["previewSession"],
      recentSessions: [
        {
          provider: "claude",
          id: "s-arch",
          projectPath: "/tmp/p",
          label: "Archived",
          description: "2d",
          tooltip: "",
          hasNote: false,
          canHandoff: false,
          panelArchived: true
        }
      ]
    })
  );
  const sessionRow = h.elements.get("tree-root").querySelectorAll(".session-row")[0];
  sessionRow.dispatchEvent("contextmenu");
  const items = menuButtonLabels(h.elements.get("context-menu"));
  assert.ok(items.some((i) => i.label === "Unarchive Session"), "Unarchive Session stays accessible at top-level");

  const showMoreEntry = items.find((i) => i.label === "Show More");
  showMoreEntry.el.dispatchEvent("mouseenter");
  const subLabels = menuButtonLabels(h.elements.get("context-submenu")).map((i) => i.label);
  assert.ok(!subLabels.includes("Unarchive Session") && !subLabels.includes("Archive Session"));
}

// 4. Default project menu keeps Open Folder first on hover and top-level menu, folding 11 New Session actions and 7 secondary project actions
{
  const h = createSidebarHarness();
  h.sendState(
    makeState({
      projects: [
        {
          key: "p1",
          projectPath: "/tmp/p1",
          displayName: "p1",
          sessionCount: 3,
          favorited: false,
          hasNote: false,
          tooltip: "",
          sortMode: "updatedDesc",
          expanded: false,
          sessions: [],
          remaining: 0
        }
      ]
    })
  );
  const projectRow = h.elements.get("tree-root").querySelectorAll(".project-row")[0];
  assert.deepEqual(
    projectRow.querySelectorAll(".row-action-btn").map((btn) => btn.dataset.tooltip),
    ["Open Folder", "New Codex Session", "New Claude Session", "New ACP Chat", "More actions"]
  );
  projectRow.dispatchEvent("contextmenu");
  const menu = h.elements.get("context-menu");
  const submenu = h.elements.get("context-submenu");
  const items = menuButtonLabels(menu);
  assert.deepEqual(
    items.map((i) => i.label),
    ["New Session", "Open Folder", "Show More", "Sort Sessions", "Customize Project Menu"]
  );

  items.find((i) => i.label === "New Session").el.dispatchEvent("mouseenter");
  assert.equal(menuButtonLabels(submenu).length, 11, "New Session submenu holds all 11 new session targets");

  items.find((i) => i.label === "Show More").el.dispatchEvent("mouseenter");
  assert.deepEqual(
    menuButtonLabels(submenu).map((i) => i.label),
    [
      "Add to Favorites",
      "Set Project Alias…",
      "Open Folder and Resume",
      "Open in Ghostty",
      "Open Project Note…",
      "Delete Project Notes",
      "Archive Project"
    ]
  );
}

// 5. Custom project mainActions folds unchecked openFolder into Show More and omits it from row hover buttons
{
  const h = createSidebarHarness();
  h.sendState(
    makeState({
      projectMainActions: ["newCodexSession", "favorite", "openProjectNote"],
      projects: [
        {
          key: "p2",
          projectPath: "/tmp/p2",
          displayName: "p2",
          sessionCount: 1,
          favorited: true,
          hasNote: true,
          tooltip: "",
          sortMode: "updatedDesc",
          expanded: false,
          sessions: [],
          remaining: 0
        }
      ]
    })
  );
  const projectRow = h.elements.get("tree-root").querySelectorAll(".project-row")[0];
  assert.deepEqual(
    projectRow.querySelectorAll(".row-action-btn").map((btn) => btn.dataset.tooltip),
    ["New Codex Session", "Remove from Favorites", "Open Project Note…", "New ACP Chat", "More actions"]
  );
  projectRow.dispatchEvent("contextmenu");
  const items = menuButtonLabels(h.elements.get("context-menu"));
  assert.deepEqual(
    items.map((i) => i.label),
    [
      "New Session",
      "Remove from Favorites",
      "Open Project Note…",
      "Show More",
      "Sort Sessions",
      "Customize Project Menu"
    ]
  );

  items.find((i) => i.label === "Show More").el.dispatchEvent("mouseenter");
  assert.deepEqual(
    menuButtonLabels(h.elements.get("context-submenu")).map((i) => i.label),
    [
      "Open Folder",
      "Set Project Alias…",
      "Open Folder and Resume",
      "Open in Ghostty",
      "Delete Project Notes",
      "Archive Project"
    ]
  );
}

// 6. Customizing openFolder onto project mainActions shows it as a hover row action and in top-level menu
{
  const h = createSidebarHarness();
  h.sendState(
    makeState({
      projectMainActions: ["openFolder", "newCodexSession"],
      projects: [
        {
          key: "p3",
          projectPath: "/tmp/p3",
          displayName: "p3",
          sessionCount: 2,
          favorited: false,
          hasNote: false,
          tooltip: "",
          sortMode: "updatedDesc",
          expanded: false,
          sessions: [],
          remaining: 0
        }
      ]
    })
  );
  const projectRow = h.elements.get("tree-root").querySelectorAll(".project-row")[0];
  const rowButtons = projectRow.querySelectorAll(".row-action-btn");
  assert.deepEqual(
    rowButtons.map((btn) => btn.dataset.tooltip),
    ["Open Folder", "New Codex Session", "New ACP Chat", "More actions"]
  );

  rowButtons[0].dispatchEvent("click");
  assert.deepEqual(
    { ...h.postedMessages.find((m) => m.action === "openFolder") },
    {
      type: "projectAction",
      action: "openFolder",
      projectKey: "p3",
      projectPath: "/tmp/p3"
    }
  );

  projectRow.dispatchEvent("contextmenu");
  const items = menuButtonLabels(h.elements.get("context-menu"));
  assert.deepEqual(
    items.map((i) => i.label),
    ["New Session", "Open Folder", "Show More", "Sort Sessions", "Customize Project Menu"]
  );
  items.find((i) => i.label === "Show More").el.dispatchEvent("mouseenter");
  const subLabels = menuButtonLabels(h.elements.get("context-submenu")).map((i) => i.label);
  assert.equal(subLabels.includes("Open Folder"), false);
}

// 7. Archived project keeps Open Folder in top-level context menu
{
  const h = createSidebarHarness();
  const state = makeState({ projectMainActions: ["newCodexSession"] });
  state.sessionsTab.sectionOrder = ["recentRoot", "projectsRoot", "archivedRoot"];
  state.sessionsTab.archived.totalCount = 1;
  state.sessionsTab.archived.projects = [
    {
      key: "p-arch",
      projectPath: "/tmp/p-arch",
      displayName: "p-arch",
      sessionCount: 1,
      favorited: false,
      hasNote: false,
      tooltip: "",
      sortMode: "updatedDesc",
      expanded: false,
      archived: true,
      sessions: [],
      remaining: 0
    }
  ];
  h.sendState(state);
  const archivedSectionRow = h.elements
    .get("tree-root")
    .querySelectorAll(".section-row")
    .find((row) => row.querySelectorAll(".row-label")[0]?.textContent === "Archived");
  assert.ok(archivedSectionRow, "archived section row should render");
  archivedSectionRow.dispatchEvent("click");
  const archivedRow = h.elements.get("tree-root").querySelectorAll(".project-row.archived-row")[0];
  assert.ok(archivedRow, "archived project row should render after expanding section");
  archivedRow.dispatchEvent("contextmenu");
  const items = menuButtonLabels(h.elements.get("context-menu"));
  assert.deepEqual(
    items.map((i) => i.label),
    ["Open Folder", "Unarchive Project", "Open Project Note…", "Sort Sessions", "Customize Project Menu"]
  );
}

// 8. 3-tab layout, session kind filter bar, + ACP toolbar button, and ACP chat menu filtering in Sessions tab
{
  const h = createSidebarHarness();
  const state = makeState({
    recentSessions: [
      {
        provider: "chat",
        acpProvider: "codex",
        id: "acp-1",
        projectPath: "/tmp/acp-proj",
        label: "acp-proj · ACP Chat 1",
        description: "acp · codex · 1m",
        tooltip: "",
        hasNote: false,
        canHandoff: true
      }
    ]
  });
  h.sendState(state);

  const tabLabels = h.elements
    .get("tab-bar")
    .querySelectorAll(".tab-btn")
    .map((btn) => btn.textContent);
  assert.deepEqual(tabLabels, ["Sessions", "GTD", "Notes"], "tab bar should render 3 tabs without ACP tab");

  const longChatBar = h.elements.get("long-chat-bar");
  assert.equal(
    longChatBar.querySelectorAll(".long-chat-bar-title")[0]?.textContent,
    "Long Chat",
    "pinned top bar should render Long Chat entry"
  );
  longChatBar.dispatchEvent("click");
  assert.ok(
    h.postedMessages.some((m) => m.type === "toolbarAction" && m.action === "openLongChat"),
    "clicking pinned Long Chat bar should open Long Chat"
  );

  h.sendState({
    ...state,
    longChatStatus: { working: 2, attention: 1, total: 3 }
  });
  assert.equal(
    longChatBar.querySelectorAll(".long-chat-pill.working")[0]?.children[1]?.textContent,
    "2",
    "pinned top bar should show running worker count"
  );
  assert.equal(
    longChatBar.querySelectorAll(".long-chat-pill.attention")[0]?.textContent,
    "⚠ 1",
    "pinned top bar should show attention worker badge"
  );

  const kindPills = h.elements.get("session-kind-bar").querySelectorAll(".kind-pill");
  assert.deepEqual(
    kindPills.map((btn) => btn.textContent),
    ["All", "CLI", "ACP"],
    "sessions tab should render All / CLI / ACP kind filter pills without Long Chat"
  );
  assert.equal(kindPills[0].attributes["aria-checked"], "true");

  kindPills[2].dispatchEvent("click");
  assert.ok(
    h.postedMessages.some((m) => m.type === "setSessionKindFilter" && m.kind === "acp"),
    "clicking ACP kind pill should post setSessionKindFilter message"
  );

  const toolbarButtons = h.elements.get("toolbar-row").querySelectorAll(".icon-btn");
  assert.equal(
    toolbarButtons.some((btn) => btn.dataset.tooltip === "New Session" || btn.dataset.tooltip === "New ACP Chat"),
    false,
    "Sessions tab toolbar should omit New Session and New ACP Chat buttons"
  );

  const acpRow = h.elements.get("tree-root").querySelectorAll(".session-row")[0];
  assert.ok(acpRow, "ACP chat row should render inside Sessions tab");
  const hoverTitles = acpRow.querySelectorAll(".row-action-btn").map((btn) => btn.dataset.tooltip);
  assert.deepEqual(
    hoverTitles,
    ["Preview Session", "Rename ACP Chat", "More actions"],
    "ACP row hover actions should omit CLI-only actions like Copy Resume Command"
  );

  acpRow.dispatchEvent("contextmenu");
  const menuItems = menuButtonLabels(h.elements.get("context-menu"));
  assert.deepEqual(
    menuItems.map((i) => i.label),
    [
      "Open ACP Chat",
      "Open Folder",
      "Preview Session",
      "Rename ACP Chat",
      "Hand Off to Another Agent",
      "Show More",
      "Sort Project Sessions",
      "Customize Session Menu"
    ],
    "ACP row menu in Sessions tab should omit Open in / Herdr and CLI-only items"
  );

  const handoffBtn = menuItems.find((i) => i.label === "Hand Off to Another Agent").el;
  handoffBtn.dispatchEvent("click");
  const handoffSubItems = menuButtonLabels(h.elements.get("context-submenu"));
  assert.deepEqual(
    handoffSubItems.map((i) => i.label),
    ["Claude Code"],
    "ACP handoff submenu should filter out the current acpProvider"
  );

  const moreBtn = menuItems.find((i) => i.label === "Show More").el;
  moreBtn.dispatchEvent("click");
  const subLabels = menuButtonLabels(h.elements.get("context-submenu")).map((i) => i.label);
  assert.deepEqual(
    subLabels,
    ["Archive Session", "Auto Rename Session", "Set GTD Status…", "Open Note…", "Delete Notes"],
    "ACP Show More submenu should include Auto Rename Session and Set GTD Status"
  );

  // When customized onto mainActions, Auto Rename and Set GTD Status appear on ACP row hover
  state.menuConfig.session.actions.mainActions = ["renameSession", "autoRenameSession", "setGtdStatus"];
  h.sendState(state);
  const customAcpRow = h.elements.get("tree-root").querySelectorAll(".session-row")[0];
  assert.deepEqual(
    customAcpRow.querySelectorAll(".row-action-btn").map((btn) => btn.dataset.tooltip),
    ["Rename ACP Chat", "Auto Rename Session", "Set GTD Status…", "More actions"],
    "ACP row hover actions should include Auto Rename Session and Set GTD Status when configured"
  );
}

// 9. Notes tab renders Collapse All button and collapses expanded folders/projects/sessions on collapseAll
{
  const h = createSidebarHarness();
  const state = makeState();
  state.activeTab = "notes";
  state.notesTab = {
    filterText: "",
    hasLibraryRoot: true,
    libraryFolders: [
      {
        name: "lib-folder",
        relDir: "library/lib-folder",
        archived: false,
        folders: [],
        notes: [{ noteId: "n-lib", filename: "lib.md", subtitle: "1m", tooltip: "" }]
      }
    ],
    libraryNotes: [{ noteId: "n-top", filename: "top.md", subtitle: "1m", tooltip: "" }],
    projectGroups: [
      {
        projectPath: "/tmp/notes-proj",
        displayName: "notes-proj",
        relDir: "projects/notes-proj",
        folders: [
          {
            name: "sub",
            relDir: "projects/notes-proj/sub",
            archived: false,
            folders: [],
            notes: [{ noteId: "n-proj-sub", filename: "sub.md", subtitle: "1m", tooltip: "" }]
          }
        ],
        notes: [{ noteId: "n-proj", filename: "proj.md", subtitle: "1m", tooltip: "" }]
      }
    ],
    sessionGroups: [
      {
        provider: "codex",
        sessionId: "s-note",
        projectPath: "/tmp/notes-proj",
        title: "Session With Note",
        subtitle: "codex",
        relDir: "sessions/codex/s-note",
        folders: [],
        notes: [{ noteId: "n-sess", filename: "sess.md", subtitle: "1m", tooltip: "" }]
      }
    ],
    archived: { projects: [], sessions: [], folders: [], notes: [], totalCount: 0 }
  };
  h.sendState(state);

  const toolbarButtons = h.elements.get("toolbar-row").querySelectorAll(".icon-btn");
  const collapseBtn = toolbarButtons.find((btn) => btn.dataset.tooltip === "Collapse All");
  assert.ok(collapseBtn, "Notes tab toolbar should include Collapse All button");

  const findRowByLabel = (text) =>
    h.elements
      .get("tree-root")
      .querySelectorAll(".tree-row")
      .find((row) => row.querySelectorAll(".row-label")[0]?.textContent === text);

  // Expand library folder, project group, project subfolder, and session group
  findRowByLabel("lib-folder").dispatchEvent("click");
  findRowByLabel("notes-proj").dispatchEvent("click");
  findRowByLabel("sub").dispatchEvent("click");
  findRowByLabel("Session With Note").dispatchEvent("click");
  assert.ok(findRowByLabel("lib.md"), "expanded library folder shows child note");
  assert.ok(findRowByLabel("sub.md"), "expanded project subfolder shows child note");
  assert.ok(findRowByLabel("sess.md"), "expanded session group shows child note");

  collapseBtn.dispatchEvent("click");
  assert.ok(
    h.postedMessages.some((m) => m.type === "collapseAll"),
    "clicking Collapse All in Notes tab posts collapseAll message"
  );

  h.sendState({ ...state, collapseAll: true });
  assert.ok(findRowByLabel("top.md"), "Library root remains open");
  assert.ok(findRowByLabel("lib-folder"), "Library folder remains visible at level 1");
  assert.equal(findRowByLabel("lib.md"), undefined, "Library folder collapses on collapseAll");
  assert.equal(findRowByLabel("proj.md"), undefined, "Project note group collapses on collapseAll");
  assert.equal(findRowByLabel("sub.md"), undefined, "Project subfolder collapses on collapseAll");
  assert.equal(findRowByLabel("sess.md"), undefined, "Session note group collapses on collapseAll");
}

// 10. Project row hover and New Session submenu adapt to sessionKindFilter (cli vs acp)
{
  const proj = {
    key: "p-kind",
    projectPath: "/tmp/p-kind",
    displayName: "p-kind",
    sessionCount: 2,
    favorited: false,
    hasNote: false,
    tooltip: "",
    sortMode: "updatedDesc",
    expanded: false,
    sessions: [],
    remaining: 0
  };

  // CLI mode: excludes New Chat Session from hover and New Session submenu
  const hCli = createSidebarHarness();
  const cliState = makeState({
    projectMainActions: ["openFolder", "newCodexSession", "newChatSession"],
    projects: [proj]
  });
  cliState.sessionKindFilter = "cli";
  hCli.sendState(cliState);
  const cliProjectRow = hCli.elements.get("tree-root").querySelectorAll(".project-row")[0];
  assert.deepEqual(
    cliProjectRow.querySelectorAll(".row-action-btn").map((btn) => btn.dataset.tooltip),
    ["Open Folder", "New Codex Session", "More actions"],
    "CLI mode hides newChatSession from project hover"
  );
  cliProjectRow.dispatchEvent("contextmenu");
  const cliMenuItems = menuButtonLabels(hCli.elements.get("context-menu"));
  cliMenuItems.find((i) => i.label === "New Session").el.dispatchEvent("mouseenter");
  const cliNewSessionLabels = menuButtonLabels(hCli.elements.get("context-submenu")).map((i) => i.label);
  assert.equal(cliNewSessionLabels.includes("New Chat Session"), false);
  assert.equal(cliNewSessionLabels.includes("New Codex Session"), true);

  // ACP mode: maps ACP-capable CLI actions to direct New ACP Chat (<Agent>) buttons and omits Alma/ChatGPT
  const hAcp = createSidebarHarness();
  const acpState = makeState({
    projectMainActions: ["openFolder", "newCodexSession", "newClaudeSession", "newAlmaSession"],
    projects: [proj]
  });
  acpState.sessionKindFilter = "acp";
  hAcp.sendState(acpState);
  const acpProjectRow = hAcp.elements.get("tree-root").querySelectorAll(".project-row")[0];
  const acpHoverBtns = acpProjectRow.querySelectorAll(".row-action-btn");
  assert.deepEqual(
    acpHoverBtns.map((btn) => btn.dataset.tooltip),
    ["Open Folder", "New ACP Chat (Codex)", "New ACP Chat (Claude)", "More actions"],
    "ACP mode maps Codex/Claude hover buttons to direct ACP chat and omits Alma"
  );
  acpHoverBtns[1].dispatchEvent("click");
  assert.deepEqual(
    { ...hAcp.postedMessages.find((m) => m.action === "newChatSession") },
    {
      type: "projectAction",
      action: "newChatSession",
      acpProvider: "codex",
      projectKey: "p-kind",
      projectPath: "/tmp/p-kind"
    }
  );

  acpProjectRow.dispatchEvent("contextmenu");
  const acpMenuItems = menuButtonLabels(hAcp.elements.get("context-menu"));
  acpMenuItems.find((i) => i.label === "New Session").el.dispatchEvent("mouseenter");
  const acpNewSessionLabels = menuButtonLabels(hAcp.elements.get("context-submenu")).map((i) => i.label);
  assert.deepEqual(
    acpNewSessionLabels,
    [
      "New Chat Session",
      "New ACP Chat (Codex)",
      "New ACP Chat (Claude)",
      "New ACP Chat (Antigravity)",
      "New ACP Chat (Grok Build)",
      "New ACP Chat (OpenCode)",
      "New ACP Chat (Pi)",
      "New ACP Chat (Prime Agent)",
      "New ACP Chat (OMP)"
    ],
    "ACP mode New Session submenu lists generic New Chat Session plus the 8 ACP-capable agents"
  );

  // ACP mode fallback: if mainActions has no ACP-capable items, shows fallback New ACP Chat icon
  const hAcpFallback = createSidebarHarness();
  const acpFallbackState = makeState({
    projectMainActions: ["openFolder"],
    projects: [proj]
  });
  acpFallbackState.sessionKindFilter = "acp";
  hAcpFallback.sendState(acpFallbackState);
  const fallbackRow = hAcpFallback.elements.get("tree-root").querySelectorAll(".project-row")[0];
  assert.deepEqual(
    fallbackRow.querySelectorAll(".row-action-btn").map((btn) => btn.dataset.tooltip),
    ["Open Folder", "New ACP Chat", "More actions"],
    "ACP mode appends fallback New ACP Chat button when no ACP-capable agent is in mainActions"
  );
  // 11. Current Project section renders above Favorite Projects and supports hover/expanded sessions
  const hCur = createSidebarHarness();
  const curState = makeState({
    projects: [
      {
        key: "p-other",
        projectPath: "/tmp/p-other",
        displayName: "p-other",
        sessionCount: 1,
        favorited: false,
        hasNote: false,
        tooltip: "",
        sortMode: "updatedDesc",
        expanded: false,
        sessions: [],
        remaining: 0
      }
    ]
  });
  curState.sessionsTab.sectionOrder = ["recentRoot", "currentProjectRoot", "favoritesRoot", "projectsRoot"];
  curState.sessionsTab.currentProjects = [
    {
      key: "current:p-cur",
      projectPath: "/tmp/p-cur",
      displayName: "p-cur",
      sessionCount: 1,
      favorited: false,
      hasNote: false,
      tooltip: "",
      sortMode: "updatedDesc",
      expanded: true,
      childProjects: [
        {
          key: "current:p-sub",
          projectPath: "/tmp/p-cur/sub-repo",
          displayName: "sub-repo",
          sessionCount: 1,
          favorited: false,
          hasNote: false,
          tooltip: "",
          sortMode: "updatedDesc",
          expanded: true,
          sessions: [
            {
              provider: "codex",
              id: "sub-s1",
              projectPath: "/tmp/p-cur/sub-repo",
              label: "Sub Repo Session",
              description: "1m",
              tooltip: "",
              hasNote: false,
              canHandoff: true
            }
          ],
          remaining: 0
        }
      ],
      sessions: [
        {
          provider: "claude",
          id: "root-s1",
          projectPath: "/tmp/p-cur",
          label: "Root Session",
          description: "2m",
          tooltip: "",
          hasNote: false,
          canHandoff: true
        }
      ],
      remaining: 0
    }
  ];
  hCur.sendState(curState);
  const treeRows = hCur.elements.get("tree-root").querySelectorAll(".tree-row");
  const sectionRows = hCur.elements.get("tree-root").querySelectorAll(".section-row");
  const sectionTitles = sectionRows.map((row) => row.querySelectorAll(".row-label")[0]?.textContent);
  assert.deepEqual(
    sectionTitles,
    ["Recent Sessions", "Favorite Projects", "Projects"],
    "Current Project does not render a collapsible section header"
  );

  const curProjRow = treeRows.find((row) => row.querySelectorAll(".row-label")[0]?.textContent === "p-cur");
  const subProjRow = treeRows.find((row) => row.querySelectorAll(".row-label")[0]?.textContent === "sub-repo");
  const subSessRow = treeRows.find((row) => row.querySelectorAll(".row-label")[0]?.textContent === "Sub Repo Session");
  const rootSessRow = treeRows.find((row) => row.querySelectorAll(".row-label")[0]?.textContent === "Root Session");
  assert.ok(curProjRow && subProjRow && subSessRow && rootSessRow, "nested project and session rows should render");
  assert.equal(curProjRow.style.paddingLeft, "8px", "level-0 current workspace root indentation");
  assert.equal(subProjRow.style.paddingLeft, "22px", "level-1 child project indentation");
  assert.equal(rootSessRow.style.paddingLeft, "22px", "level-1 root session indentation");
  assert.equal(subSessRow.style.paddingLeft, "36px", "level-2 child session indentation");
  assert.equal(
    curProjRow.querySelectorAll(".current-badge")[0]?.textContent,
    "Current",
    "current workspace root displays Current pill badge"
  );
  assert.equal(
    subProjRow.querySelectorAll(".current-badge").length,
    0,
    "nested child project does not repeat Current badge"
  );
  const favHeaderRow = sectionRows.find((row) => row.querySelectorAll(".row-label")[0]?.textContent === "Favorite Projects");
  assert.ok(
    treeRows.indexOf(curProjRow) < treeRows.indexOf(favHeaderRow),
    "current project row renders directly above Favorite Projects"
  );
  assert.ok(
    treeRows.indexOf(subProjRow) < treeRows.indexOf(rootSessRow),
    "nested child projects render before parent's direct sessions"
  );
  assert.deepEqual(
    curProjRow.querySelectorAll(".row-action-btn").map((btn) => btn.dataset.tooltip),
    ["Open Folder", "New Codex Session", "New Claude Session", "New ACP Chat", "More actions"]
  );
}

// 11. A submenu opens beside its parent menu, never on top of it: in a panel too
// narrow for either side the submenu narrows to fit and the parent never moves
// (moving the anchor makes the pointer leave and re-enter it, so both flicker).
{
  const h = createSidebarHarness();
  const menu = h.elements.get("context-menu");
  const submenu = h.elements.get("context-submenu");
  h.window.innerWidth = 418;
  h.window.innerHeight = 800;
  menu._rect = { left: 125, top: 60, right: 313, bottom: 340, width: 188, height: 280 };
  submenu._rect = { left: 0, top: 0, right: 170, bottom: 250, width: 170, height: 250 };
  h.sendState(
    makeState({
      projects: [
        {
          key: "p1",
          projectPath: "/tmp/p1",
          displayName: "p1",
          sessionCount: 1,
          favorited: false,
          hasNote: false,
          tooltip: "",
          sortMode: "updatedDesc",
          expanded: false,
          sessions: [],
          remaining: 0
        }
      ]
    })
  );
  const projectRow = h.elements.get("tree-root").querySelectorAll(".project-row")[0];
  projectRow.dispatchEvent("contextmenu", { clientX: 125, clientY: 60 });

  const items = menuButtonLabels(menu);
  items.forEach((item, index) => {
    const top = 64 + index * 24;
    item.el._rect = { left: 125, top, right: 313, bottom: top + 22, width: 188, height: 22 };
  });
  const showMoreEntry = items.find((i) => i.label === "Show More");
  showMoreEntry.el.dispatchEvent("mouseenter");

  const parentLeft = parseFloat(menu.style.left);
  const subLeft = parseFloat(submenu.style.left);
  const subWidth = parseFloat(submenu.style.maxWidth);
  assert.equal(parentLeft, 125, "parent menu never moves in a narrow panel");
  assert.equal(subWidth, 119, "submenu narrows to the roomier side");
  assert.equal(submenu.style.minWidth, "119px", "narrowed submenu keeps its measured width");
  assert.equal(subLeft, 4, "narrowed submenu opens to the left of the parent menu");
  assert.ok(
    subLeft + subWidth <= parentLeft - 2,
    `submenu (${subLeft}..${subLeft + subWidth}) must not cover the parent menu (${parentLeft}..${parentLeft + 188})`
  );
  assert.ok(subLeft + subWidth <= h.window.innerWidth - 4, "submenu stays inside the viewport");

  // Hovering a plain item hides the submenu, and re-hovering the parent entry
  // reproduces the same geometry: no drift, no pointer-leave oscillation.
  items.find((i) => i.label === "Open Folder").el.dispatchEvent("mouseenter");
  assert.ok(submenu.classList.contains("hidden"), "submenu is hidden when a plain item is hovered");
  assert.equal(parseFloat(menu.style.left), 125, "parent menu stays put once the submenu closes");
  showMoreEntry.el.dispatchEvent("mouseenter");
  assert.equal(parseFloat(submenu.style.left), subLeft, "submenu reopens at the same place");
  assert.equal(parseFloat(submenu.style.maxWidth), subWidth, "submenu reopens at the same width");
  assert.equal(parseFloat(menu.style.left), 125, "parent menu stays put across submenu opens");
}

// 12. Wide panel: the submenu flips to the left of the parent menu instead of
// dragging the parent menu around.
{
  const h = createSidebarHarness();
  const menu = h.elements.get("context-menu");
  const submenu = h.elements.get("context-submenu");
  h.window.innerWidth = 600;
  h.window.innerHeight = 800;
  menu._rect = { left: 408, top: 60, right: 596, bottom: 340, width: 188, height: 280 };
  submenu._rect = { left: 0, top: 0, right: 170, bottom: 250, width: 170, height: 250 };
  h.sendState(
    makeState({
      projects: [
        {
          key: "p1",
          projectPath: "/tmp/p1",
          displayName: "p1",
          sessionCount: 1,
          favorited: false,
          hasNote: false,
          tooltip: "",
          sortMode: "updatedDesc",
          expanded: false,
          sessions: [],
          remaining: 0
        }
      ]
    })
  );
  const projectRow = h.elements.get("tree-root").querySelectorAll(".project-row")[0];
  projectRow.dispatchEvent("contextmenu", { clientX: 408, clientY: 60 });
  const items = menuButtonLabels(menu);
  items.forEach((item, index) => {
    const top = 64 + index * 24;
    item.el._rect = { left: 408, top, right: 596, bottom: top + 22, width: 188, height: 22 };
  });
  items.find((i) => i.label === "Show More").el.dispatchEvent("mouseenter");

  assert.equal(parseFloat(menu.style.left), 408, "parent menu stays put when the submenu can flip left");
  const subLeft = parseFloat(submenu.style.left);
  assert.equal(subLeft, 408 - 170 - 2, "submenu sits just left of the parent menu");
  assert.ok(subLeft >= 4, "flipped submenu stays inside the viewport");
  assert.equal(submenu.style.maxWidth, "", "flipped submenu keeps its natural width");
}

// 13. Projects section renders nested child projects like Current Project
{
  const h = createSidebarHarness();
  const state = makeState();
  state.sessionsTab.sectionOrder = ["projectsRoot"];
  state.sessionsTab.projects.items = [
    {
      key: "proj-parent",
      projectPath: "/tmp/proj-parent",
      displayName: "proj-parent",
      sessionCount: 0,
      favorited: false,
      hasNote: false,
      tooltip: "",
      sortMode: "updatedDesc",
      expanded: true,
      childProjects: [
        {
          key: "proj-child",
          projectPath: "/tmp/proj-parent/child",
          displayName: "proj-child",
          sessionCount: 1,
          favorited: false,
          hasNote: false,
          tooltip: "",
          sortMode: "updatedDesc",
          expanded: true,
          sessions: [
            {
              provider: "codex",
              id: "proj-child-s1",
              projectPath: "/tmp/proj-parent/child",
              label: "Project Child Session",
              description: "1m",
              tooltip: "",
              hasNote: false,
              canHandoff: true
            }
          ],
          remaining: 0
        }
      ],
      sessions: [],
      remaining: 0
    }
  ];
  h.sendState(state);
  const rows = h.elements.get("tree-root").querySelectorAll(".tree-row");
  const label = (row) => row.querySelectorAll(".row-label")[0]?.textContent;
  const rowFor = (text) => rows.find((row) => label(row) === text);
  const projParent = rowFor("proj-parent");
  const projChild = rowFor("proj-child");
  const projChildSession = rowFor("Project Child Session");
  assert.ok(projParent && projChild && projChildSession, "projects section renders child project and its session");
  assert.ok(parseInt(projChild.style.paddingLeft) > parseInt(projParent.style.paddingLeft));
  assert.ok(parseInt(projChildSession.style.paddingLeft) > parseInt(projChild.style.paddingLeft));
}

// 14. Whats New overlay is confined to the sidebar webview and dismissible
{
  const h = createSidebarHarness();
  const state = makeState();
  state.whatsNew = {
    id: 1,
    version: "2.40.7",
    releases: [{ version: "2.40.7", body: "新增\n• 更新内容" }]
  };
  h.sendState(state);
  const overlay = h.elements.get("whats-new-overlay");
  assert.equal(overlay.classList.contains("hidden"), false, "overlay becomes visible");
  assert.equal(h.elements.get("whats-new-title").textContent, "What's New");
  assert.equal(h.elements.get("whats-new-version").textContent, "v2.40.7");
  assert.equal(h.elements.get("whats-new-body").querySelectorAll(".whats-new-release").length, 1);
  h.elements.get("whats-new-dismiss").dispatchEvent("click");
  assert.equal(overlay.classList.contains("hidden"), true, "dismiss hides overlay immediately");
  assert.ok(h.postedMessages.some((msg) => msg.type === "dismissWhatsNew"));

  h.sendState({ ...state, whatsNew: { ...state.whatsNew, id: 1 } });
  assert.equal(overlay.classList.contains("hidden"), true, "same notice does not reopen after dismiss");
  h.sendState({ ...state, whatsNew: { ...state.whatsNew, id: 2 } });
  assert.equal(overlay.classList.contains("hidden"), false, "new notice reopens overlay");
  h.sendState({ ...state, whatsNew: null });
  assert.equal(overlay.classList.contains("hidden"), true, "clearing notice hides overlay");

  h.sendState({
    ...state,
    whatsNew: {
      id: 3,
      version: "2.40.7",
      releases: [{ version: "2.40.7", body: "新增", markdown: "#### 新增\n- 更新内容" }],
      herdr: {
        title: "推荐使用 Herdr：Agent 会话后台保活",
        detail: "herdr-core 在后台托管终端会话",
        actions: [
          { id: "installCore", label: "安装 herdr-core" },
          { id: "installBridge", label: "安装 Herdr Bridge" },
          { id: "learnMore", label: "了解更多" }
        ]
      }
    }
  });
  assert.equal(overlay.classList.contains("hidden"), false, "notice with Herdr warning opens");
  const warning = h.elements.get("whats-new-body").querySelectorAll(".whats-new-herdr-warning");
  assert.equal(warning.length, 1, "Herdr warning renders in the changelog overlay");
  assert.equal(warning[0].attributes.role, "alert");
  const herdrButtons = warning[0].querySelectorAll(".whats-new-herdr-action-btn");
  assert.equal(herdrButtons.length, 3, "warning renders each Herdr action");
  herdrButtons[0].dispatchEvent("click");
  assert.ok(
    h.postedMessages.some(
      (msg) => msg.type === "herdrRecommendAction" && msg.action === "installCore"
    ),
    "clicking the Herdr install action notifies the extension host"
  );
}

console.log("sidebar-menu-folding.test.mjs: all assertions passed");
