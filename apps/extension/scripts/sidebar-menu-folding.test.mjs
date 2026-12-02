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
      return { left: 20, top: 20, right: 200, bottom: 44, width: 180, height: 24 };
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
    ["tab-bar", createFakeElement("nav", "tab-bar")],
    ["toolbar-row", createFakeElement("div", "toolbar-row")],
    ["filter-banner", createFakeElement("div", "filter-banner")],
    ["tree-root", createFakeElement("main", "tree-root")],
    ["context-menu", createFakeElement("div", "context-menu")],
    ["context-submenu", createFakeElement("div", "context-submenu")],
    ["hover-tooltip", createFakeElement("div", "hover-tooltip")],
    ["mcp-promo-banner", createFakeElement("aside", "mcp-promo-banner")]
  ]);
  elements.get("context-menu").classList.add("hidden");
  elements.get("context-submenu").classList.add("hidden");
  elements.get("hover-tooltip").classList.add("hidden");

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
    sendState(state) {
      windowObj.dispatchMessage({ type: "state", ...state });
    }
  };
}

function baseUiStrings() {
  return {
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
    uiStrings: baseUiStrings(),
    providerIcons: {},
    currentProjectFilter: { enabled: false, description: "" },
    capabilities,
    mcpPromo: { visible: false },
    menuConfig: {
      session: {
        mainActions: sessionMainActions,
        itemOrder: SESSION_ITEM_ORDER,
        labels: SESSION_LABELS
      },
      project: {
        mainActions: projectMainActions,
        itemOrder: PROJECT_ITEM_ORDER,
        labels: PROJECT_LABELS
      },
      handoffCliTargets: [
        { provider: "codex", label: "Codex" },
        { provider: "claude", label: "Claude Code" }
      ],
      handoffAcpTargets: [],
      sortModes: [
        { mode: "updatedDesc", label: "Updated (Newest First)" },
        { mode: "updatedAsc", label: "Updated (Oldest First)" }
      ]
    },
    sessionsTab: {
      warnings: [],
      sectionOrder: ["recentRoot", "projectsRoot"],
      recent: { items: recentSessions, remaining: 0 },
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
    ["Open Folder", "New Codex Session", "New Claude Session", "More actions"]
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
    ["New Codex Session", "Remove from Favorites", "Open Project Note…", "More actions"]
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
    ["Open Folder", "New Codex Session", "More actions"]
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

// 8. ACP tab renders Collapse All button and collapses expanded ACP projects on collapseAll
{
  const h = createSidebarHarness();
  const state = makeState();
  state.activeTab = "acp";
  state.acpTab = {
    warnings: [],
    recent: [],
    projects: [
      {
        projectPath: "/tmp/acp-proj",
        displayName: "acp-proj",
        count: 1,
        tooltip: "",
        items: [
          {
            id: "acp-1",
            provider: "codex",
            title: "ACP Chat 1",
            projectPath: "/tmp/acp-proj",
            description: "1m",
            tooltip: ""
          }
        ]
      }
    ]
  };
  h.sendState(state);

  const toolbarButtons = h.elements.get("toolbar-row").querySelectorAll(".icon-btn");
  const collapseBtn = toolbarButtons.find((btn) => btn.dataset.tooltip === "Collapse All");
  assert.ok(collapseBtn, "ACP tab toolbar should include Collapse All button");

  const findRowByLabel = (text) =>
    h.elements
      .get("tree-root")
      .querySelectorAll(".tree-row")
      .find((row) => row.querySelectorAll(".row-label")[0]?.textContent === text);

  const projectRow = findRowByLabel("acp-proj");
  assert.ok(projectRow, "ACP project row should render");
  projectRow.dispatchEvent("click");
  assert.ok(findRowByLabel("ACP Chat 1"), "ACP project expands on click");

  collapseBtn.dispatchEvent("click");
  assert.ok(
    h.postedMessages.some((m) => m.type === "collapseAll"),
    "clicking Collapse All in ACP tab posts collapseAll message"
  );

  h.sendState({ ...state, collapseAll: true });
  assert.equal(
    findRowByLabel("ACP Chat 1"),
    undefined,
    "ACP expanded projects collapse when collapseAll state arrives"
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

console.log("sidebar-menu-folding.test.mjs: all assertions passed");
