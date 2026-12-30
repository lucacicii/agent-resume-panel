const vscode = acquireVsCodeApi();

const bootstrapEl = document.getElementById("terminal-panel-bootstrap");
const bootstrap = JSON.parse(bootstrapEl ? bootstrapEl.textContent || "{}" : "{}");

const tabsEl = document.getElementById("tabs");
const stageEl = document.getElementById("stage");
const emptyStateEl = document.getElementById("empty-state");
const backendBadgeEl = document.getElementById("backend-badge");
const reconnectBtn = document.getElementById("btn-reconnect");
const nativeBtn = document.getElementById("btn-native");
const findBtn = document.getElementById("btn-find");
const newTerminalBtn = document.getElementById("btn-new-terminal");
const uiText = bootstrap.strings || {};
const isMacPlatform = navigator.platform.toUpperCase().includes("MAC");

function primaryShortcut(key) {
  return isMacPlatform ? `Cmd+${key}` : `Ctrl+${key}`;
}

function copyPasteShortcut(key) {
  return isMacPlatform ? `Cmd+${key}` : `Ctrl+Shift+${key}`;
}

let resttyModule = null;
let acpRuntimePromise = null;
const loadedAcpScripts = new Set();
let activeTabId = null;
let baseFontSize = typeof bootstrap.fontSize === "number" ? bootstrap.fontSize : 14;
let fontSizeOffset = 0;
let currentRenderer = bootstrap.renderer || "auto";
let currentLigatures = bootstrap.ligatures !== false;
let currentFontHinting = Boolean(bootstrap.fontHinting);
let currentFontUrls = Array.isArray(bootstrap.fontUrls) ? bootstrap.fontUrls : [];
const MAX_LIVE_GPU_TABS = 8;
let maxScrollbackBytes =
  typeof bootstrap.maxScrollbackBytes === "number" && bootstrap.maxScrollbackBytes > 0
    ? bootstrap.maxScrollbackBytes
    : 10 * 1024 * 1024;

/** @type {Map<string, any>} */
const tabs = new Map();
/** @type {Map<string, { el: HTMLElement, labelEl: HTMLElement, tabsHost: HTMLElement }>} */
const tabGroupElements = new Map();
const PINNED_GROUP_KEY = "\u0000pinned";
const UNGROUPED_GROUP_KEY = "\u0000ungrouped";
const acpDraftStore = {
  get(viewId) {
    const state = vscode.getState();
    return state?.acpDrafts?.[viewId] || null;
  },
  set(viewId, draft) {
    const state = vscode.getState() || {};
    const acpDrafts = { ...(state.acpDrafts || {}), [viewId]: draft };
    vscode.setState({ ...state, acpDrafts });
  }
};

let contextMenuEl = null;
let menuReturnFocus = null;
let mouseHintEl = null;
let mouseHintTextEl = null;
let mouseHintActionEl = null;
let mouseHintDismissed = false;

function effectiveFontSize() {
  return Math.max(10, Math.min(48, Math.round(baseFontSize + fontSizeOffset)));
}

function readCssColor(style, ...vars) {
  for (const name of vars) {
    const val = style.getPropertyValue(name).trim();
    if (val) {
      return val;
    }
  }
  return "";
}

function parseColorToRgb(cssColor) {
  if (!cssColor) {
    return undefined;
  }
  const hex = cssColor.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const raw = hex[1];
    if (raw.length === 3) {
      return {
        r: parseInt(raw[0] + raw[0], 16),
        g: parseInt(raw[1] + raw[1], 16),
        b: parseInt(raw[2] + raw[2], 16)
      };
    }
    return {
      r: parseInt(raw.slice(0, 2), 16),
      g: parseInt(raw.slice(2, 4), 16),
      b: parseInt(raw.slice(4, 6), 16)
    };
  }
  const rgb = cssColor.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgb) {
    return {
      r: Math.max(0, Math.min(255, Math.round(Number(rgb[1])))),
      g: Math.max(0, Math.min(255, Math.round(Number(rgb[2])))),
      b: Math.max(0, Math.min(255, Math.round(Number(rgb[3]))))
    };
  }
  return undefined;
}

function buildVsCodeGhosttyTheme() {
  const style = getComputedStyle(document.documentElement);
  const bg = parseColorToRgb(
    readCssColor(style, "--vscode-terminal-background", "--vscode-panel-background", "--vscode-editor-background")
  ) || { r: 30, g: 30, b: 30 };
  const fg = parseColorToRgb(
    readCssColor(style, "--vscode-terminal-foreground", "--vscode-editor-foreground")
  ) || { r: 212, g: 212, b: 212 };
  const cursor = parseColorToRgb(
    readCssColor(style, "--vscode-terminalCursor-foreground", "--vscode-terminal-foreground")
  ) || fg;
  const cursorText = parseColorToRgb(
    readCssColor(style, "--vscode-terminalCursor-background")
  ) || bg;
  const selectionBackground = parseColorToRgb(
    readCssColor(style, "--vscode-terminal-selectionBackground", "--vscode-editor-selectionBackground")
  );

  const ansiVars = [
    "--vscode-terminal-ansiBlack",
    "--vscode-terminal-ansiRed",
    "--vscode-terminal-ansiGreen",
    "--vscode-terminal-ansiYellow",
    "--vscode-terminal-ansiBlue",
    "--vscode-terminal-ansiMagenta",
    "--vscode-terminal-ansiCyan",
    "--vscode-terminal-ansiWhite",
    "--vscode-terminal-ansiBrightBlack",
    "--vscode-terminal-ansiBrightRed",
    "--vscode-terminal-ansiBrightGreen",
    "--vscode-terminal-ansiBrightYellow",
    "--vscode-terminal-ansiBrightBlue",
    "--vscode-terminal-ansiBrightMagenta",
    "--vscode-terminal-ansiBrightCyan",
    "--vscode-terminal-ansiBrightWhite"
  ];
  const palette = new Array(256).fill(undefined);
  for (let i = 0; i < ansiVars.length; i += 1) {
    palette[i] = parseColorToRgb(readCssColor(style, ansiVars[i]));
  }

  return {
    name: "VS Code",
    colors: {
      background: bg,
      foreground: fg,
      cursor,
      cursorText,
      selectionBackground,
      palette
    },
    raw: {}
  };
}

function resolveFontInputs() {
  if (!Array.isArray(currentFontUrls) || currentFontUrls.length === 0) {
    return undefined;
  }
  return currentFontUrls.map((url) => ({ url }));
}

function safeDestroy(instance, unsub) {
  if (unsub) {
    try {
      unsub();
    } catch {
      // Ignore
    }
  }
  if (instance) {
    try {
      instance.destroy();
    } catch {
      // Ignore
    }
  }
}

function isEditableNonTerminalTarget(target) {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  if (target.classList.contains("pane-ime-input")) {
    return false;
  }
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable ||
    Boolean(target.closest(".restty-pane-search"))
  );
}

function persistHerdrTabsState() {
  if (!bootstrap.persistHerdrState) {
    return;
  }
  const herdrTabs = [];
  for (const rec of tabs.values()) {
    if (rec.tabId.startsWith("herdr:")) {
      herdrTabs.push({
        address: rec.tabId.slice("herdr:".length),
        title: rec.shortTitle || rec.title
      });
    }
  }
  vscode.setState({
    ...(vscode.getState() || {}),
    herdrTabs,
    activeTabId
  });
}

function updateChrome() {
  const hasTabs = tabs.size > 0;
  if (emptyStateEl) {
    emptyStateEl.hidden = hasTabs;
  }
  const active = activeTabId ? tabs.get(activeTabId) : null;
  if (backendBadgeEl) {
    backendBadgeEl.textContent = active?.backend ? String(active.backend) : "";
  }
  if (reconnectBtn) {
    reconnectBtn.hidden = !active || !active.detached;
  }
  if (findBtn) {
    findBtn.disabled = !active || !active.restty;
  }
  if (nativeBtn) {
    nativeBtn.disabled = !active || active.kind === "acp";
  }
  updateMouseHint();
  persistHerdrTabsState();
}

function applyTabProject(record, source) {
  const projectKey = typeof source?.projectKey === "string" ? source.projectKey : "";
  const projectLabel = typeof source?.projectLabel === "string" ? source.projectLabel : "";
  const projectPath = typeof source?.projectPath === "string" ? source.projectPath : "";
  if (
    record.projectKey === projectKey &&
    record.projectLabel === projectLabel &&
    record.projectPath === projectPath
  ) {
    return false;
  }
  record.projectKey = projectKey;
  record.projectLabel = projectLabel;
  record.projectPath = projectPath;
  return true;
}

function renderTabGroups() {
  if (!tabsEl) {
    return;
  }
  const pinnedRecords = [];
  const grouped = new Map();
  for (const record of tabs.values()) {
    if (record.pinned) {
      pinnedRecords.push(record);
      continue;
    }
    const ungrouped = !record.projectKey;
    const key = ungrouped ? UNGROUPED_GROUP_KEY : record.projectKey;
    let group = grouped.get(key);
    if (!group) {
      group = {
        key,
        pinned: false,
        ungrouped,
        label: ungrouped ? (uiText.ungrouped || "Ungrouped") : (record.projectLabel || record.projectKey),
        path: record.projectPath || "",
        records: []
      };
      grouped.set(key, group);
    }
    group.records.push(record);
  }

  const desired = [];
  if (pinnedRecords.length) {
    desired.push({
      key: PINNED_GROUP_KEY,
      pinned: true,
      ungrouped: false,
      label: "",
      path: "",
      records: pinnedRecords
    });
  }
  for (const group of grouped.values()) {
    if (!group.ungrouped) {
      desired.push(group);
    }
  }
  const ungrouped = grouped.get(UNGROUPED_GROUP_KEY);
  if (ungrouped) {
    desired.push(ungrouped);
  }

  const seen = new Set();
  let cursor = tabsEl.firstElementChild;
  for (const group of desired) {
    seen.add(group.key);
    let host = tabGroupElements.get(group.key);
    if (!host) {
      const el = document.createElement("div");
      el.className = "tab-group";
      el.setAttribute("role", "group");
      const labelEl = document.createElement("span");
      labelEl.className = "tab-group-label";
      const tabsHost = document.createElement("div");
      tabsHost.className = "tab-group-tabs";
      el.append(labelEl, tabsHost);
      const groupKey = group.key;
      el.addEventListener("contextmenu", (event) => {
        if (event.target instanceof Element && event.target.closest(".tab-item")) {
          return;
        }
        openGroupProjectMenu(event, groupKey);
      });
      host = { el, labelEl, tabsHost };
      tabGroupElements.set(groupKey, host);
    }

    host.el.classList.toggle("pinned-group", Boolean(group.pinned));
    host.el.classList.toggle("ungrouped", Boolean(group.ungrouped));
    host.labelEl.hidden = Boolean(group.pinned);
    if (host.labelEl.textContent !== group.label) {
      host.labelEl.textContent = group.label;
    }
    const labelTitle = group.path || group.label;
    if (host.labelEl.title !== labelTitle) {
      host.labelEl.title = labelTitle;
    }
    if (host.el.getAttribute("aria-label") !== (group.label || "Pinned")) {
      host.el.setAttribute("aria-label", group.label || "Pinned");
    }

    if (cursor === host.el) {
      cursor = cursor.nextElementSibling;
    } else {
      tabsEl.insertBefore(host.el, cursor);
    }

    for (let index = 0; index < group.records.length; index += 1) {
      const tabEl = group.records[index].tabEl;
      const current = host.tabsHost.children[index] || null;
      if (current !== tabEl) {
        host.tabsHost.insertBefore(tabEl, current);
      }
    }
  }

  for (const [key, host] of tabGroupElements) {
    if (!seen.has(key)) {
      host.el.remove();
      tabGroupElements.delete(key);
    }
  }
}

function openGroupProjectMenu(event, groupKey) {
  if (
    !event ||
    typeof event.preventDefault !== "function" ||
    groupKey === UNGROUPED_GROUP_KEY ||
    groupKey === PINNED_GROUP_KEY
  ) {
    return;
  }
  const record = Array.from(tabs.values()).find((rec) => rec.projectKey === groupKey);
  if (!record || !record.projectPath) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  closeContextMenu();
  const label = uiText.openProject || "Open Folder and Resume";
  openActionMenu(event.clientX, event.clientY, [
    {
      label,
      title: record.projectPath,
      action: () => vscode.postMessage({ type: "openGroupProject", tabId: record.tabId })
    }
  ]);
}

function openTabProjectMenu(event, record) {
  if (!event || typeof event.preventDefault !== "function" || !record || !record.projectKey || !record.projectPath) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  closeContextMenu();
  const name = record.projectLabel || record.projectPath;
  const template = uiText.openInProject || "Open in “{0}”";
  openActionMenu(event.clientX, event.clientY, [
    {
      label: template.replace("{0}", name),
      title: record.projectPath,
      action: () => vscode.postMessage({ type: "openTabProject", tabId: record.tabId })
    }
  ]);
}

function renderTabElement(record) {
  const item = document.createElement("div");
  item.className = "tab-item";
  if (record.pinned) {
    item.classList.add("pinned");
  }
  if (record.variant === "long-chat") {
    item.classList.add("long-chat");
  }
  item.setAttribute("role", "tab");
  item.title = record.title;

  const dot = document.createElement("span");
  dot.className = "tab-dot";

  const label = document.createElement("span");
  label.className = "tab-title";
  label.textContent = record.title;

  if (record.pinned) {
    const pinIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    pinIcon.setAttribute("viewBox", "0 0 16 16");
    pinIcon.setAttribute("aria-hidden", "true");
    pinIcon.setAttribute("class", "tab-pin-icon");
    const pinPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
    pinPath.setAttribute("fill", "currentColor");
    pinPath.setAttribute(
      "d",
      "M9.828 1.586a1 1 0 0 1 1.414 0l3.172 3.172a1 1 0 0 1-.278 1.61l-2.34 1.07-.642 2.57a1 1 0 0 1-1.676.464L7.293 8.293 3.707 11.88l-.884.294.294-.884 3.586-3.586-2.179-2.179a1 1 0 0 1 .464-1.676l2.57-.642 1.07-2.34a1 1 0 0 1 1.2-.281z"
    );
    pinIcon.appendChild(pinPath);
    item.append(pinIcon, label);
  } else {
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tab-close";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      vscode.postMessage({ type: "closeTab", tabId: record.tabId });
    });
    item.append(dot, label, closeBtn);
  }

  item.addEventListener("click", () => {
    setActiveTab(record.tabId, true);
  });
  if (!record.pinned) {
    item.addEventListener("contextmenu", (event) => {
      openTabProjectMenu(event, record);
    });
  }
  return item;
}

function enforceGpuTabPool(keepTabId) {
  const live = Array.from(tabs.values()).filter((rec) => !rec.disposed && !rec.hibernated && rec.restty);
  if (live.length < MAX_LIVE_GPU_TABS) {
    return;
  }
  const victims = live
    .filter((rec) => rec.tabId !== keepTabId && rec.tabId !== activeTabId)
    .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

  let excess = live.length + 1 - MAX_LIVE_GPU_TABS;
  for (const victim of victims) {
    if (excess <= 0) {
      break;
    }
    victim.hibernated = true;
    victim.mountSeq += 1;
    victim.connected = false;
    victim.transportCallbacks = null;
    safeDestroy(victim.restty, victim.unsub);
    victim.restty = null;
    victim.unsub = null;
    victim.stageEl.textContent = "";
    vscode.postMessage({ type: "hibernateTab", tabId: victim.tabId });
    excess -= 1;
  }
}

function setActiveTab(tabId, notifyHost) {
  activeTabId = tabId && tabs.has(tabId) ? tabId : null;
  for (const [id, rec] of tabs) {
    const isActive = id === activeTabId;
    rec.tabEl.classList.toggle("active", isActive);
    rec.tabEl.setAttribute("aria-selected", isActive ? "true" : "false");
    rec.stageEl.classList.toggle("active", isActive);
    if (isActive) {
      rec.lastActiveAt = Date.now();
      if (rec.hibernated) {
        rec.hibernated = false;
        enforceGpuTabPool(rec.tabId);
        void mountTabRestty(rec);
      }
      if (rec.kind === "acp") {
        focusAcpRecord(rec);
      }
    }
    if (rec.restty) {
      rec.restty.setPaused?.(!isActive);
      if (isActive) {
        rec.restty.updateSize?.(true);
        rec.restty.focus?.();
      }
    }
  }
  updateChrome();
  if (notifyHost && activeTabId) {
    vscode.postMessage({ type: "selectTab", tabId: activeTabId });
  }
}

function orderedTabRecords() {
  const byElement = new Map();
  for (const record of tabs.values()) {
    if (record.tabEl) {
      byElement.set(record.tabEl, record);
    }
  }
  const ordered = [];
  for (const el of tabsEl?.querySelectorAll(".tab-item") ?? []) {
    const record = byElement.get(el);
    if (record) {
      ordered.push(record);
    }
  }
  return ordered;
}

function canCycleTabs() {
  const ordered = orderedTabRecords();
  return (
    ordered.length > 1 &&
    ordered.some((record) => record.tabId === activeTabId)
  );
}

function switchActiveTab(direction) {
  const ordered = orderedTabRecords();
  if (ordered.length < 2) {
    return false;
  }
  const currentIndex = ordered.findIndex((record) => record.tabId === activeTabId);
  if (currentIndex < 0) {
    return false;
  }
  const nextIndex = (currentIndex + direction + ordered.length) % ordered.length;
  setActiveTab(ordered[nextIndex].tabId, true);
  return true;
}

async function mountTabRestty(record) {
  const seq = ++record.mountSeq;
  let localInstance = null;
  let localUnsub = null;

  try {
    if (!resttyModule) {
      resttyModule = await import(bootstrap.resttyUri);
    }
    if (record.disposed || record.mountSeq !== seq) {
      return;
    }

    const ResttyCtor = resttyModule.Restty || resttyModule.default?.Restty;
    if (!ResttyCtor) {
      throw new Error("Restty export not found");
    }

    const transport = {
      connect(options) {
        record.transportCallbacks = options.callbacks || null;
        record.connected = true;
        vscode.postMessage({
          type: "tabReady",
          tabId: record.tabId,
          cols: options.cols || 120,
          rows: options.rows || 24
        });
      },
      disconnect() {
        record.connected = false;
        record.transportCallbacks = null;
      },
      sendInput(data) {
        if (!data) {
          return false;
        }
        vscode.postMessage({ type: "input", tabId: record.tabId, data });
        return true;
      },
      resize(cols, rows) {
        vscode.postMessage({ type: "resize", tabId: record.tabId, cols, rows });
        return true;
      },
      isConnected() {
        return record.connected;
      },
      destroy() {
        record.connected = false;
        record.transportCallbacks = null;
      }
    };

    const fonts = resolveFontInputs();
    localInstance = new ResttyCtor({
      root: record.stageEl,
      surface: {
        autoInit: false,
        createInitialPane: { focus: record.tabId === activeTabId },
        shortcuts: false,
        defaultContextMenu: false,
        searchUi: {
          enabled: true,
          placeholder: uiText.searchPlaceholder || "Find in scrollback",
          clearButtonText: uiText.searchClear || "Clear",
          shortcut: {
            canOpen: (event) => !event.shiftKey
          }
        }
      },
      terminal: {
        renderer: currentRenderer,
        fontSize: effectiveFontSize(),
        fontSizeMode: "em",
        ligatures: currentLigatures,
        fontHinting: currentFontHinting,
        fontHintTarget: "light",
        maxScrollbackBytes,
        autoResize: true,
        showResizeOverlay: false,
        theme: buildVsCodeGhosttyTheme(),
        ...(fonts ? { fonts } : {})
      },
      services: {
        ptyTransport: transport
      }
    });

    const pane = localInstance.getActivePane?.();
    if (!pane?.runtime?.lifecycle?.init) {
      throw new Error("Restty active pane runtime unavailable");
    }
    if (pane.runtime.events?.subscribe) {
      localUnsub = pane.runtime.events.subscribe((evt) => {
        if (!record.disposed && record.mountSeq === seq && evt?.type === "backend" && evt.backend) {
          record.backend = String(evt.backend);
          if (record.tabId === activeTabId) {
            updateChrome();
          }
        }
      });
    }

    await pane.runtime.lifecycle.init();
    if (record.disposed || record.mountSeq !== seq) {
      safeDestroy(localInstance, localUnsub);
      return;
    }

    const backend = localInstance.getBackend?.();
    if (!backend) {
      throw new Error("No WebGPU or WebGL2 renderer available");
    }
    record.backend = String(backend);
    record.restty = localInstance;
    record.unsub = localUnsub;

    const isActive = record.tabId === activeTabId;
    localInstance.setPaused?.(!isActive);
    if (isActive) {
      localInstance.updateSize?.(true);
      localInstance.focus?.();
    }
    localInstance.connectPty("herdr://panel");
    updateChrome();
  } catch (err) {
    safeDestroy(localInstance, localUnsub);
    if (record.disposed || record.mountSeq !== seq) {
      return;
    }
    const reason = err instanceof Error ? err.message : String(err);
    vscode.postMessage({ type: "initFailed", tabId: record.tabId, reason });
  }
}

function ensureTab(tab, activate, deferRender = false) {
  if (!tab || !tab.tabId) {
    return;
  }
  const existing = tabs.get(tab.tabId);
  if (existing) {
    if (typeof tab.canPreview === "boolean") {
      existing.canPreview = tab.canPreview;
    }
    if (applyTabProject(existing, tab) && !deferRender) {
      renderTabGroups();
    }
    if (activate) {
      setActiveTab(tab.tabId, false);
    }
    return;
  }

  const stage = document.createElement("div");
  stage.className = "tab-stage";
  stageEl?.appendChild(stage);
  const kind = tab.kind === "acp" ? "acp" : "terminal";

  const record = {
    tabId: tab.tabId,
    kind,
    chatId: typeof tab.chatId === "string" ? tab.chatId : null,
    pinned: Boolean(tab.pinned),
    variant: typeof tab.variant === "string" ? tab.variant : "",
    title: tab.title || tab.tabId,
    shortTitle: tab.shortTitle || tab.title || tab.tabId,
    stageEl: stage,
    tabEl: null,
    restty: null,
    acpView: null,
    acpShadow: null,
    acpEl: null,
    unsub: null,
    transportCallbacks: null,
    connected: false,
    detached: false,
    hibernated: false,
    lastActiveAt: Date.now(),
    backend: "",
    projectKey: "",
    projectLabel: "",
    projectPath: "",
    canPreview: Boolean(tab.canPreview),
    mountSeq: 0,
    disposed: false
  };
  applyTabProject(record, tab);
  record.tabEl = renderTabElement(record);
  tabs.set(tab.tabId, record);
  if (!deferRender) {
    renderTabGroups();
  }
  enforceGpuTabPool(tab.tabId);

  if (activate || !activeTabId) {
    setActiveTab(tab.tabId, false);
  } else {
    updateChrome();
  }
  if (record.kind === "acp") {
    void mountAcpTab(record);
  } else {
    void mountTabRestty(record);
  }
}

function focusAcpRecord(record) {
  const input = record.acpShadow?.getElementById("input");
  if (input && typeof input.focus === "function") {
    input.focus({ preventScroll: true });
  }
}

function loadAcpScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    script.addEventListener("load", () => {
      loadedAcpScripts.add(src);
      resolve();
    });
    script.addEventListener("error", () => reject(new Error(`Failed to load ACP script: ${src}`)));
    document.head.appendChild(script);
  });
}

function ensureAcpRuntime() {
  if (acpRuntimePromise) {
    return acpRuntimePromise;
  }
  const assets = bootstrap.acpAssets || {};
  const order = Array.isArray(bootstrap.acpScriptOrder) ? bootstrap.acpScriptOrder : [];
  acpRuntimePromise = (async () => {
    for (const key of order) {
      const src = assets[key];
      if (typeof src !== "string" || !src) {
        throw new Error(`Missing ACP asset: ${key}`);
      }
      if (!loadedAcpScripts.has(src)) {
        await loadAcpScriptOnce(src);
      }
    }
    if (!window.AcpChatView?.create) {
      throw new Error("ACP chat view factory unavailable");
    }
    if (!window.AcpArtifacts?.create) {
      throw new Error("ACP artifacts factory unavailable");
    }
  })().catch((error) => {
    acpRuntimePromise = null;
    throw error;
  });
  return acpRuntimePromise;
}

async function mountAcpTab(record) {
  const seq = ++record.mountSeq;
  const host = document.createElement("div");
  host.className = "acp-tab-host";
  record.stageEl.appendChild(host);
  record.acpEl = host;

  try {
    await ensureAcpRuntime();
    if (record.disposed || record.mountSeq !== seq) {
      host.remove();
      return;
    }

    const shadow = host.attachShadow({ mode: "open" });
    const assets = bootstrap.acpAssets || {};
    const katexLink = document.createElement("link");
    katexLink.rel = "stylesheet";
    katexLink.href = assets.katexCss;
    const styleLink = document.createElement("link");
    styleLink.rel = "stylesheet";
    styleLink.href = assets.style;
    const wrapper = document.createElement("div");
    wrapper.className = "acp-chat-root chat-shell";
    if (typeof bootstrap.acpMarkup === "string" && bootstrap.acpMarkup) {
      const parsed = new DOMParser().parseFromString(bootstrap.acpMarkup, "text/html");
      for (const node of Array.from(parsed.body.childNodes)) {
        wrapper.appendChild(document.importNode(node, true));
      }
    }
    shadow.append(katexLink, styleLink, wrapper);

    const artifacts = window.AcpArtifacts.create({
      root: shadow,
      classTarget: wrapper,
      ownerDocument: document
    });
    const view = window.AcpChatView.create({
      root: shadow,
      classTarget: wrapper,
      ownerDocument: document,
      viewId: record.tabId,
      artifacts,
      vscode: {
        postMessage: (message) => vscode.postMessage(message)
      },
      stateStore: acpDraftStore
    });
    record.acpShadow = shadow;
    record.acpView = view;
    updateChrome();
    if (record.tabId === activeTabId) {
      focusAcpRecord(record);
    }
  } catch (error) {
    if (record.disposed || record.mountSeq !== seq) {
      return;
    }
    const reason = error instanceof Error ? error.message : String(error);
    host.textContent = reason;
    host.classList.add("acp-tab-error");
  }
}

function removeTab(tabId, nextActiveTabId) {
  const record = tabs.get(tabId);
  if (!record) {
    return;
  }
  record.disposed = true;
  record.mountSeq += 1;
  safeDestroy(record.restty, record.unsub);
  if (record.acpView) {
    try {
      record.acpView.dispose();
    } catch {
      // Ignore view cleanup failures.
    }
    record.acpView = null;
  }
  record.tabEl?.remove();
  record.stageEl?.remove();
  tabs.delete(tabId);
  renderTabGroups();
  setActiveTab(nextActiveTabId ?? (tabs.keys().next().value || null), false);
}

function closeContextMenu(restoreFocus = false) {
  const menu = contextMenuEl;
  const returnFocus = menuReturnFocus;
  contextMenuEl = null;
  menuReturnFocus = null;
  menu?.remove();
  if (!restoreFocus) {
    return;
  }
  if (returnFocus?.isConnected && typeof returnFocus.focus === "function") {
    returnFocus.focus();
    return;
  }
  const active = activeTabId ? tabs.get(activeTabId) : null;
  active?.restty?.focus?.();
}

function createContextMenu() {
  const menu = document.createElement("div");
  menu.className = "terminal-context-menu";
  menu.setAttribute("role", "menu");
  menu.addEventListener("contextmenu", (event) => event.preventDefault());
  menu.addEventListener("keydown", (event) => {
    const items = Array.from(menu.querySelectorAll(".terminal-context-menu-item:not(:disabled)"));
    if (!items.length) {
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu(true);
      return;
    }
    const current = items.indexOf(document.activeElement);
    let next = null;
    if (event.key === "ArrowDown") {
      next = current < 0 ? items[0] : items[(current + 1) % items.length];
    } else if (event.key === "ArrowUp") {
      next = current < 0 ? items[items.length - 1] : items[(current - 1 + items.length) % items.length];
    } else if (event.key === "Home") {
      next = items[0];
    } else if (event.key === "End") {
      next = items[items.length - 1];
    }
    if (next) {
      event.preventDefault();
      event.stopPropagation();
      next.focus();
    }
  });
  return menu;
}

function appendContextMenuItem(menu, entry) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "terminal-context-menu-item";
  item.setAttribute("role", "menuitem");
  item.title = entry.title || entry.label;
  if (entry.disabled) {
    item.disabled = true;
    item.setAttribute("aria-disabled", "true");
  }
  const labelEl = document.createElement("span");
  labelEl.className = "terminal-context-menu-label";
  labelEl.textContent = entry.label;
  item.append(labelEl);
  if (entry.shortcut) {
    const shortcutEl = document.createElement("span");
    shortcutEl.className = "terminal-context-menu-shortcut";
    shortcutEl.textContent = entry.shortcut;
    item.append(shortcutEl);
  }
  if (!entry.disabled) {
    item.addEventListener("click", () => {
      closeContextMenu();
      entry.action();
    });
  }
  menu.append(item);
}

function positionContextMenu(menu, clientX, clientY, minY) {
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  const x = Math.max(6, Math.min(clientX, window.innerWidth - rect.width - 6));
  const preferredY = Math.max(clientY, minY ?? 6);
  const y = Math.max(6, Math.min(preferredY, window.innerHeight - rect.height - 6));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  contextMenuEl = menu;
  menuReturnFocus =
    document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null;
  menu.querySelector(".terminal-context-menu-item:not(:disabled)")?.focus?.();
}

function openActionMenu(clientX, clientY, entries) {
  if (!entries.length) {
    return;
  }
  closeContextMenu();
  const menu = createContextMenu();
  for (const entry of entries) {
    appendContextMenuItem(menu, entry);
  }
  const anchor = tabsEl?.parentElement ?? tabsEl;
  const anchorRect = anchor?.getBoundingClientRect?.();
  const minY = anchorRect && anchorRect.height > 0 ? anchorRect.bottom + 4 : undefined;
  positionContextMenu(menu, clientX, clientY, minY);
}

function openContextMenu(clientX, clientY, record) {
  const instance = record?.restty;
  if (!instance) {
    return;
  }
  closeContextMenu();

  const menu = createContextMenu();
  const addItem = (label, shortcut, action, options) => {
    appendContextMenuItem(menu, {
      label,
      shortcut,
      action,
      disabled: options?.disabled,
      title: options?.title
    });
  };

  const addSeparator = () => {
    const separator = document.createElement("div");
    separator.className = "terminal-context-menu-separator";
    separator.setAttribute("role", "separator");
    menu.append(separator);
  };

  addItem(uiText.copy || "Copy", copyPasteShortcut("C"), () => {
    void instance.copySelectionToClipboard?.();
    instance.focus?.();
  });
  addItem(uiText.paste || "Paste", copyPasteShortcut("V"), () => {
    void instance.pasteFromClipboard?.();
    instance.focus?.();
  });
  addSeparator();
  addItem(uiText.find || "Find", primaryShortcut("F"), () => {
    instance.openSearch?.({ selectAll: true });
  });
  addItem(
    uiText.openSessionPreview || "Open Session Preview",
    "",
    () => {
      vscode.postMessage({ type: "openSessionPreview", tabId: record.tabId });
    },
    record.canPreview
      ? undefined
      : {
          disabled: true,
          title: uiText.openSessionPreviewDisabled || "No matching session record for this terminal"
        }
  );

  let mouseActive = false;
  let altScreen = false;
  try {
    mouseActive = Boolean(instance.getMouseStatus?.()?.active);
    altScreen = Boolean(instance.getActivePane?.()?.runtime?.interaction?.isAltScreen?.());
  } catch {
    mouseActive = false;
    altScreen = false;
  }
  if (mouseActive) {
    addSeparator();
    const hint = document.createElement("div");
    hint.className = "terminal-context-menu-hint";
    hint.textContent =
      altScreen && record.canPreview
        ? uiText.mouseAltScreenHint ||
          "Full-screen app active — hold Shift to select the current page, or open Session Preview to copy across pages."
        : uiText.mouseMenuHint || "Hold Shift while dragging to select text";
    menu.append(hint);
  }

  positionContextMenu(menu, clientX, clientY);
}

function updateMouseHint() {
  const active = activeTabId ? tabs.get(activeTabId) : null;
  let mouseActive = false;
  let altScreen = false;
  if (active?.restty) {
    try {
      mouseActive = Boolean(active.restty.getMouseStatus?.()?.active);
      altScreen = Boolean(active.restty.getActivePane?.()?.runtime?.interaction?.isAltScreen?.());
    } catch {
      mouseActive = false;
      altScreen = false;
    }
  }
  if (mouseHintDismissed || !mouseActive) {
    if (mouseHintEl) {
      mouseHintEl.hidden = true;
    }
    return;
  }
  if (!mouseHintEl && stageEl) {
    const hint = document.createElement("div");
    hint.className = "terminal-mouse-hint";
    const text = document.createElement("span");
    text.className = "terminal-mouse-hint-text";
    const action = document.createElement("button");
    action.type = "button";
    action.className = "terminal-mouse-hint-action";
    action.textContent = uiText.previewHintButton || "Preview";
    action.title = uiText.openSessionPreview || "Open Session Preview";
    action.addEventListener("click", () => {
      const rec = activeTabId ? tabs.get(activeTabId) : null;
      if (rec?.canPreview) {
        vscode.postMessage({ type: "openSessionPreview", tabId: rec.tabId });
      }
    });
    const close = document.createElement("button");
    close.type = "button";
    close.className = "terminal-mouse-hint-close";
    close.textContent = "×";
    close.title = uiText.mouseHintDismiss || "Dismiss";
    close.setAttribute("aria-label", uiText.mouseHintDismiss || "Dismiss");
    close.addEventListener("click", () => {
      mouseHintDismissed = true;
      updateMouseHint();
      const rec = activeTabId ? tabs.get(activeTabId) : null;
      rec?.restty?.focus?.();
    });
    hint.append(text, action, close);
    mouseHintEl = hint;
    mouseHintTextEl = text;
    mouseHintActionEl = action;
    stageEl.append(hint);
  }
  if (mouseHintTextEl) {
    mouseHintTextEl.textContent =
      altScreen && active?.canPreview
        ? uiText.mouseAltScreenHint ||
          "Full-screen app active: use Session Preview to select and copy across pages."
        : uiText.mouseHint ||
          "Terminal is capturing mouse input. Hold Shift while dragging to select text.";
  }
  if (mouseHintActionEl) {
    mouseHintActionEl.hidden = !active?.canPreview;
  }
  if (mouseHintEl) {
    mouseHintEl.hidden = false;
  }
}

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || typeof msg.type !== "string") {
    return;
  }
  switch (msg.type) {
    case "syncTabs": {
      const list = Array.isArray(msg.tabs) ? msg.tabs : [];
      for (const tab of list) {
        ensureTab(tab, tab.tabId === msg.activeTabId, true);
      }
      renderTabGroups();
      if (msg.activeTabId) {
        setActiveTab(msg.activeTabId, false);
      } else {
        updateChrome();
      }
      break;
    }
    case "openTab": {
      ensureTab(msg.tab, Boolean(msg.activate));
      break;
    }
    case "updateTabTitle": {
      const rec = typeof msg.tabId === "string" ? tabs.get(msg.tabId) : null;
      if (rec && typeof msg.title === "string" && msg.title) {
        rec.title = msg.title;
        if (rec.tabEl) {
          rec.tabEl.title = msg.title;
          const label = rec.tabEl.querySelector(".tab-title");
          if (label) {
            label.textContent = msg.title;
          }
        }
      }
      break;
    }
    case "updateTabProject": {
      const rec = typeof msg.tabId === "string" ? tabs.get(msg.tabId) : null;
      if (rec && applyTabProject(rec, msg)) {
        renderTabGroups();
      }
      break;
    }
    case "updateTabPreview": {
      const rec = typeof msg.tabId === "string" ? tabs.get(msg.tabId) : null;
      if (rec && typeof msg.canPreview === "boolean") {
        rec.canPreview = msg.canPreview;
        if (rec.tabId === activeTabId) {
          updateMouseHint();
        }
      }
      break;
    }
    case "activateTab": {
      if (typeof msg.tabId === "string") {
        setActiveTab(msg.tabId, false);
      }
      break;
    }
    case "removeTab": {
      if (typeof msg.tabId === "string") {
        removeTab(msg.tabId, msg.nextActiveTabId ?? null);
      }
      break;
    }
    case "output": {
      const rec = typeof msg.tabId === "string" ? tabs.get(msg.tabId) : null;
      if (rec && typeof msg.data === "string" && rec.transportCallbacks?.onData) {
        rec.transportCallbacks.onData(msg.data);
      }
      break;
    }
    case "connected": {
      const rec = typeof msg.tabId === "string" ? tabs.get(msg.tabId) : null;
      if (rec) {
        rec.connected = true;
        rec.detached = false;
        rec.tabEl.classList.remove("detached");
        rec.transportCallbacks?.onConnect?.();
        updateChrome();
      }
      break;
    }
    case "detached": {
      const rec = typeof msg.tabId === "string" ? tabs.get(msg.tabId) : null;
      if (rec) {
        rec.connected = false;
        rec.detached = true;
        rec.tabEl.classList.add("detached");
        const reason = msg.reason
          ? `${bootstrap.strings?.detached || "Detached"}: ${msg.reason}`
          : (bootstrap.strings?.detached || "Detached");
        rec.transportCallbacks?.onData?.(`\r\n\x1b[90m[${reason}]\x1b[0m\r\n`);
        updateChrome();
      }
      break;
    }
    case "syncTheme": {
      const theme = buildVsCodeGhosttyTheme();
      for (const rec of tabs.values()) {
        rec.restty?.applyTheme?.(theme, "vscode");
      }
      break;
    }
    case "updateConfig": {
      const cfg = msg.config;
      if (!cfg || typeof cfg !== "object") {
        break;
      }
      if (typeof cfg.fontSize === "number") {
        baseFontSize = cfg.fontSize;
        const size = effectiveFontSize();
        for (const rec of tabs.values()) {
          rec.restty?.setFontSize?.(size);
        }
      }
      if (cfg.renderer === "auto" || cfg.renderer === "webgpu" || cfg.renderer === "webgl2") {
        if (cfg.renderer !== currentRenderer) {
          currentRenderer = cfg.renderer;
          for (const rec of tabs.values()) {
            rec.restty?.setRenderer?.(currentRenderer);
          }
        }
      }
      if (typeof cfg.ligatures === "boolean" && cfg.ligatures !== currentLigatures) {
        currentLigatures = cfg.ligatures;
        for (const rec of tabs.values()) {
          rec.restty?.setLigatures?.(currentLigatures);
        }
      }
      if (typeof cfg.fontHinting === "boolean" && cfg.fontHinting !== currentFontHinting) {
        currentFontHinting = cfg.fontHinting;
        for (const rec of tabs.values()) {
          rec.restty?.setFontHinting?.(currentFontHinting);
        }
      }
      if (typeof cfg.maxScrollbackBytes === "number" && cfg.maxScrollbackBytes > 0) {
        maxScrollbackBytes = cfg.maxScrollbackBytes;
      }
      if (Array.isArray(msg.fontUrls)) {
        currentFontUrls = msg.fontUrls;
        const fonts = resolveFontInputs();
        if (fonts) {
          for (const rec of tabs.values()) {
            void rec.restty?.setFonts?.(fonts);
          }
        }
      }
      break;
    }
  }
});

window.addEventListener("focus", () => {
  const active = activeTabId ? tabs.get(activeTabId) : null;
  if (active && !isEditableNonTerminalTarget(document.activeElement)) {
    active.restty?.focus?.();
  }
});

window.addEventListener(
  "keydown",
  (event) => {
    const active = activeTabId ? tabs.get(activeTabId) : null;
    if (
      active?.restty &&
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !isEditableNonTerminalTarget(event.target) &&
      (event.key === "PageUp" ||
        event.key === "PageDown" ||
        event.key === "Home" ||
        event.key === "End")
    ) {
      const interaction = active.restty.getActivePane?.()?.runtime?.interaction;
      if (interaction?.scrollViewportByLines && !interaction.isAltScreen?.()) {
        event.preventDefault();
        event.stopPropagation();
        const metrics = interaction.getScrollMetrics?.();
        const pageLines = Math.max(1, (metrics?.len || 24) - 1);
        if (event.key === "PageUp") {
          interaction.scrollViewportByLines(-pageLines);
        } else if (event.key === "PageDown") {
          interaction.scrollViewportByLines(pageLines);
        } else if (event.key === "Home") {
          const offset = metrics?.offset || 0;
          if (offset > 0) {
            interaction.scrollViewportByLines(-offset);
          }
        } else if (metrics) {
          const delta = Math.max(0, (metrics.total || 0) - (metrics.len || 0) - (metrics.offset || 0));
          if (delta > 0) {
            interaction.scrollViewportByLines(delta);
          }
        }
        return;
      }
    }

    const mod = isMacPlatform ? event.metaKey : event.ctrlKey;
    if (!mod || event.altKey) {
      return;
    }
    const key = event.key.toLowerCase();

    if (
      isMacPlatform &&
      event.metaKey &&
      (key === "arrowleft" || key === "arrowright") &&
      !event.shiftKey &&
      !isEditableNonTerminalTarget(event.target) &&
      (event.repeat
        ? canCycleTabs()
        : switchActiveTab(key === "arrowleft" ? -1 : 1))
    ) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (!active?.restty) {
      return;
    }

    if (key === "f" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      active.restty.openSearch?.({ selectAll: true });
      return;
    }

    if (key === "=" || key === "+" || key === "-" || key === "0") {
      event.preventDefault();
      event.stopPropagation();
      if (key === "0") {
        fontSizeOffset = 0;
      } else if (key === "-") {
        fontSizeOffset = Math.max(-8, fontSizeOffset - 1);
      } else {
        fontSizeOffset = Math.min(20, fontSizeOffset + 1);
      }
      const size = effectiveFontSize();
      for (const rec of tabs.values()) {
        rec.restty?.setFontSize?.(size);
      }
      return;
    }

    if (isEditableNonTerminalTarget(event.target)) {
      return;
    }

    const isCopyOrPasteMod = isMacPlatform
      ? event.metaKey && !event.shiftKey
      : event.ctrlKey && event.shiftKey;
    if (!isCopyOrPasteMod) {
      return;
    }
    if (key === "v") {
      event.preventDefault();
      event.stopPropagation();
      void active.restty.pasteFromClipboard?.();
      return;
    }
    if (key === "c") {
      event.preventDefault();
      event.stopPropagation();
      void active.restty.copySelectionToClipboard?.();
    }
  },
  true
);

reconnectBtn?.addEventListener("click", () => {
  if (activeTabId) {
    vscode.postMessage({ type: "reconnect", tabId: activeTabId });
  }
});

nativeBtn?.addEventListener("click", () => {
  if (activeTabId) {
    vscode.postMessage({ type: "switchToNative", tabId: activeTabId });
  }
});

newTerminalBtn?.addEventListener("click", () => {
  vscode.postMessage({ type: "newTerminal" });
});

if (findBtn) {
  const base = uiText.findTooltip || "Find in terminal";
  findBtn.title = `${base} (${primaryShortcut("F")})`;
}

findBtn?.addEventListener("click", () => {
  const active = activeTabId ? tabs.get(activeTabId) : null;
  active?.restty?.openSearch?.({ selectAll: true });
});

stageEl?.addEventListener(
  "contextmenu",
  (event) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    const editable = target.closest("input, textarea, select, [contenteditable='true'], .restty-pane-search");
    if (editable && !editable.matches(".pane-ime-input, .restty-pane-ime-input")) {
      return;
    }
    if (!target.closest(".tab-stage.active")) {
      return;
    }
    const active = activeTabId ? tabs.get(activeTabId) : null;
    if (!active?.restty) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    openContextMenu(event.clientX, event.clientY, active);
  },
  true
);

document.addEventListener(
  "pointerdown",
  (event) => {
    if (contextMenuEl && event.target instanceof Node && !contextMenuEl.contains(event.target)) {
      closeContextMenu();
    }
  },
  true
);

document.addEventListener(
  "keydown",
  (event) => {
    if (event.key === "Escape" && contextMenuEl) {
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu(true);
    }
  },
  true
);

window.addEventListener("resize", () => closeContextMenu());
window.addEventListener("blur", () => closeContextMenu());
window.addEventListener("focus", () => {
  vscode.postMessage({ type: "surfaceFocus" });
});
window.addEventListener("blur", () => {
  vscode.postMessage({ type: "surfaceBlur" });
});

setInterval(updateMouseHint, 1000);

vscode.postMessage({ type: "viewReady" });
if (document.hasFocus()) {
  vscode.postMessage({ type: "surfaceFocus" });
}
