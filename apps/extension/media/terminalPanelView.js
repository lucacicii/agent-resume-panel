const vscode = acquireVsCodeApi();

const bootstrapEl = document.getElementById("terminal-panel-bootstrap");
const bootstrap = JSON.parse(bootstrapEl ? bootstrapEl.textContent || "{}" : "{}");

const tabbarEl = document.getElementById("tabbar");
const tabsEl = document.getElementById("tabs");
const stageEl = document.getElementById("stage");
const emptyStateEl = document.getElementById("empty-state");
const backendBadgeEl = document.getElementById("backend-badge");
const reconnectBtn = document.getElementById("btn-reconnect");
const nativeBtn = document.getElementById("btn-native");

let resttyModule = null;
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
    herdrTabs,
    activeTabId
  });
}

function updateChrome() {
  const hasTabs = tabs.size > 0;
  if (tabbarEl) {
    tabbarEl.hidden = !hasTabs;
  }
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
  persistHerdrTabsState();
}

function renderTabElement(record) {
  const item = document.createElement("div");
  item.className = "tab-item";
  item.setAttribute("role", "tab");
  item.title = record.title;

  const dot = document.createElement("span");
  dot.className = "tab-dot";

  const label = document.createElement("span");
  label.className = "tab-title";
  label.textContent = record.title;

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "tab-close";
  closeBtn.textContent = "×";
  closeBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    vscode.postMessage({ type: "closeTab", tabId: record.tabId });
  });

  item.append(dot, label, closeBtn);
  item.addEventListener("click", () => {
    setActiveTab(record.tabId, true);
  });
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
        searchUi: true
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

    localInstance.connectPty("herdr://panel");
    const isActive = record.tabId === activeTabId;
    localInstance.setPaused?.(!isActive);
    if (isActive) {
      localInstance.updateSize?.(true);
      localInstance.focus?.();
    }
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

function ensureTab(tab, activate) {
  if (!tab || !tab.tabId) {
    return;
  }
  const existing = tabs.get(tab.tabId);
  if (existing) {
    if (activate) {
      setActiveTab(tab.tabId, false);
    }
    return;
  }

  const stage = document.createElement("div");
  stage.className = "tab-stage";
  stageEl?.appendChild(stage);

  const record = {
    tabId: tab.tabId,
    title: tab.title || tab.tabId,
    shortTitle: tab.shortTitle || tab.title || tab.tabId,
    stageEl: stage,
    tabEl: null,
    restty: null,
    unsub: null,
    transportCallbacks: null,
    connected: false,
    detached: false,
    hibernated: false,
    lastActiveAt: Date.now(),
    backend: "",
    mountSeq: 0,
    disposed: false
  };
  record.tabEl = renderTabElement(record);
  tabsEl?.appendChild(record.tabEl);
  tabs.set(tab.tabId, record);
  enforceGpuTabPool(tab.tabId);

  if (activate || !activeTabId) {
    setActiveTab(tab.tabId, false);
  } else {
    updateChrome();
  }
  void mountTabRestty(record);
}

function removeTab(tabId, nextActiveTabId) {
  const record = tabs.get(tabId);
  if (!record) {
    return;
  }
  record.disposed = true;
  record.mountSeq += 1;
  safeDestroy(record.restty, record.unsub);
  record.tabEl?.remove();
  record.stageEl?.remove();
  tabs.delete(tabId);
  setActiveTab(nextActiveTabId ?? (tabs.keys().next().value || null), false);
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
        ensureTab(tab, tab.tabId === msg.activeTabId);
      }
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
    if (!active?.restty) {
      return;
    }
    const isMac = navigator.platform.toUpperCase().includes("MAC");
    const mod = isMac ? event.metaKey : event.ctrlKey;
    if (!mod || event.altKey) {
      return;
    }
    const key = event.key.toLowerCase();

    if (key === "f" && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      active.restty.openSearch?.();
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

    const isCopyOrPasteMod = isMac ? event.metaKey && !event.shiftKey : event.ctrlKey && event.shiftKey;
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

vscode.postMessage({ type: "viewReady" });
