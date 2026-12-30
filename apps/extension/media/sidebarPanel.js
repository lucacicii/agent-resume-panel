(function () {
  const vscode = acquireVsCodeApi();

  const longChatBarEl = document.getElementById("long-chat-bar");
  const tabBarEl = document.getElementById("tab-bar");
  const toolbarEl = document.getElementById("toolbar-row");
  const sessionKindBarEl = document.getElementById("session-kind-bar");
  const activeStatusBarEl = document.getElementById("active-status-bar");
  const filterBannerEl = document.getElementById("filter-banner");
  const treeRootEl = document.getElementById("tree-root");
  const contextMenuEl = document.getElementById("context-menu");
  const contextSubmenuEl = document.getElementById("context-submenu");
  const hoverTooltipEl = document.getElementById("hover-tooltip");
  const mcpPromoBannerEl = document.getElementById("mcp-promo-banner");
  const whatsNewOverlayEl = document.getElementById("whats-new-overlay");
  const whatsNewTitleEl = document.getElementById("whats-new-title");
  const whatsNewVersionEl = document.getElementById("whats-new-version");
  const whatsNewCloseEl = document.getElementById("whats-new-close");
  const whatsNewBodyEl = document.getElementById("whats-new-body");
  const whatsNewDismissEl = document.getElementById("whats-new-dismiss");
  const whatsNewSupportEl = document.getElementById("whats-new-support");

  /** @type {Record<string, string>} */
  let uiStrings = {};
  /** @type {Record<string, string | { light: string, dark: string }>} */
  let providerIcons = {};
  /** @type {{ actionToProvider: Record<string, string>, acpProviders: string[], displayNames: Record<string, string> }} */
  let providerMeta = { actionToProvider: {}, acpProviders: [], displayNames: {} };
  /** @type {any} */
  let appState = null;

  const savedWebState = vscode.getState() || {};
  /** @type {Record<string, boolean>} */
  const collapsedSections = Object.assign(
    { "sessions:archived": true, "notes:archived": true },
    savedWebState.collapsedSections || {}
  );
  /** @type {Record<string, boolean>} */
  const expandedNoteGroups = Object.assign(
    { "notes:library": true, "notes:projects": true, "notes:sessions": true },
    savedWebState.expandedNoteGroups || {}
  );
  let activeMenuAnchorEl = null;
  let openSubmenuParentId = null;
  // Left edge of the open context menu before it was nudged left to make room
  // for a submenu; null when the menu sits at its original position.
  let tooltipTimer = null;
  let lastTooltipHiddenAt = 0;

  // --- Reconciliation state -------------------------------------------------
  // Tree rows are collected as (key, sig, node) records and committed via
  // commitTreeRows(); unchanged rows keep their DOM nodes (no flicker, no
  // layout, no listener churn) instead of being torn down on every state push.
  let treeRows = [];
  let existingRowByKey = new Map();
  let lastMenuConfig = null;
  let staticRevToken = 0;
  let lastStaticJson = "";
  let pendingHiddenRender = false;

  // Inline Projects name filter. The input owns the live text; the host echoes
  // the active query back in sessionsTab.projects.filterText.
  let projectFilterQuery = "";
  let projectFilterPosted = false;
  let projectFilterExpanded = false;
  let projectFilterFocusRequested = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let projectFilterTimer = null;
  let projectFilterComposing = false;
  let renderedWhatsNewId = null;
  let dismissedWhatsNewId = null;

  function rowSig(...parts) {
    return `${staticRevToken}|${parts.join("\u0001")}`;
  }

  function refreshStaticRev() {
    let json;
    try {
      json = JSON.stringify([uiStrings, providerIcons, appState ? appState.menuConfig : null]);
    } catch {
      json = String(Math.random());
    }
    if (json !== lastStaticJson) {
      lastStaticJson = json;
      staticRevToken++;
    }
  }

  function pushTreeRow(node) {
    if (node) {
      treeRows.push(node);
    }
  }

  /**
   * Row-level reuse: when a builder's key+sig matches the node already in the
   * tree, return that node instead of constructing a fresh one — skips all
   * createElement/listener work for rows the patch did not touch.
   */
  function reusableRow(key, sig) {
    const old = existingRowByKey.get(key);
    if (old && old.dataset && old.dataset.sig === sig) {
      existingRowByKey.delete(key);
      return old;
    }
    return null;
  }

  /**
   * Reconcile collected rows into treeRootEl by data-key + data-sig.
   * Falls back to the plain rebuild when the host lacks insertBefore/remove
   * (test harness DOM), keeping behavior identical to the old innerHTML wipe.
   */
  function commitTreeRows() {
    const canReconcile =
      typeof treeRootEl.insertBefore === "function" &&
      typeof treeRootEl.children === "object" &&
      treeRootEl.children !== null &&
      typeof treeRootEl.children.item === "function";
    if (!canReconcile) {
      treeRootEl.innerHTML = "";
      for (const node of treeRows) {
        treeRootEl.appendChild(node);
      }
      treeRows = [];
      return;
    }

    const existingByKey = new Map();
    const existingChildren = Array.from(treeRootEl.children);
    for (const child of existingChildren) {
      const key = child.dataset && child.dataset.key;
      if (key && !existingByKey.has(key)) {
        existingByKey.set(key, child);
      }
    }
    const desired = [];
    for (const node of treeRows) {
      const key = node.dataset && node.dataset.key;
      const old = key ? existingByKey.get(key) : undefined;
      if (old && old.dataset && old.dataset.sig === node.dataset.sig) {
        existingByKey.delete(key);
        desired.push(old);
      } else {
        desired.push(node);
      }
    }
    const desiredSet = new Set(desired);
    for (let i = treeRootEl.children.length - 1; i >= 0; i--) {
      const child = treeRootEl.children.item(i);
      if (child && !desiredSet.has(child)) {
        child.remove();
      }
    }
    for (let i = 0; i < desired.length; i++) {
      if (treeRootEl.children.item(i) !== desired[i]) {
        treeRootEl.insertBefore(desired[i], treeRootEl.children.item(i) || null);
      }
    }
    treeRows = [];
  }

  function applyStatusPatch(patch) {
    if (!appState || !patch) {
      return;
    }
    const sessionsTab = appState.sessionsTab || {};
    const byId = new Map();
    if (Array.isArray(patch.sessions)) {
      for (const entry of patch.sessions) {
        if (entry && entry.provider && entry.id) {
          byId.set(`${entry.provider}\u0000${entry.id}`, entry);
        }
      }
    }
    if (byId.size > 0) {
      const mergeSession = (session) => {
        const match = session && byId.get(`${session.provider}\u0000${session.id}`);
        if (match) {
          for (const field of [
            "runtimeStatus",
            "label",
            "description",
            "tooltip",
            "gtdStatusLabel",
            "hasNote",
            "panelArchived",
            "canHandoff"
          ]) {
            if (match[field] !== undefined) {
              session[field] = match[field];
            }
          }
        }
      };
      const walkProject = (project) => {
        if (!project) {
          return;
        }
        for (const session of project.sessions || []) {
          mergeSession(session);
        }
        for (const child of project.childProjects || []) {
          walkProject(child);
        }
      };
      for (const session of sessionsTab.recent?.items || []) {
        mergeSession(session);
      }
      for (const project of sessionsTab.currentProjects || []) {
        walkProject(project);
      }
      for (const project of sessionsTab.favorites || []) {
        walkProject(project);
      }
      for (const project of sessionsTab.projects?.items || []) {
        walkProject(project);
      }
      const archived = sessionsTab.archived || {};
      for (const project of archived.projects || []) {
        walkProject(project);
      }
      for (const session of archived.sessions || []) {
        mergeSession(session);
      }
      const gtdTab = appState.gtdTab || {};
      for (const bucket of gtdTab.buckets || []) {
        for (const entry of bucket.items || []) {
          if (entry && entry.kind === "session" && entry.session) {
            mergeSession(entry.session);
          }
        }
      }
    }
    if (patch.activeStatus !== undefined) {
      appState.activeStatus = patch.activeStatus
        ? { summary: patch.activeStatus.summary ?? patch.activeStatus }
        : undefined;
    }
    if (Array.isArray(patch.projects) && patch.projects.length > 0) {
      const activeByProject = new Map();
      for (const entry of patch.projects) {
        if (entry && entry.key) {
          activeByProject.set(entry.key, entry.activeState);
        }
      }
      const mergeProjectState = (project) => {
        if (!project) {
          return;
        }
        if (activeByProject.has(project.key) && activeByProject.get(project.key) !== undefined) {
          project.activeState = activeByProject.get(project.key);
        }
        for (const child of project.childProjects || []) {
          mergeProjectState(child);
        }
      };
      for (const project of sessionsTab.currentProjects || []) {
        mergeProjectState(project);
      }
      for (const project of sessionsTab.favorites || []) {
        mergeProjectState(project);
      }
      for (const project of sessionsTab.projects?.items || []) {
        mergeProjectState(project);
      }
      for (const project of sessionsTab.archived?.projects || []) {
        mergeProjectState(project);
      }
    }
    if (patch.longChatStatus !== undefined) {
      appState.longChatStatus = patch.longChatStatus;
    }
  }

  function hideTooltip() {
    if (tooltipTimer) {
      clearTimeout(tooltipTimer);
      tooltipTimer = null;
    }
    if (hoverTooltipEl && !hoverTooltipEl.classList.contains("hidden")) {
      hoverTooltipEl.classList.add("hidden");
      lastTooltipHiddenAt = Date.now();
    }
  }

  function showTooltipFor(targetEl, text, kind) {
    if (!hoverTooltipEl || !text || !contextMenuEl.classList.contains("hidden")) {
      return;
    }
    hoverTooltipEl.textContent = text;
    hoverTooltipEl.classList.toggle("help-tooltip", kind === "help");
    hoverTooltipEl.classList.remove("hidden");
    const anchor = targetEl.getBoundingClientRect();
    const tip = hoverTooltipEl.getBoundingClientRect();
    let left = anchor.left + anchor.width / 2 - tip.width / 2;
    left = Math.max(4, Math.min(left, window.innerWidth - tip.width - 4));
    let top = anchor.bottom + 5;
    if (top + tip.height > window.innerHeight - 4) {
      top = Math.max(4, anchor.top - tip.height - 5);
    }
    hoverTooltipEl.style.left = `${left}px`;
    hoverTooltipEl.style.top = `${top}px`;
  }

  function scheduleTooltipFor(targetEl, text, kind) {
    if (!text) {
      return;
    }
    if (tooltipTimer) {
      clearTimeout(tooltipTimer);
    }
    const recentlyVisible = Date.now() - lastTooltipHiddenAt < 350;
    tooltipTimer = setTimeout(() => {
      tooltipTimer = null;
      if (targetEl.isConnected) {
        showTooltipFor(targetEl, text, kind);
      }
    }, recentlyVisible ? 40 : 180);
  }

  function persistLocalState() {
    vscode.setState({
      collapsedSections,
      expandedNoteGroups
    });
  }

  function svgIcon(name) {
    const paths = {
      chevron: '<path d="M6 4l4 4-4 4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      plus: '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
      search: '<circle cx="6.8" cy="6.8" r="4.2" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M10 10l3.5 3.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>',
      database: '<ellipse cx="8" cy="4" rx="5" ry="2" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M3 4v8c0 1.1 2.24 2 5 2s5-.9 5-2V4M3 8c0 1.1 2.24 2 5 2s5-.9 5-2" stroke="currentColor" stroke-width="1.25" fill="none"/>',
      refresh: '<path d="M13 8a5 5 0 1 1-1.46-3.54" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/><path d="M13 2.5v2.75h-2.75" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      settings: '<g transform="translate(0.5 0.5) scale(0.625)" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></g>',
      folder: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" stroke="currentColor" stroke-width="1.25" fill="none"/>',
      folderPlus: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M8 7.5v3M6.5 9h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      folderOpen: '<path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.2 1.5H12.5A1.5 1.5 0 0 1 14 6v1H4.5L2.5 12V4.5zM4.5 7h10l-1.6 5.5H2.8z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/>',
      star: '<path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6z" stroke="currentColor" stroke-width="1.2" fill="currentColor" stroke-linejoin="round"/>',
      starOutline: '<path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4-2.9-2.8 4-.6z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/>',
      clock: '<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.25" fill="none"/><path d="M8 5v3.2l2.2 1.3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/>',
      more: '<circle cx="3.5" cy="8" r="1.2" fill="currentColor"/><circle cx="8" cy="8" r="1.2" fill="currentColor"/><circle cx="12.5" cy="8" r="1.2" fill="currentColor"/>',
      heart: '<path d="M8 13.2S2.5 9.9 2.5 5.9A2.75 2.75 0 0 1 8 4.25a2.75 2.75 0 0 1 5.5 1.65C13.5 9.9 8 13.2 8 13.2z"/>',
      play: '<path d="M4.5 3.5l8 4.5-8 4.5z" fill="currentColor"/>',
      copy: '<rect x="5" y="5" width="8" height="8" rx="1.2" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M3.5 10.5H3A1 1 0 0 1 2 9.5V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v.5" stroke="currentColor" stroke-width="1.2" fill="none"/>',
      eye: '<path d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4-6.2-4-6.2-4z" stroke="currentColor" stroke-width="1.25" fill="none"/><circle cx="8" cy="8" r="1.7" stroke="currentColor" stroke-width="1.25" fill="none"/>',
      edit: '<path d="M10.8 2.6l2.6 2.6L5.6 13H3v-2.6z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/>',
      sparkle: '<path d="M8 2l1.2 3.8L13 7l-3.8 1.2L8 12 6.8 8.2 3 7l3.8-1.2z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/>',
      trash: '<path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.5 8.5h5l.5-8.5" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linecap="round"/>',
      tag: '<path d="M3 3h4.8l5.2 5.2-4.8 4.8L3 7.8z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/><circle cx="5.7" cy="5.7" r=".9" fill="currentColor"/>',
      note: '<path d="M4 2.5h6l2.5 2.5v8.5H4z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/><path d="M6 7h4.5M6 9.5h4.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      terminal: '<rect x="2" y="3" width="12" height="10" rx="1.4" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M4.5 6.2L6.8 8l-2.3 1.8M7.8 10h3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      filter: '<path d="M2.5 3.5h11l-4.2 4.8v4l-2.6 1.2V8.3z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/>',
      clearFilter: '<path d="M3 4h10M4.5 8h7M6 12h4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
      clearAll: '<path d="M2.5 4h11M4.5 7.5h9M6.5 11h7" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
      importIcon: '<path d="M8 2.5v7.5M5 7l3 3 3-3M3 12.5h10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      collapseAll: '<path d="M4 6l4-3 4 3M4 10l4 3 4-3" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      arrowUp: '<path d="M8 12V4M4.5 7.5L8 4l3.5 3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      arrowDown: '<path d="M8 4v8M4.5 8.5L8 12l3.5-3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      handoff: '<path d="M3 6h9M9 3l3 3-3 3M13 10H4M7 7l-3 3 3 3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      sort: '<path d="M5 3v10M2.5 10.5L5 13l2.5-2.5M11 13V3M8.5 5.5L11 3l2.5 2.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      check: '<path d="M3.5 8.2l3 3 6-6.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      chat: '<path d="M3 3.5h10v7H6.5L3.5 13v-2.5H3z" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linejoin="round"/>',
      report: '<rect x="2.5" y="3" width="11" height="10.5" rx="1.3" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M5.5 1.8v2.4M10.5 1.8v2.4M2.5 6.2h11M5.2 9h2.2M8.8 9h2M5.2 11.2h5.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      archive: '<rect x="2" y="2.5" width="12" height="3" rx="0.8" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M3 5.5v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-7M6 8.5h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      help: '<circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.2" fill="none"/><path d="M6.3 6.4a1.8 1.8 0 1 1 2.5 1.8c-.5.2-.8.6-.8 1.1v.3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" fill="none"/><circle cx="8" cy="11.4" r=".75" fill="currentColor"/>'
    };
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = paths[name] || paths.more;
    if (name === "heart") {
      svg.classList.add("icon-heart");
    }
    return svg;
  }

  function appendProviderIcon(container, provider, acpProvider) {
    const resolved = provider === "chat" && acpProvider ? acpProvider : provider;
    const entry = providerIcons[resolved];
    if (!entry) {
      const span = document.createElement("span");
      span.className = "row-codicon";
      span.appendChild(svgIcon("chat"));
      container.appendChild(span);
      return;
    }
    if (typeof entry === "string") {
      const img = document.createElement("img");
      img.className = "provider-icon";
      img.src = entry;
      img.alt = "";
      img.setAttribute("aria-hidden", "true");
      container.appendChild(img);
      return;
    }
    if (entry.light) {
      const imgLight = document.createElement("img");
      imgLight.className = "provider-icon provider-icon-light";
      imgLight.src = entry.light;
      imgLight.alt = "";
      imgLight.setAttribute("aria-hidden", "true");
      container.appendChild(imgLight);
    }
    if (entry.dark) {
      const imgDark = document.createElement("img");
      imgDark.className = "provider-icon provider-icon-dark";
      imgDark.src = entry.dark;
      imgDark.alt = "";
      imgDark.setAttribute("aria-hidden", "true");
      container.appendChild(imgDark);
    }
  }

  function providerForProjectAction(action) {
    return (providerMeta.actionToProvider && providerMeta.actionToProvider[action]) || null;
  }

  function acpProviderForProjectAction(action) {
    const provider = providerForProjectAction(action);
    const acpList = Array.isArray(providerMeta.acpProviders) ? providerMeta.acpProviders : [];
    return provider && acpList.includes(provider) ? provider : null;
  }

  function formatNewAcpChatAgentLabel(acpProvider) {
    const names = providerMeta.displayNames || {};
    const name = names[acpProvider] || acpProvider;
    const tpl = uiStrings.newAcpChatWithAgent || "New ACP Chat ({0})";
    return tpl.replace("{0}", name);
  }

  function iconNameForProjectAction(action) {
    const map = {
      favorite: "star",
      setProjectAlias: "edit",
      openFolder: "folderOpen",
      openTerminal: "terminal",
      openProject: "folderOpen",
      openInGhostty: "terminal",
      newChatSession: "chat",
      newCodexAppSession: "plus",
      openProjectNote: "note",
      deleteProjectNote: "trash",
      archiveProject: "archive",
      unarchiveProject: "archive"
    };
    return map[action] || "more";
  }

  function iconNameForSessionAction(action) {
    const map = {
      copyResumeCommand: "copy",
      openProject: "folderOpen",
      openInGhostty: "terminal",
      previewSession: "eye",
      renameSession: "edit",
      archiveSession: "archive",
      unarchiveSession: "archive",
      autoRenameSession: "sparkle",
      setGtdStatus: "tag",
      openSessionNote: "note",
      deleteSessionNote: "trash"
    };
    return map[action] || "more";
  }

  function createIconBtn(iconSpec, title, onClick, className = "icon-btn", tooltipKind = "") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className;
    btn.title = "";
    btn.dataset.tooltip = title;
    btn.setAttribute("aria-label", title);
    if (iconSpec && typeof iconSpec === "object" && iconSpec.providerIcon) {
      appendProviderIcon(btn, iconSpec.providerIcon);
    } else {
      btn.appendChild(svgIcon(iconSpec));
    }
    btn.addEventListener("mouseenter", () => scheduleTooltipFor(btn, title, tooltipKind));
    btn.addEventListener("mouseleave", hideTooltip);
    btn.addEventListener("focus", () => scheduleTooltipFor(btn, title, tooltipKind));
    btn.addEventListener("blur", hideTooltip);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      hideTooltip();
      onClick(e, btn);
    });
    return btn;
  }

  function createHelpBtn(helpText, className = "icon-btn row-help-btn") {
    return createIconBtn(
      "help",
      helpText,
      (_e, btn) => scheduleTooltipFor(btn, helpText, "help"),
      className,
      "help"
    );
  }

  function closeMenus() {
    hideTooltip();
    contextMenuEl.classList.add("hidden");
    contextMenuEl.innerHTML = "";
    contextSubmenuEl.classList.add("hidden");
    contextSubmenuEl.innerHTML = "";
    openSubmenuParentId = null;
    if (activeMenuAnchorEl) {
      activeMenuAnchorEl.classList.remove("menu-open");
      activeMenuAnchorEl = null;
    }
  }

  function positionMenu(menuEl, x, y) {
    menuEl.classList.remove("hidden");
    // Measure from the viewport origin: a fixed panel's width is shrink-to-fit
    // and would be capped by whatever left/top it held before.
    menuEl.style.left = "0px";
    menuEl.style.top = "0px";
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = menuEl.getBoundingClientRect();
    let left = x;
    let top = y;
    if (left + rect.width > vw - 4) {
      left = Math.max(4, vw - rect.width - 4);
    }
    if (top + rect.height > vh - 4) {
      top = Math.max(4, vh - rect.height - 4);
    }
    menuEl.style.left = `${left}px`;
    menuEl.style.top = `${top}px`;
  }

  function renderMenuItems(container, items, isSubmenu) {
    container.innerHTML = "";
    for (const entry of items) {
      if (entry.separator) {
        const sep = document.createElement("div");
        sep.className = "menu-sep";
        container.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "menu-item";
      btn.setAttribute("role", "menuitem");

      const iconWrap = document.createElement("span");
      iconWrap.className = "menu-item-icon";
      if (entry.providerIcon) {
        appendProviderIcon(iconWrap, entry.providerIcon);
      } else if (entry.icon) {
        iconWrap.appendChild(svgIcon(entry.icon));
      }
      btn.appendChild(iconWrap);

      const labelEl = document.createElement("span");
      labelEl.className = "menu-item-label";
      labelEl.textContent = entry.label;
      btn.appendChild(labelEl);

      if (entry.children && entry.children.length > 0) {
        const arrow = document.createElement("span");
        arrow.className = "menu-item-arrow";
        arrow.textContent = "▸";
        btn.appendChild(arrow);
        const openSub = () => {
          openSubmenuParentId = entry.id || entry.label;
          if (!isSubmenu) {
            container.querySelectorAll(".menu-item.active").forEach((el) => el.classList.remove("active"));
            btn.classList.add("active");
          }
          renderMenuItems(contextSubmenuEl, entry.children, true);
          // Measure the submenu from the viewport origin with no width cap, so a
          // leftover position or size cannot shrink its shrink-to-fit width.
          contextSubmenuEl.style.left = "0px";
          contextSubmenuEl.style.top = "0px";
          contextSubmenuEl.style.minWidth = "";
          contextSubmenuEl.style.maxWidth = "";
          contextSubmenuEl.classList.remove("hidden");
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const subRect = contextSubmenuEl.getBoundingClientRect();
          const itemRect = btn.getBoundingClientRect();
          let subLeft = itemRect.right - 2;
          if (subLeft + subRect.width > vw - 4) {
            const flippedLeft = itemRect.left - subRect.width - 2;
            if (flippedLeft >= 4) {
              // Open to the left of the parent menu, never over it.
              subLeft = flippedLeft;
            } else {
              // Neither side fits: narrow the submenu to the roomier side instead
              // of moving or covering the parent menu. Moving the anchor menu
              // makes the pointer leave and re-enter it, which flickers both.
              const rightRoom = vw - 4 - (itemRect.right - 2);
              const leftRoom = itemRect.left - 6;
              const useLeft = leftRoom >= rightRoom;
              const width = Math.min(subRect.width, Math.max(useLeft ? leftRoom : rightRoom, 96));
              contextSubmenuEl.style.minWidth = `${width}px`;
              contextSubmenuEl.style.maxWidth = `${width}px`;
              subLeft = useLeft ? Math.max(4, itemRect.left - width - 2) : itemRect.right - 2;
            }
          }
          let subTop = itemRect.top;
          if (subTop + subRect.height > vh - 4) {
            subTop = Math.max(4, vh - subRect.height - 4);
          }
          contextSubmenuEl.style.left = `${subLeft}px`;
          contextSubmenuEl.style.top = `${subTop}px`;
        };
        btn.addEventListener("mouseenter", openSub);
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          openSub();
        });
      } else {
        if (!isSubmenu) {
          btn.addEventListener("mouseenter", () => {
            container.querySelectorAll(".menu-item.active").forEach((el) => el.classList.remove("active"));
            if (openSubmenuParentId) {
              contextSubmenuEl.classList.add("hidden");
              openSubmenuParentId = null;
            }
          });
        }
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          closeMenus();
          entry.onSelect();
        });
      }
      container.appendChild(btn);
    }
  }

  function showContextMenu(items, x, y, anchorRow) {
    closeMenus();
    if (!items || items.length === 0) {
      return;
    }
    if (anchorRow) {
      activeMenuAnchorEl = anchorRow;
      anchorRow.classList.add("menu-open");
    }
    renderMenuItems(contextMenuEl, items, false);
    positionMenu(contextMenuEl, x, y);
  }

  function showContextMenuFromButton(items, buttonEl, anchorRow) {
    const rect = buttonEl.getBoundingClientRect();
    showContextMenu(items, rect.right - 160, rect.bottom + 2, anchorRow);
  }

  function formatShowMoreLabel(remaining) {
    const tpl = uiStrings.showMoreDescription || "{0} remaining";
    return `${uiStrings.showMore || "Show More"} (${tpl.replace("{0}", String(remaining))})`;
  }

  function renderTabs() {
    tabBarEl.innerHTML = "";
    const activeTab = appState.activeTab === "acp" ? "sessions" : appState.activeTab;
    const tabs = [
      { id: "sessions", label: uiStrings.tabSessions || "Sessions" },
      { id: "gtd", label: uiStrings.tabGtd || "GTD" },
      { id: "notes", label: uiStrings.tabNotes || "Notes" }
    ];
    for (const tab of tabs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `tab-btn${activeTab === tab.id ? " active" : ""}`;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", activeTab === tab.id ? "true" : "false");
      btn.textContent = tab.label;
      btn.title = tab.label;
      btn.addEventListener("click", () => {
        if (activeTab === tab.id) {
          return;
        }
        closeMenus();
        appState.activeTab = tab.id;
        vscode.postMessage({ type: "setTab", tab: tab.id });
        renderAll();
      });
      tabBarEl.appendChild(btn);
    }
  }

  let longChatBarBound = false;

  function renderLongChatBar() {
    if (!longChatBarEl) {
      return;
    }
    const label = uiStrings.filterKindLongChat || "Long Chat";
    const status = appState.longChatStatus || { working: 0, attention: 0, total: 0 };
    const working = Number(status.working) || 0;
    const attention = Number(status.attention) || 0;
    longChatBarEl.setAttribute("aria-label", label);
    longChatBarEl.title = uiStrings.longChatOpenTooltip || label;
    longChatBarEl.innerHTML = "";

    const main = document.createElement("span");
    main.className = "long-chat-bar-main";
    const icon = createSvgIcon("M2.5 3.5h11a1 1 0 0 1 1 1v6.2a1 1 0 0 1-1 1H6.6L3.4 14v-2.3h-.9a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1zm2 2.5v1.3h7V6h-7zm0 2.7V10h4.8V8.7H4.5z", "long-chat-bar-icon");
    const title = document.createElement("span");
    title.className = "long-chat-bar-title";
    title.textContent = label;
    main.appendChild(icon);
    main.appendChild(title);
    longChatBarEl.appendChild(main);

    const meta = document.createElement("span");
    meta.className = "long-chat-bar-meta";
    if (attention > 0) {
      const pill = document.createElement("span");
      pill.className = "long-chat-pill attention";
      pill.textContent = `⚠ ${attention}`;
      meta.appendChild(pill);
    }
    if (working > 0) {
      const pill = document.createElement("span");
      pill.className = "long-chat-pill working";
      const dot = document.createElement("span");
      dot.className = "long-chat-dot";
      const count = document.createElement("span");
      count.textContent = String(working);
      pill.appendChild(dot);
      pill.appendChild(count);
      meta.appendChild(pill);
    }
    if (attention === 0 && working === 0) {
      meta.appendChild(createSvgIcon("M6 3.5 10.5 8 6 12.5 5 11.4 8.4 8 5 4.6 6 3.5z", "long-chat-bar-arrow"));
    }
    longChatBarEl.appendChild(meta);

    if (!longChatBarBound) {
      longChatBarBound = true;
      longChatBarEl.addEventListener("click", () => {
        closeMenus();
        vscode.postMessage({ type: "toolbarAction", action: "openLongChat" });
      });
    }
  }

  function createSvgIcon(pathD, className) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", className);
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("fill", "currentColor");
    p.setAttribute("d", pathD);
    svg.appendChild(p);
    return svg;
  }

  function renderSessionKindBar() {
    if (!sessionKindBarEl) {
      return;
    }
    const activeTab = appState.activeTab === "acp" ? "sessions" : appState.activeTab;
    if (activeTab !== "sessions") {
      sessionKindBarEl.classList.add("hidden");
      sessionKindBarEl.innerHTML = "";
      return;
    }
    sessionKindBarEl.classList.remove("hidden");
    sessionKindBarEl.innerHTML = "";
    sessionKindBarEl.setAttribute("aria-label", uiStrings.filterKindAria || "Session type filter");
    const activeKind = appState.sessionKindFilter || "all";
    const options = [
      { id: "all", label: uiStrings.filterKindAll || "All" },
      { id: "cli", label: uiStrings.filterKindCli || "CLI" },
      { id: "acp", label: uiStrings.filterKindAcp || "ACP" }
    ];
    for (const opt of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `kind-pill${activeKind === opt.id ? " active" : ""}`;
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", activeKind === opt.id ? "true" : "false");
      btn.textContent = opt.label;
      btn.addEventListener("click", () => {
        if ((appState.sessionKindFilter || "all") === opt.id) {
          return;
        }
        closeMenus();
        appState.sessionKindFilter = opt.id;
        vscode.postMessage({ type: "setSessionKindFilter", kind: opt.id });
        renderAll();
      });
      sessionKindBarEl.appendChild(btn);
    }
  }

  function createCollapseAllBtn() {
    return createIconBtn("collapseAll", uiStrings.collapseAll || "Collapse All", () => {
      vscode.postMessage({ type: "collapseAll" });
    });
  }

  function appendSupportAction(container) {
    const divider = document.createElement("span");
    divider.className = "toolbar-divider";
    divider.setAttribute("aria-hidden", "true");
    container.appendChild(divider);
    container.appendChild(
      createIconBtn("heart", uiStrings.support || "Support the Author", () => {
        vscode.postMessage({ type: "toolbarAction", action: "openSupport" });
      })
    );
  }

  function renderToolbar() {
    toolbarEl.innerHTML = "";
    const leftGroup = document.createElement("div");
    leftGroup.className = "toolbar-group";
    const rightGroup = document.createElement("div");
    rightGroup.className = "toolbar-group";

    const filterEnabled = Boolean(appState.currentProjectFilter && appState.currentProjectFilter.enabled);
    const filterTitle = filterEnabled
      ? uiStrings.filterCurrentDisable || "Filter: Showing Current Project"
      : uiStrings.filterCurrentEnable || "Filter: Current Project";
    const filterBtn = createIconBtn("folder", filterTitle, () => {
      vscode.postMessage({ type: "toolbarAction", action: "toggleCurrentProjectFilter" });
    });
    if (filterEnabled) {
      filterBtn.classList.add("active");
    }
    leftGroup.appendChild(filterBtn);

    const tab = appState.activeTab === "acp" ? "sessions" : appState.activeTab;
    if (tab === "sessions") {
      leftGroup.appendChild(
        createIconBtn("search", uiStrings.searchSessions || "Search Sessions", () => {
          vscode.postMessage({ type: "toolbarAction", action: "search" });
        })
      );
      leftGroup.appendChild(
        createIconBtn("report", uiStrings.openReport || "Reports", () => {
          vscode.postMessage({ type: "toolbarAction", action: "openReport" });
        })
      );
      leftGroup.appendChild(
        createIconBtn("database", uiStrings.sessionManager || "Session Manager", () => {
          vscode.postMessage({ type: "toolbarAction", action: "openSessionManager" });
        })
      );
      rightGroup.appendChild(createCollapseAllBtn());
      rightGroup.appendChild(
        createIconBtn("refresh", uiStrings.refresh || "Refresh", () => {
          vscode.postMessage({ type: "toolbarAction", action: "refresh" });
        })
      );
      rightGroup.appendChild(
        createIconBtn("settings", uiStrings.settings || "Settings", () => {
          vscode.postMessage({ type: "toolbarAction", action: "openSettings" });
        })
      );
      appendSupportAction(rightGroup);
    } else if (tab === "gtd") {
      rightGroup.appendChild(createCollapseAllBtn());
      rightGroup.appendChild(
        createIconBtn("refresh", uiStrings.refresh || "Refresh", () => {
          vscode.postMessage({ type: "toolbarAction", action: "refresh" });
        })
      );
      rightGroup.appendChild(
        createIconBtn("settings", uiStrings.settings || "Settings", () => {
          vscode.postMessage({ type: "toolbarAction", action: "openSettings" });
        })
      );
      if (uiStrings.helpGtd) {
        rightGroup.appendChild(createHelpBtn(uiStrings.helpGtd, "icon-btn"));
      }
      appendSupportAction(rightGroup);
    } else if (tab === "notes") {
      const notesFilterText = (appState.notesTab && appState.notesTab.filterText) || "";
      const fBtn = createIconBtn("filter", uiStrings.filterNotes || "Filter Notes", () => {
        vscode.postMessage({ type: "toolbarAction", action: "filterNotes" });
      });
      if (notesFilterText) {
        fBtn.classList.add("active");
      }
      leftGroup.appendChild(fBtn);
      if (notesFilterText) {
        leftGroup.appendChild(
          createIconBtn("clearFilter", uiStrings.clearNotesFilter || "Clear Notes Filter", () => {
            vscode.postMessage({ type: "toolbarAction", action: "clearNotesFilter" });
          })
        );
      }
      leftGroup.appendChild(
        createIconBtn("plus", uiStrings.newNote || "New Note…", () => {
          vscode.postMessage({ type: "toolbarAction", action: "newNote" });
        })
      );
      leftGroup.appendChild(
        createIconBtn("folderPlus", uiStrings.newNoteFolder || "New Folder…", () => {
          vscode.postMessage({ type: "toolbarAction", action: "newNoteFolder" });
        })
      );
      leftGroup.appendChild(
        createIconBtn("importIcon", uiStrings.importNotes || "Import Markdown Notes…", () => {
          vscode.postMessage({ type: "toolbarAction", action: "importNotes" });
        })
      );
      rightGroup.appendChild(
        createIconBtn("folderOpen", uiStrings.openNotesFolder || "Open Notes Folder", () => {
          vscode.postMessage({ type: "toolbarAction", action: "openNotesFolder" });
        })
      );
      rightGroup.appendChild(createCollapseAllBtn());
      rightGroup.appendChild(
        createIconBtn("refresh", uiStrings.refresh || "Refresh", () => {
          vscode.postMessage({ type: "toolbarAction", action: "refreshNotes" });
        })
      );
      rightGroup.appendChild(
        createIconBtn("settings", uiStrings.settings || "Settings", () => {
          vscode.postMessage({ type: "toolbarAction", action: "openSettings" });
        })
      );
      appendSupportAction(rightGroup);
    }

    toolbarEl.appendChild(leftGroup);
    toolbarEl.appendChild(rightGroup);
  }

  function renderFilterBanner() {
    const projectDesc =
      appState.currentProjectFilter && appState.currentProjectFilter.enabled
        ? appState.currentProjectFilter.description
        : "";
    const notesFilter =
      appState.activeTab === "notes" && appState.notesTab && appState.notesTab.filterText
        ? appState.notesTab.filterText
        : "";

    const parts = [projectDesc, notesFilter ? `${uiStrings.filterNotes || "Filter"}: ${notesFilter}` : ""].filter(Boolean);
    if (parts.length === 0) {
      filterBannerEl.classList.add("hidden");
      filterBannerEl.innerHTML = "";
      return;
    }

    filterBannerEl.classList.remove("hidden");
    filterBannerEl.innerHTML = "";
    const text = document.createElement("span");
    text.className = "filter-banner-text";
    text.textContent = parts.join(" · ");
    text.title = parts.join(" · ");
    filterBannerEl.appendChild(text);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "filter-banner-clear";
    clearBtn.textContent = "×";
    clearBtn.title = notesFilter
      ? uiStrings.clearNotesFilter || "Clear Notes Filter"
      : uiStrings.filterCurrentDisable || "Clear filter";
    clearBtn.addEventListener("click", () => {
      if (notesFilter) {
        vscode.postMessage({ type: "toolbarAction", action: "clearNotesFilter" });
      } else {
        vscode.postMessage({ type: "toolbarAction", action: "toggleCurrentProjectFilter" });
      }
    });
    filterBannerEl.appendChild(clearBtn);
  }

  function createRowShell(level, options) {
    const row = document.createElement("div");
    row.className = `tree-row${options.extraClass ? " " + options.extraClass : ""}`;
    row.setAttribute("role", "treeitem");
    row.style.paddingLeft = `${8 + level * 14}px`;
    if (options.tooltip) {
      row.title = options.tooltip;
    }
    const chevron = document.createElement("span");
    chevron.className = `row-chevron${options.collapsible ? (options.expanded ? " expanded" : "") : " placeholder"}`;
    chevron.appendChild(svgIcon("chevron"));
    row.appendChild(chevron);
    return row;
  }

  function isProjectNewSessionAction(action) {
    return action === "newChatSession" || Boolean(providerForProjectAction(action));
  }

  const ACP_UNSUPPORTED_SESSION_ACTIONS = new Set([
    "copyResumeCommand",
    "openProject",
    "openInGhostty"
  ]);

  function isSessionActionSupported(session, action) {
    return session.provider !== "chat" || !ACP_UNSUPPORTED_SESSION_ACTIONS.has(action);
  }

  function makeSessionActionMenuItem(session, action, labels) {
    const resolvedAction = session.panelArchived && action === "archiveSession" ? "unarchiveSession" : action;
    const label =
      resolvedAction === "unarchiveSession"
        ? uiStrings.unarchiveSession || "Unarchive Session"
        : session.provider === "chat" && resolvedAction === "renameSession"
          ? uiStrings.renameAcpChat || labels[resolvedAction] || resolvedAction
          : labels[resolvedAction] || resolvedAction;
    return {
      id: resolvedAction,
      icon: iconNameForSessionAction(resolvedAction),
      label,
      onSelect: () =>
        vscode.postMessage({
          type: "sessionAction",
          action: resolvedAction,
          provider: session.provider,
          id: session.id
        })
    };
  }

  function makeProjectActionMenuItem(project, action, labels, kindFilter = "all") {
    if (action === "favorite") {
      return {
        id: project.favorited ? "unfavorite" : "favorite",
        icon: project.favorited ? "starOutline" : "star",
        label: project.favorited ? uiStrings.removeFavorite || "Remove from Favorites" : uiStrings.addFavorite || "Add to Favorites",
        onSelect: () =>
          vscode.postMessage({
            type: "projectAction",
            action: project.favorited ? "unfavorite" : "favorite",
            projectKey: project.key,
            projectPath: project.projectPath
          })
      };
    }
    if (action === "newChatSession") {
      if (kindFilter === "cli") {
        return null;
      }
      return {
        id: "newChatSession",
        icon: "chat",
        label: labels.newChatSession || uiStrings.newAcpChat || "New Chat Session",
        onSelect: () =>
          vscode.postMessage({
            type: "projectAction",
            action: "newChatSession",
            projectKey: project.key,
            projectPath: project.projectPath
          })
      };
    }
    if (kindFilter === "acp" && isProjectNewSessionAction(action)) {
      if (action === "newCodexAppSession") {
        return null;
      }
      const acpProvider = acpProviderForProjectAction(action);
      if (!acpProvider) {
        return null;
      }
      return {
        id: `newAcp:${acpProvider}`,
        providerIcon: acpProvider,
        label: formatNewAcpChatAgentLabel(acpProvider),
        onSelect: () =>
          vscode.postMessage({
            type: "projectAction",
            action: "newChatSession",
            acpProvider,
            projectKey: project.key,
            projectPath: project.projectPath
          })
      };
    }
    const actionProvider = providerForProjectAction(action);
    return {
      id: action,
      ...(actionProvider ? { providerIcon: actionProvider } : { icon: iconNameForProjectAction(action) }),
      label: labels[action] || action,
      onSelect: () =>
        vscode.postMessage({
          type: "projectAction",
          action,
          projectKey: project.key,
          projectPath: project.projectPath
        })
    };
  }

  function menuActionsOf(cfg) {
    const actions = cfg && cfg.actions && typeof cfg.actions === "object" ? cfg.actions : {};
    return {
      order: actions.order || [],
      mainActions: actions.mainActions || []
    };
  }

  function buildSessionMenuItems(session) {
    const cfg = appState.menuConfig.session || {};
    const labels = cfg.labels || {};
    const caps = appState.capabilities || {};
    const menuActions = menuActionsOf(cfg);
    const mainSet = new Set(menuActions.mainActions);
    const items = [];

    items.push({
      id: "openSession",
      icon: "play",
      label: session.provider === "chat" ? uiStrings.openAcpChat || "Open ACP Chat" : uiStrings.resumeSession || "Resume Session",
      onSelect: () =>
        vscode.postMessage({
          type: "sessionAction",
          action: "openSession",
          provider: session.provider,
          id: session.id
        })
    });

    items.push({
      id: "openFolder",
      icon: "folderOpen",
      label: uiStrings.openFolder || "Open Folder",
      onSelect: () =>
        vscode.postMessage({
          type: "sessionAction",
          action: "openFolder",
          provider: session.provider,
          id: session.id
        })
    });

    const ordered = menuActions.order;
    const mainItems = [];
    const moreItems = [];
    for (const action of ordered) {
      if (!isSessionActionSupported(session, action)) {
        continue;
      }
      const entry = makeSessionActionMenuItem(session, action, labels);
      if (mainSet.has(action) || (session.panelArchived && action === "archiveSession")) {
        mainItems.push(entry);
      } else {
        moreItems.push(entry);
      }
    }

    if (mainItems.length > 0) {
      items.push({ separator: true });
      items.push(...mainItems);
    }

    const submenuItems = [];
    if (session.canHandoff) {
      const targets =
        session.provider === "chat"
          ? (appState.menuConfig.handoffAcpTargets || []).filter(
              (target) => target.provider !== session.acpProvider
            )
          : (appState.menuConfig.handoffCliTargets || []).filter(
              (target) => target.provider !== session.provider
            );
      if (targets.length > 0) {
        submenuItems.push({
          id: "handoffTo",
          icon: "handoff",
          label: uiStrings.handoffTo || "Hand Off to Another Agent",
          children: targets.map((target) => ({
            id: `handoff:${target.provider}`,
            providerIcon: target.provider,
            label: target.label,
            onSelect: () =>
              vscode.postMessage({
                type: "sessionAction",
                action: "handoffTo",
                provider: session.provider,
                id: session.id,
                handoffTarget: target.provider
              })
          }))
        });
      }
    }

    if (session.provider !== "chat") {
      const externalItems = [
        {
          id: "openInHerdr",
          icon: "terminal",
          label: uiStrings.resumeInHerdr || "Resume in Herdr",
          onSelect: () =>
            vscode.postMessage({ type: "sessionAction", action: "openInHerdr", provider: session.provider, id: session.id })
        }
      ];
      const providerActions = new Set(
        (providerMeta.sessionActionsByProvider || {})[session.provider] || []
      );
      if (providerActions.has("openInCodexApp")) {
        externalItems.push({
          id: "openInCodexApp",
          providerIcon: session.provider,
          label: uiStrings.resumeInCodexApp || "Resume in ChatGPT",
          onSelect: () =>
            vscode.postMessage({ type: "sessionAction", action: "openInCodexApp", provider: session.provider, id: session.id })
        });
      }
      if (providerActions.has("openInCodexIdePanel")) {
        externalItems.push({
          id: "openInCodexIdePanel",
          providerIcon: session.provider,
          label: uiStrings.resumeInCodexIdePanel || "Resume in Codex IDE Panel",
          onSelect: () =>
            vscode.postMessage({ type: "sessionAction", action: "openInCodexIdePanel", provider: session.provider, id: session.id })
        });
      }
      if (providerActions.has("openInClaudeCodePanel")) {
        externalItems.push({
          id: "openInClaudeCodePanel",
          providerIcon: session.provider,
          label: uiStrings.resumeInClaudeCodePanel || "Resume in Claude Code Panel",
          onSelect: () =>
            vscode.postMessage({ type: "sessionAction", action: "openInClaudeCodePanel", provider: session.provider, id: session.id })
        });
      }
      if (caps.herdrAvailable) {
        externalItems.push(
          { separator: true },
          {
            id: "revealInHerdrTerminal",
            icon: "eye",
            label: uiStrings.revealInHerdr || "Reveal in Herdr",
            onSelect: () =>
              vscode.postMessage({ type: "sessionAction", action: "revealInHerdrTerminal", provider: session.provider, id: session.id })
          },
          {
            id: "linkHerdrTerminal",
            icon: "terminal",
            label: uiStrings.linkHerdr || "Link Herdr Terminal…",
            onSelect: () =>
              vscode.postMessage({ type: "sessionAction", action: "linkHerdrTerminal", provider: session.provider, id: session.id })
          },
          {
            id: "unlinkHerdrTerminal",
            icon: "trash",
            label: uiStrings.unlinkHerdr || "Unlink Herdr Terminal",
            onSelect: () =>
              vscode.postMessage({ type: "sessionAction", action: "unlinkHerdrTerminal", provider: session.provider, id: session.id })
          }
        );
      }

      submenuItems.push({
        id: "openExternal",
        icon: "terminal",
        label: uiStrings.openExternalSubmenu || "Open in / Herdr",
        children: externalItems
      });
    }

    if (moreItems.length > 0) {
      submenuItems.push({
        id: "sessionMore",
        icon: "more",
        label: uiStrings.showMore || "Show More",
        children: moreItems
      });
    }

    if (submenuItems.length > 0) {
      items.push({ separator: true });
      items.push(...submenuItems);
    }

    items.push({ separator: true });
    items.push({
      id: "sortProjectSessions",
      icon: "sort",
      label: uiStrings.sortProjectSessions || "Sort Project Sessions",
      children: (appState.menuConfig.sortModes || []).map((mode) => ({
        id: `sort:${mode.mode}`,
        icon: "sort",
        label: mode.label,
        onSelect: () =>
          vscode.postMessage({
            type: "sessionAction",
            action: "sortProjectSessions",
            provider: session.provider,
            id: session.id,
            sortMode: mode.mode
          })
      }))
    });
    items.push({
      id: "configureSessionMenu",
      icon: "settings",
      label: uiStrings.configureSessionMenu || "Customize Session Menu",
      onSelect: () =>
        vscode.postMessage({ type: "sessionAction", action: "configureSessionMenu" })
    });

    return items;
  }

  function buildProjectMenuItems(project) {
    const cfg = appState.menuConfig.project || {};
    const labels = cfg.labels || {};
    const menuActions = menuActionsOf(cfg);
    const mainSet = new Set(menuActions.mainActions);
    const items = [];

    if (project.archived) {
      items.push({
        id: "openFolder",
        icon: "folderOpen",
        label: labels.openFolder || uiStrings.openFolder || "Open Folder",
        onSelect: () =>
          vscode.postMessage({
            type: "projectAction",
            action: "openFolder",
            projectKey: project.key,
            projectPath: project.projectPath
          })
      });
      items.push({ separator: true });
      items.push({
        id: "unarchiveProject",
        icon: "archive",
        label: uiStrings.unarchiveProject || "Unarchive Project",
        onSelect: () =>
          vscode.postMessage({
            type: "projectAction",
            action: "unarchiveProject",
            projectKey: project.key,
            projectPath: project.projectPath
          })
      });
      items.push({
        id: "openProjectNote",
        icon: "note",
        label: labels.openProjectNote || uiStrings.openProjectNote || "Open Project Note…",
        onSelect: () =>
          vscode.postMessage({
            type: "projectAction",
            action: "openProjectNote",
            projectKey: project.key,
            projectPath: project.projectPath
          })
      });
    } else {
      const kindFilter = appState.sessionKindFilter || "all";
      const newSessionItems = [];
      const mainProjectItems = [];
      const moreProjectItems = [];

      for (const action of menuActions.order) {
        const entry = makeProjectActionMenuItem(project, action, labels, kindFilter);
        if (!entry) {
          continue;
        }
        if (isProjectNewSessionAction(action)) {
          newSessionItems.push(entry);
        } else if (mainSet.has(action)) {
          mainProjectItems.push(entry);
        } else {
          moreProjectItems.push(entry);
        }
      }

      if (newSessionItems.length > 0) {
        items.push({
          id: "newSessionSubmenu",
          icon: "plus",
          label: uiStrings.newSessionSubmenu || "New Session",
          children: newSessionItems
        });
      }
      if (mainProjectItems.length > 0) {
        items.push(...mainProjectItems);
      }
      if (moreProjectItems.length > 0) {
        items.push({
          id: "projectMore",
          icon: "more",
          label: uiStrings.showMore || "Show More",
          children: moreProjectItems
        });
      }
    }

    items.push({ separator: true });
    items.push({
      id: "sortSessions",
      icon: "sort",
      label: uiStrings.sortSessions || "Sort Sessions",
      children: (appState.menuConfig.sortModes || []).map((mode) => ({
        id: `sort:${mode.mode}`,
        icon: project.sortMode === mode.mode ? "check" : "sort",
        label: mode.label,
        onSelect: () =>
          vscode.postMessage({
            type: "projectAction",
            action: "sortSessions",
            projectKey: project.key,
            projectPath: project.projectPath,
            sortMode: mode.mode
          })
      }))
    });
    items.push({
      id: "configureProjectMenu",
      icon: "settings",
      label: uiStrings.configureProjectMenu || "Customize Project Menu",
      onSelect: () =>
        vscode.postMessage({ type: "projectAction", action: "configureProjectMenu" })
    });

    return items;
  }

  function statusDotClassForRuntime(runtimeStatus) {
    if (!runtimeStatus) {
      return null;
    }
    if (runtimeStatus.state === "inactive") {
      return runtimeStatus.inactiveKind === "unlinked" ? "unlinked" : "recorded";
    }
    return runtimeStatus.state;
  }

  function renderActiveStatusBar() {
    if (!activeStatusBarEl) {
      return;
    }
    const summary = appState?.activeStatus?.summary;
    if (!summary || summary.totalActive <= 0) {
      activeStatusBarEl.classList.add("hidden");
      activeStatusBarEl.innerHTML = "";
      return;
    }

    const pills = [];
    if (summary.needsInput > 0) {
      pills.push({
        state: "needs_input",
        count: summary.needsInput,
        label: uiStrings.statusNeedsInput || "Needs input"
      });
    }
    if (summary.error > 0) {
      pills.push({
        state: "error",
        count: summary.error,
        label: uiStrings.statusError || "Error"
      });
    }
    if (summary.working > 0) {
      pills.push({
        state: "working",
        count: summary.working,
        label: uiStrings.statusWorking || "Running"
      });
    }
    if (summary.done > 0) {
      pills.push({
        state: "done",
        count: summary.done,
        label: uiStrings.statusDone || "Done"
      });
    }
    if (pills.length === 0 && summary.idle > 0) {
      pills.push({
        state: "idle",
        count: summary.idle,
        label: uiStrings.statusIdle || "Live"
      });
    }

    if (pills.length === 0) {
      activeStatusBarEl.classList.add("hidden");
      activeStatusBarEl.innerHTML = "";
      return;
    }

    activeStatusBarEl.classList.remove("hidden");
    activeStatusBarEl.innerHTML = "";
    for (const pill of pills) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `active-status-pill ${pill.state}`;
      const dot = document.createElement("span");
      dot.className = `status-dot ${pill.state}`;
      btn.appendChild(dot);

      const text = document.createElement("span");
      text.textContent = `${pill.count} ${pill.label}`;
      btn.appendChild(text);

      const tip = uiStrings.activeStatusClickHint || "Jump to active sessions";
      btn.addEventListener("mouseenter", () => scheduleTooltipFor(btn, tip));
      btn.addEventListener("mouseleave", hideTooltip);
      btn.addEventListener("click", () => {
        hideTooltip();
        vscode.postMessage({ type: "openActiveSessions", status: pill.state });
      });
      activeStatusBarEl.appendChild(btn);
    }
  }

  function renderSessionRow(session, level, keyScope = "") {
    const key = `sess:${keyScope}:${session.provider}:${session.id}`;
    const sig = rowSig(
      level,
      session.provider,
      session.acpProvider || "",
      session.id,
      session.label || "",
      session.description || "",
      session.tooltip || "",
      session.gtdStatusLabel || "",
      session.runtimeStatus ? session.runtimeStatus.state || "" : "",
      session.runtimeStatus && session.runtimeStatus.inactiveKind ? session.runtimeStatus.inactiveKind : "",
      session.runtimeStatus && session.runtimeStatus.detail ? session.runtimeStatus.detail : "",
      session.runtimeStatus && session.runtimeStatus.progress ? session.runtimeStatus.progress : "",
      session.panelArchived ? 1 : 0,
      session.hasNote ? 1 : 0,
      session.canHandoff ? 1 : 0
    );
    const reused = reusableRow(key, sig);
    if (reused) {
      return reused;
    }
    const row = createRowShell(level, {
      collapsible: false,
      tooltip: session.tooltip,
      extraClass: session.panelArchived ? "session-row archived-row" : "session-row"
    });
    row.dataset.key = key;
    row.dataset.sig = sig;
    const iconWrap = document.createElement("span");
    iconWrap.className = "provider-icon-wrap";
    appendProviderIcon(iconWrap, session.provider, session.acpProvider);
    const dotKind = statusDotClassForRuntime(session.runtimeStatus);
    if (dotKind) {
      const dot = document.createElement("span");
      dot.className = `status-dot icon-status-dot ${dotKind}`;
      iconWrap.appendChild(dot);
    }
    row.appendChild(iconWrap);

    const main = document.createElement("div");
    main.className = "row-main";
    const labelEl = document.createElement("span");
    labelEl.className = "row-label";
    labelEl.textContent = session.label;
    main.appendChild(labelEl);

    if (session.description) {
      const descEl = document.createElement("span");
      descEl.className = "row-desc";
      descEl.textContent = session.description;
      main.appendChild(descEl);
    }
    row.appendChild(main);

    const badges = document.createElement("span");
    badges.className = "row-badges";
    if (session.gtdStatusLabel) {
      const gtdPill = document.createElement("span");
      gtdPill.className = "pill-tag";
      gtdPill.textContent = session.gtdStatusLabel;
      badges.appendChild(gtdPill);
    }
    if (badges.childNodes.length > 0) {
      row.appendChild(badges);
    }

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "row-actions";
    const sessionMainActions = menuActionsOf(appState.menuConfig.session).mainActions;
    const sessionLabels = appState.menuConfig.session.labels || {};
    for (const action of sessionMainActions) {
      if (!isSessionActionSupported(session, action)) {
        continue;
      }
      const resolvedAction = session.panelArchived && action === "archiveSession" ? "unarchiveSession" : action;
      const actionTitle =
        resolvedAction === "unarchiveSession"
          ? uiStrings.unarchiveSession || "Unarchive Session"
          : session.provider === "chat" && resolvedAction === "renameSession"
            ? uiStrings.renameAcpChat || sessionLabels[resolvedAction] || resolvedAction
            : sessionLabels[resolvedAction] || resolvedAction;
      actionsWrap.appendChild(
        createIconBtn(
          iconNameForSessionAction(resolvedAction),
          actionTitle,
          () =>
            vscode.postMessage({
              type: "sessionAction",
              action: resolvedAction,
              provider: session.provider,
              id: session.id
            }),
          "row-action-btn"
        )
      );
    }
    actionsWrap.appendChild(
      createIconBtn(
        "more",
        uiStrings.moreActions || "More actions",
        (_e, btn) => showContextMenuFromButton(buildSessionMenuItems(session), btn, row),
        "row-action-btn"
      )
    );
    row.appendChild(actionsWrap);

    row.addEventListener("click", () => {
      closeMenus();
      vscode.postMessage({
        type: "sessionAction",
        action: "openSession",
        provider: session.provider,
        id: session.id
      });
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(buildSessionMenuItems(session), e.clientX, e.clientY, row);
    });
    return row;
  }

  function renderProjectRow(project, level, options = {}) {
    const key = `proj:${options.keyScope || ""}:${project.key}`;
    const sig = rowSig(
      level,
      options.showCurrentBadge ? 1 : 0,
      project.key,
      project.projectPath || "",
      project.displayName || "",
      project.sessionCount ?? 0,
      project.favorited ? 1 : 0,
      project.hasNote ? 1 : 0,
      project.activeState || "",
      project.tooltip || "",
      project.sortMode || "",
      project.archived ? 1 : 0,
      project.expanded ? 1 : 0,
      project.remaining ?? 0,
      appState.sessionKindFilter || "all"
    );
    const reused = reusableRow(key, sig);
    if (reused) {
      return reused;
    }
    const row = createRowShell(level, {
      collapsible: true,
      expanded: project.expanded,
      tooltip: project.tooltip,
      extraClass: project.archived
        ? "project-row archived-row"
        : options.showCurrentBadge
          ? "project-row current-project-row"
          : "project-row"
    });
    row.dataset.key = key;
    row.dataset.sig = sig;
    const icon = document.createElement("span");
    icon.className = `row-codicon project-icon-wrap${project.favorited ? " favorited" : ""}`;
    icon.appendChild(svgIcon(project.archived ? "archive" : project.favorited ? "star" : "folder"));
    if (project.activeState) {
      const dot = document.createElement("span");
      dot.className = `status-dot icon-status-dot ${project.activeState}`;
      icon.appendChild(dot);
    }
    row.appendChild(icon);

    const main = document.createElement("div");
    main.className = "row-main";
    const labelEl = document.createElement("span");
    labelEl.className = "row-label";
    labelEl.textContent = project.displayName;
    main.appendChild(labelEl);
    row.appendChild(main);

    const badges = document.createElement("span");
    badges.className = "row-badges";
    if (options.showCurrentBadge) {
      const currentPill = document.createElement("span");
      currentPill.className = "pill-tag current-badge";
      currentPill.textContent = uiStrings.currentProjectBadge || "Current";
      badges.appendChild(currentPill);
    }
    if (project.hasNote) {
      const noteDot = document.createElement("span");
      noteDot.className = "row-codicon";
      noteDot.appendChild(svgIcon("note"));
      badges.appendChild(noteDot);
    }
    const count = document.createElement("span");
    count.className = "badge-count";
    count.textContent = String(project.sessionCount);
    badges.appendChild(count);
    row.appendChild(badges);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "row-actions";
    const projectMainActions = menuActionsOf(appState.menuConfig.project).mainActions;
    const projectLabels = appState.menuConfig.project.labels || {};
    if (project.archived) {
      actionsWrap.appendChild(
        createIconBtn(
          "archive",
          uiStrings.unarchiveProject || "Unarchive Project",
          () =>
            vscode.postMessage({
              type: "projectAction",
              action: "unarchiveProject",
              projectKey: project.key,
              projectPath: project.projectPath
            }),
          "row-action-btn"
        )
      );
    } else {
      const kindFilter = appState.sessionKindFilter || "all";
      let hasAcpHoverAction = false;
      for (const action of projectMainActions) {
        const entry = makeProjectActionMenuItem(project, action, projectLabels, kindFilter);
        if (!entry) {
          continue;
        }
        if (action === "newChatSession" || (kindFilter === "acp" && isProjectNewSessionAction(action))) {
          hasAcpHoverAction = true;
        }
        const iconSpec = entry.providerIcon ? { providerIcon: entry.providerIcon } : entry.icon;
        actionsWrap.appendChild(
          createIconBtn(iconSpec, entry.label, entry.onSelect, "row-action-btn")
        );
      }
      if ((kindFilter === "all" || kindFilter === "acp") && !hasAcpHoverAction) {
        actionsWrap.appendChild(
          createIconBtn(
            "chat",
            uiStrings.newAcpChat || projectLabels.newChatSession || "New ACP Chat",
            () =>
              vscode.postMessage({
                type: "projectAction",
                action: "newChatSession",
                projectKey: project.key,
                projectPath: project.projectPath
              }),
            "row-action-btn"
          )
        );
      }
    }
    actionsWrap.appendChild(
      createIconBtn(
        "more",
        uiStrings.moreActions || "More actions",
        (_e, btn) => showContextMenuFromButton(buildProjectMenuItems(project), btn, row),
        "row-action-btn"
      )
    );
    row.appendChild(actionsWrap);

    row.addEventListener("click", () => {
      closeMenus();
      vscode.postMessage({
        type: "toggleProject",
        projectKey: project.key,
        expanded: !project.expanded
      });
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(buildProjectMenuItems(project), e.clientX, e.clientY, row);
    });
    return row;
  }

  function renderFilterHintRow(listed, total) {
    const key = "hint:projectsFilter";
    const sig = rowSig(listed, total);
    const reused = reusableRow(key, sig);
    if (reused) {
      return reused;
    }
    const row = document.createElement("div");
    row.className = "tree-row filter-hint-row";
    row.dataset.key = key;
    row.dataset.sig = sig;
    row.style.paddingLeft = `${8 + 14}px`;
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = String(
      uiStrings.filterProjectsTruncated ||
        "Showing the first {0} of {1} matches. Type more to narrow the filter."
    )
      .replace("{0}", String(listed))
      .replace("{1}", String(total));
    row.appendChild(label);
    return row;
  }

  function renderShowMoreRow(level, remaining, onClick, rowKey = "") {
    const key = `more:${rowKey}`;
    const sig = rowSig(level, remaining);
    const reused = reusableRow(key, sig);
    if (reused) {
      return reused;
    }
    const row = createRowShell(level, { collapsible: false, extraClass: "show-more-row" });
    row.dataset.key = key;
    row.dataset.sig = sig;
    const icon = document.createElement("span");
    icon.className = "row-codicon";
    icon.appendChild(svgIcon("plus"));
    row.appendChild(icon);

    const main = document.createElement("div");
    main.className = "row-main";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = formatShowMoreLabel(remaining);
    main.appendChild(label);
    row.appendChild(main);

    row.addEventListener("click", () => {
      closeMenus();
      onClick();
    });
    return row;
  }

  function postProjectFilter(query) {
    clearTimeout(projectFilterTimer);
    projectFilterTimer = null;
    projectFilterPosted = true;
    vscode.postMessage({ type: "filterProjects", query });
  }

  function scheduleProjectFilterPost() {
    clearTimeout(projectFilterTimer);
    projectFilterPosted = true;
    projectFilterTimer = setTimeout(() => {
      projectFilterTimer = null;
      vscode.postMessage({ type: "filterProjects", query: projectFilterQuery });
    }, 120);
  }

  function toggleProjectsFilterInput() {
    closeMenus();
    if (projectFilterExpanded && !projectFilterQuery) {
      projectFilterExpanded = false;
      postProjectFilter("");
    } else {
      projectFilterExpanded = true;
      projectFilterFocusRequested = true;
      collapsedSections["sessions:projects"] = false;
      persistLocalState();
    }
    renderTree();
  }

  function renderProjectFilterRow() {
    const key = "proj:filter";
    const sig = rowSig("project-filter");
    const reused = reusableRow(key, sig);
    if (reused) {
      pushTreeRow(reused);
      return;
    }
    const row = document.createElement("div");
    row.className = "tree-row project-filter-row";
    row.dataset.key = key;
    row.dataset.sig = sig;
    row.setAttribute("role", "search");
    row.style.paddingLeft = `${8 + 14}px`;

    const icon = document.createElement("span");
    icon.className = "row-codicon project-filter-icon";
    icon.appendChild(svgIcon("search"));
    row.appendChild(icon);

    const input = document.createElement("input");
    input.type = "text";
    input.className = "project-filter-input";
    input.value = projectFilterQuery;
    input.placeholder = uiStrings.filterProjectsPlaceholder || "Filter projects by name";
    input.setAttribute("aria-label", uiStrings.filterProjects || "Filter Projects");
    input.spellcheck = false;
    row.appendChild(input);

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "project-filter-clear";
    clearBtn.textContent = "×";
    clearBtn.title = uiStrings.clearProjectFilter || "Clear Project Filter";
    clearBtn.setAttribute("aria-label", clearBtn.title);
    row.appendChild(clearBtn);

    const syncClear = () => clearBtn.classList.toggle("hidden", input.value.length === 0);
    syncClear();

    input.addEventListener("input", () => {
      projectFilterQuery = input.value;
      syncClear();
      if (!projectFilterComposing) {
        scheduleProjectFilterPost();
      }
    });
    input.addEventListener("compositionstart", () => {
      projectFilterComposing = true;
    });
    input.addEventListener("compositionend", () => {
      projectFilterComposing = false;
      projectFilterQuery = input.value;
      syncClear();
      scheduleProjectFilterPost();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (input.value) {
          input.value = "";
          projectFilterQuery = "";
          syncClear();
          postProjectFilter("");
        } else {
          projectFilterExpanded = false;
          postProjectFilter("");
          renderTree();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        postProjectFilter(projectFilterQuery);
      }
    });
    clearBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      input.value = "";
      projectFilterQuery = "";
      syncClear();
      input.focus();
      postProjectFilter("");
    });
    row.addEventListener("click", (e) => {
      if (e.target !== input && e.target !== clearBtn) {
        input.focus();
      }
    });
    pushTreeRow(row);
  }

  function renderSectionHeader(id, label, iconName, countText, moveMeta, helpText, options = {}) {
    const expanded = !collapsedSections[id];
    const filterActive = Boolean(options.filterActive);
    const key = `sec:${id}`;
    const sig = rowSig(
      expanded ? 1 : 0,
      label,
      iconName,
      countText || "",
      moveMeta ? moveMeta.kind : "",
      moveMeta && moveMeta.canUp ? 1 : 0,
      moveMeta && moveMeta.canDown ? 1 : 0,
      helpText || "",
      filterActive ? 1 : 0
    );
    const reused = reusableRow(key, sig);
    if (reused) {
      return { row: reused, expanded };
    }
    const row = createRowShell(0, {
      collapsible: true,
      expanded,
      extraClass: "section-row"
    });
    row.dataset.key = key;
    row.dataset.sig = sig;
    const icon = document.createElement("span");
    icon.className = "row-codicon";
    icon.appendChild(svgIcon(iconName));
    row.appendChild(icon);

    const main = document.createElement("div");
    main.className = "row-main";
    const labelEl = document.createElement("span");
    labelEl.className = "row-label";
    labelEl.textContent = label;
    main.appendChild(labelEl);
    if (helpText) {
      main.appendChild(createHelpBtn(helpText));
    }
    if (options.onFilter) {
      main.appendChild(
        createIconBtn(
          "filter",
          uiStrings.filterProjects || "Filter Projects",
          options.onFilter,
          `icon-btn row-filter-btn${filterActive ? " active" : ""}`
        )
      );
    }
    row.appendChild(main);

    if (countText) {
      const badges = document.createElement("span");
      badges.className = "row-badges";
      const count = document.createElement("span");
      count.className = "badge-count";
      count.textContent = countText;
      badges.appendChild(count);
      row.appendChild(badges);
    }

    if (moveMeta) {
      const actionsWrap = document.createElement("div");
      actionsWrap.className = "row-actions";
      if (moveMeta.canUp) {
        actionsWrap.appendChild(
          createIconBtn(
            "arrowUp",
            uiStrings.moveSectionUp || "Move Section Up",
            () => vscode.postMessage({ type: "moveSection", section: moveMeta.kind, direction: "up" }),
            "row-action-btn"
          )
        );
      }
      if (moveMeta.canDown) {
        actionsWrap.appendChild(
          createIconBtn(
            "arrowDown",
            uiStrings.moveSectionDown || "Move Section Down",
            () => vscode.postMessage({ type: "moveSection", section: moveMeta.kind, direction: "down" }),
            "row-action-btn"
          )
        );
      }
      row.appendChild(actionsWrap);
    }

    row.addEventListener("click", () => {
      collapsedSections[id] = expanded;
      persistLocalState();
      renderTree();
    });

    return { row, expanded };
  }

  function renderWarnings(warnings) {
    let index = 0;
    for (const msg of warnings || []) {
      const key = `warn:${index}`;
      const sig = rowSig(msg);
      const reused = reusableRow(key, sig);
      if (!reused) {
        const el = document.createElement("div");
        el.className = "warning-banner";
        el.textContent = msg;
        el.dataset.key = key;
        el.dataset.sig = sig;
        pushTreeRow(el);
      } else {
        pushTreeRow(reused);
      }
      index++;
    }
  }

  function renderEmptyState(title, hint, keyScope = "global") {
    const key = `empty:${keyScope}`;
    const sig = rowSig(title, hint || "");
    const reused = reusableRow(key, sig);
    if (reused) {
      pushTreeRow(reused);
      return;
    }
    const box = document.createElement("div");
    box.className = "empty-state";
    const tEl = document.createElement("div");
    tEl.className = "empty-state-title";
    tEl.textContent = title;
    box.appendChild(tEl);
    if (hint) {
      const hEl = document.createElement("div");
      hEl.textContent = hint;
      box.appendChild(hEl);
    }
    box.dataset.key = key;
    box.dataset.sig = sig;
    pushTreeRow(box);
  }

  function renderSessionsTab() {
    const data = appState.sessionsTab;
    renderWarnings(data.warnings);
    const currentProjects = data.currentProjects || [];
    const order = data.sectionOrder || [
      "currentProjectRoot",
      "recentRoot",
      "favoritesRoot",
      "projectsRoot",
      "archivedRoot"
    ];
    const archivedCount = data.archived ? data.archived.totalCount : 0;
    if (
      data.recent.items.length === 0 &&
      currentProjects.length === 0 &&
      data.favorites.length === 0 &&
      data.projects.items.length === 0 &&
      !data.projects.filterText &&
      archivedCount === 0 &&
      !data.recent.emptyMessage
    ) {
      renderEmptyState(uiStrings.noSessions || "No sessions found", uiStrings.noSessionsHint);
      return;
    }

    const renderProjectList = (list, level = 1, markRootAsCurrent = false, scope = "") => {
      for (const proj of list) {
        const childScope = `${scope}:${proj.key}`;
        pushTreeRow(
          renderProjectRow(proj, level, {
            showCurrentBadge: markRootAsCurrent && level === 0,
            keyScope: scope
          })
        );
        if (proj.expanded) {
          if (proj.childProjects && proj.childProjects.length > 0) {
            renderProjectList(proj.childProjects, level + 1, false, childScope);
          }
          for (const s of proj.sessions) {
            pushTreeRow(renderSessionRow(s, level + 1, childScope));
          }
          if (proj.remaining > 0) {
            pushTreeRow(
              renderShowMoreRow(
                level + 1,
                proj.remaining,
                () => vscode.postMessage({ type: "showMore", target: "projectSessions", projectKey: proj.key }),
                `proj:${childScope}`
              )
            );
          }
        }
      }
    };

    order.forEach((sectionKind, index) => {
      const moveMeta = {
        kind: sectionKind,
        canUp: index > 0,
        canDown: index < order.length - 1
      };

      if (sectionKind === "recentRoot") {
        const { row, expanded } = renderSectionHeader(
          "sessions:recent",
          uiStrings.sectionRecent || "Recent Sessions",
          "clock",
          data.recent.items.length ? String(data.recent.items.length) : "",
          moveMeta,
          uiStrings.helpSectionRecent
        );
        pushTreeRow(row);
        if (expanded) {
          if (data.recent.emptyMessage && data.recent.items.length === 0) {
            renderEmptyState(data.recent.emptyMessage, uiStrings.noSessionsHint, "recent");
          } else {
            for (const s of data.recent.items) {
              pushTreeRow(renderSessionRow(s, 1, "recent"));
            }
            if (data.recent.remaining > 0) {
              pushTreeRow(
                renderShowMoreRow(
                  1,
                  data.recent.remaining,
                  () => vscode.postMessage({ type: "showMore", target: "recent" }),
                  "recent"
                )
              );
            }
          }
        }
      } else if (sectionKind === "currentProjectRoot") {
        if (currentProjects.length === 0) {
          return;
        }
        renderProjectList(currentProjects, 0, true, "cur");
      } else if (sectionKind === "favoritesRoot") {
        const { row, expanded } = renderSectionHeader(
          "sessions:favorites",
          uiStrings.sectionFavorites || "Favorite Projects",
          "star",
          data.favorites.length ? String(data.favorites.length) : "",
          moveMeta,
          uiStrings.helpSectionFavorites
        );
        pushTreeRow(row);
        if (expanded) {
          renderProjectList(data.favorites, 1, false, "fav");
        }
      } else if (sectionKind === "projectsRoot") {
        const projectsFilterText = String(data.projects.filterText || "");
        const projectCountText = projectsFilterText
          ? String(data.projects.totalMatches ?? data.projects.items.length)
          : data.projects.items.length
            ? String(data.projects.items.length)
            : "";
        const { row, expanded } = renderSectionHeader(
          "sessions:projects",
          uiStrings.sectionProjects || "Projects",
          "folder",
          projectCountText,
          moveMeta,
          uiStrings.helpSectionProjects,
          {
            filterActive: Boolean(projectsFilterText) || projectFilterExpanded,
            onFilter: toggleProjectsFilterInput
          }
        );
        pushTreeRow(row);
        if (expanded) {
          if (projectFilterExpanded || projectsFilterText) {
            renderProjectFilterRow();
          }
          if (projectsFilterText) {
            const totalMatches = Number(data.projects.totalMatches ?? data.projects.items.length);
            if (data.projects.items.length < totalMatches) {
              pushTreeRow(renderFilterHintRow(data.projects.items.length, totalMatches));
            }
          }
          if (projectsFilterText && data.projects.items.length === 0) {
            renderEmptyState(
              uiStrings.filterProjectsEmpty || "No projects match the filter",
              undefined,
              "projectsFilter"
            );
          }
          renderProjectList(data.projects.items, 1, false, "top");
          if (!projectsFilterText && data.projects.remaining > 0) {
            pushTreeRow(
              renderShowMoreRow(
                1,
                data.projects.remaining,
                () => vscode.postMessage({ type: "showMore", target: "projects" }),
                "projects"
              )
            );
          }
        }
      } else if (sectionKind === "archivedRoot") {
        const archived = data.archived || { projects: [], sessions: [], remaining: 0, totalCount: 0 };
        const { row, expanded } = renderSectionHeader(
          "sessions:archived",
          uiStrings.sectionArchived || "Archived",
          "archive",
          archived.totalCount ? String(archived.totalCount) : "",
          moveMeta,
          uiStrings.helpSectionArchived
        );
        pushTreeRow(row);
        if (expanded) {
          if (archived.projects.length === 0 && archived.sessions.length === 0) {
            renderEmptyState(
              archived.emptyMessage || uiStrings.noArchivedItems || "No archived items",
              uiStrings.noArchivedItemsHint,
              "archived"
            );
          } else {
            for (const proj of archived.projects) {
              const childScope = `arch:${proj.key}`;
              pushTreeRow(renderProjectRow(proj, 1, { keyScope: "arch" }));
              if (proj.expanded) {
                for (const s of proj.sessions) {
                  pushTreeRow(renderSessionRow(s, 2, childScope));
                }
                if (proj.remaining > 0) {
                  pushTreeRow(
                    renderShowMoreRow(
                      2,
                      proj.remaining,
                      () => vscode.postMessage({ type: "showMore", target: "projectSessions", projectKey: proj.key }),
                      `arch:${proj.key}`
                    )
                  );
                }
              }
            }
            for (const s of archived.sessions) {
              pushTreeRow(renderSessionRow(s, 1, "arch"));
            }
            if (archived.remaining > 0) {
              pushTreeRow(
                renderShowMoreRow(
                  1,
                  archived.remaining,
                  () => vscode.postMessage({ type: "showMore", target: "archived" }),
                  "archived"
                )
              );
            }
          }
        }
      }
    });
  }

  function renderGtdTab() {
    const data = appState.gtdTab;
    renderWarnings(data.warnings);
    if (data.emptyMessage) {
      renderEmptyState(data.emptyMessage, uiStrings.gtdEmptyHint || uiStrings.gtdEmpty);
    }

    for (const bucket of data.buckets || []) {
      const bucketKey = `gtd:${bucket.status}`;
      const bucketSig = rowSig(
        bucket.status || "",
        bucket.label || "",
        bucket.count ?? 0,
        bucket.expanded ? 1 : 0,
        bucket.status === "done" && bucket.count > 0 ? 1 : 0
      );
      const bucketReused = reusableRow(bucketKey, bucketSig);
      if (bucketReused) {
        pushTreeRow(bucketReused);
      } else {
        const row = createRowShell(0, {
          collapsible: bucket.count > 0,
          expanded: bucket.expanded
        });
        row.dataset.key = bucketKey;
        row.dataset.sig = bucketSig;
        const icon = document.createElement("span");
      icon.className = "row-codicon";
      icon.appendChild(svgIcon("tag"));
      row.appendChild(icon);

      const main = document.createElement("div");
      main.className = "row-main";
      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = bucket.label;
      main.appendChild(label);
      row.appendChild(main);

      const badges = document.createElement("span");
      badges.className = "row-badges";
      const count = document.createElement("span");
      count.className = "badge-count";
      count.textContent = String(bucket.count);
      badges.appendChild(count);
      row.appendChild(badges);

      if (bucket.status === "done" && bucket.count > 0) {
        const actionsWrap = document.createElement("div");
        actionsWrap.className = "row-actions";
        actionsWrap.appendChild(
          createIconBtn(
            "clearAll",
            uiStrings.clearDoneGtdStatus || "Clear @done GTD Status",
            () => vscode.postMessage({ type: "clearGtdStatus", status: "done" }),
            "row-action-btn"
          )
        );
        row.appendChild(actionsWrap);

        row.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          showContextMenu(
            [
              {
                id: "clearDoneGtdStatus",
                icon: "clearAll",
                label: uiStrings.clearDoneGtdStatus || "Clear @done GTD Status",
                onSelect: () => vscode.postMessage({ type: "clearGtdStatus", status: "done" })
              }
            ],
            e.clientX,
            e.clientY,
            row
          );
        });
      }

      if (bucket.count > 0) {
        row.addEventListener("click", () => {
          vscode.postMessage({
            type: "toggleGtdStatus",
            status: bucket.status,
            expanded: !bucket.expanded
          });
        });
      }
        pushTreeRow(row);
      }

      if (bucket.expanded) {
        for (const entry of bucket.items || []) {
          if (entry && entry.kind === "note" && entry.note) {
            pushTreeRow(renderNoteRow(entry.note, 1, bucketKey));
          } else if (entry && entry.kind === "session" && entry.session) {
            pushTreeRow(renderSessionRow(entry.session, 1, bucketKey));
          }
        }
        if (bucket.remaining > 0) {
          pushTreeRow(
            renderShowMoreRow(
              1,
              bucket.remaining,
              () => vscode.postMessage({ type: "showMore", target: "gtdStatus", status: bucket.status }),
              `gtd:${bucket.status}`
            )
          );
        }
      }
    }
  }

  function buildNoteMenuItems(note) {
    const items = [
      {
        id: "openNote",
        icon: "note",
        label: uiStrings.openNote || "Open Note",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "openNote", noteId: note.noteId })
      },
      {
        id: "setNoteGtdStatus",
        icon: "tag",
        label: uiStrings.setNoteGtdStatus || "Set Note GTD Status…",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "setNoteGtdStatus", noteId: note.noteId })
      },
      {
        id: "renameNote",
        icon: "edit",
        label: uiStrings.renameNote || "Rename Note",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "renameNote", noteId: note.noteId })
      }
    ];
    if (!note.isTodolist) {
      items.push({
        id: "moveNote",
        icon: "folderOpen",
        label: uiStrings.moveNote || "Move Note…",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "moveNote", noteId: note.noteId })
      });
    }
    items.push(
      { separator: true },
      note.archived
        ? {
            id: "unarchiveNote",
            icon: "archive",
            label: uiStrings.unarchiveNote || "Unarchive Note",
            onSelect: () =>
              vscode.postMessage({ type: "noteAction", action: "unarchiveNote", noteId: note.noteId })
          }
        : {
            id: "archiveNote",
            icon: "archive",
            label: uiStrings.archiveNote || "Archive Note",
            onSelect: () =>
              vscode.postMessage({ type: "noteAction", action: "archiveNote", noteId: note.noteId })
          },
      { separator: true },
      {
        id: "revealNoteInOS",
        icon: "folder",
        label: uiStrings.revealNoteInOS || "Reveal Note in File Explorer",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "revealNoteInOS", noteId: note.noteId })
      },
      {
        id: "copyNotePath",
        icon: "copy",
        label: uiStrings.copyNotePath || "Copy Note Path",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "copyNotePath", noteId: note.noteId })
      },
      {
        id: "sendNoteToHerdr",
        icon: "terminal",
        label: uiStrings.sendNoteToHerdr || "Insert Note Reference (@path) into Session",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "sendNoteToHerdr", noteId: note.noteId })
      },
      {
        id: "importNotes",
        icon: "importIcon",
        label: uiStrings.importNotes || "Import Markdown Notes…",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "importNotes", noteId: note.noteId })
      },
      { separator: true },
      {
        id: "deleteNote",
        icon: "trash",
        label: uiStrings.deleteNote || "Delete Note",
        onSelect: () => vscode.postMessage({ type: "noteAction", action: "deleteNote", noteId: note.noteId })
      }
    );
    return items;
  }

  function buildNoteDirectoryMenuItems(opts) {
    const items = [];
    if (!opts.archived) {
      items.push(
        {
          id: "newNote",
          icon: "plus",
          label: uiStrings.newNote || "New Note…",
          onSelect: () =>
            vscode.postMessage(
              Object.assign({ type: "noteAction", action: "newNote" }, opts.ownerPayload)
            )
        },
        {
          id: "newNoteFolder",
          icon: "folderPlus",
          label: uiStrings.newNoteFolder || "New Folder…",
          onSelect: () =>
            vscode.postMessage(
              Object.assign({ type: "noteAction", action: "newNoteFolder" }, opts.ownerPayload)
            )
        },
        {
          id: "importNotes",
          icon: "importIcon",
          label: uiStrings.importNotes || "Import Markdown Notes…",
          onSelect: () =>
            vscode.postMessage(
              Object.assign({ type: "noteAction", action: "importNotes" }, opts.ownerPayload)
            )
        }
      );
      if (!opts.isOwnerRoot) {
        items.push({
          id: "renameNoteFolder",
          icon: "edit",
          label: uiStrings.renameNoteFolder || "Rename Folder",
          onSelect: () =>
            vscode.postMessage({
              type: "noteAction",
              action: "renameNoteFolder",
              relDir: opts.relDir
            })
        });
      }
      if (opts.canArchive !== false) {
        items.push(
          { separator: true },
          {
            id: "archiveNoteFolder",
            icon: "archive",
            label: uiStrings.archiveNoteFolder || "Archive Folder",
            onSelect: () =>
              vscode.postMessage({
                type: "noteAction",
                action: "archiveNoteFolder",
                relDir: opts.relDir
              })
          }
        );
      }
    } else if (opts.canArchive !== false) {
      items.push({
        id: "unarchiveNoteFolder",
        icon: "archive",
        label: uiStrings.unarchiveNoteFolder || "Unarchive Folder",
        onSelect: () =>
          vscode.postMessage({
            type: "noteAction",
            action: "unarchiveNoteFolder",
            relDir: opts.relDir
          })
      });
    }
    if (!opts.isOwnerRoot) {
      items.push(
        { separator: true },
        {
          id: "deleteNoteFolder",
          icon: "trash",
          label: uiStrings.deleteNoteFolder || "Delete Folder",
          onSelect: () =>
            vscode.postMessage({
              type: "noteAction",
              action: "deleteNoteFolder",
              relDir: opts.relDir
            })
        }
      );
    }
    return items;
  }

  function renderNoteRow(note, level, keyScope = "") {
    const key = `note:${keyScope}:${note.noteId}`;
    const sig = rowSig(
      level,
      note.noteId,
      note.filename || "",
      note.gtdStatusLabel || "",
      note.updatedLabel || "",
      note.archived ? 1 : 0,
      note.tooltip || ""
    );
    const reused = reusableRow(key, sig);
    if (reused) {
      return reused;
    }
    const row = createRowShell(level, {
      collapsible: false,
      tooltip: note.tooltip,
      extraClass: note.archived ? "archived-row" : ""
    });
    row.dataset.key = key;
    row.dataset.sig = sig;
    const icon = document.createElement("span");
    icon.className = "row-codicon";
    icon.appendChild(svgIcon(note.archived ? "archive" : "note"));
    row.appendChild(icon);

    const main = document.createElement("div");
    main.className = "row-main";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = note.filename;
    main.appendChild(label);

    const descText = [note.gtdStatusLabel, note.updatedLabel].filter(Boolean).join(" · ");
    if (descText) {
      const desc = document.createElement("span");
      desc.className = "row-desc";
      desc.textContent = descText;
      main.appendChild(desc);
    }
    row.appendChild(main);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "row-actions";
    actionsWrap.appendChild(
      createIconBtn(
        "archive",
        note.archived
          ? uiStrings.unarchiveNote || "Unarchive Note"
          : uiStrings.archiveNote || "Archive Note",
        () =>
          vscode.postMessage({
            type: "noteAction",
            action: note.archived ? "unarchiveNote" : "archiveNote",
            noteId: note.noteId
          }),
        "row-action-btn"
      )
    );
    actionsWrap.appendChild(
      createIconBtn(
        "tag",
        uiStrings.setNoteGtdStatus || "Set Note GTD Status…",
        () => vscode.postMessage({ type: "noteAction", action: "setNoteGtdStatus", noteId: note.noteId }),
        "row-action-btn"
      )
    );
    actionsWrap.appendChild(
      createIconBtn(
        "edit",
        uiStrings.renameNote || "Rename Note",
        () => vscode.postMessage({ type: "noteAction", action: "renameNote", noteId: note.noteId }),
        "row-action-btn"
      )
    );
    actionsWrap.appendChild(
      createIconBtn(
        "more",
        uiStrings.moreActions || "More actions",
        (_e, btn) => showContextMenuFromButton(buildNoteMenuItems(note), btn, row),
        "row-action-btn"
      )
    );
    row.appendChild(actionsWrap);

    row.addEventListener("click", () => {
      closeMenus();
      vscode.postMessage({ type: "noteAction", action: "openNote", noteId: note.noteId });
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(buildNoteMenuItems(note), e.clientX, e.clientY, row);
    });
    return row;
  }

  function renderNotesFolderGroup(folder, level, keyScope = "") {
    const groupKey = `notes:dir:${folder.archived ? "archived:" : ""}${folder.relDir}`;
    const expanded = Boolean(expandedNoteGroups[groupKey]);
    const key = `nfold:${keyScope}:${folder.archived ? "archived:" : ""}${folder.relDir}`;
    const sig = rowSig(
      level,
      folder.name || "",
      (folder.folders ? folder.folders.length : 0) + (folder.notes ? folder.notes.length : 0),
      expanded ? 1 : 0,
      folder.archived ? 1 : 0
    );
    const reused = reusableRow(key, sig);
    if (reused) {
      pushTreeRow(reused);
      renderNoteFolderChildren(folder, level, keyScope, expanded);
      return;
    }
    const row = createRowShell(level, {
      collapsible: true,
      expanded,
      extraClass: folder.archived ? "archived-row" : ""
    });
    row.dataset.key = key;
    row.dataset.sig = sig;
    const icon = document.createElement("span");
    icon.className = "row-codicon";
    icon.appendChild(svgIcon(folder.archived ? "archive" : "folder"));
    row.appendChild(icon);

    const main = document.createElement("div");
    main.className = "row-main";
    const labelEl = document.createElement("span");
    labelEl.className = "row-label";
    labelEl.textContent = folder.name;
    main.appendChild(labelEl);
    row.appendChild(main);

    const itemCount = (folder.folders ? folder.folders.length : 0) + (folder.notes ? folder.notes.length : 0);
    const badges = document.createElement("span");
    badges.className = "row-badges";
    const count = document.createElement("span");
    count.className = "badge-count";
    count.textContent = String(itemCount);
    badges.appendChild(count);
    row.appendChild(badges);

    const menuOpts = {
      relDir: folder.relDir,
      archived: Boolean(folder.archived),
      isOwnerRoot: false,
      canArchive: true,
      ownerPayload: { ownerKind: "folder", relDir: folder.relDir }
    };

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "row-actions";
    if (!folder.archived) {
      actionsWrap.appendChild(
        createIconBtn(
          "plus",
          uiStrings.newNote || "New Note…",
          () => vscode.postMessage({ type: "noteAction", action: "newNote", relDir: folder.relDir }),
          "row-action-btn"
        )
      );
      actionsWrap.appendChild(
        createIconBtn(
          "folderPlus",
          uiStrings.newNoteFolder || "New Folder…",
          () => vscode.postMessage({ type: "noteAction", action: "newNoteFolder", relDir: folder.relDir }),
          "row-action-btn"
        )
      );
    } else {
      actionsWrap.appendChild(
        createIconBtn(
          "archive",
          uiStrings.unarchiveNoteFolder || "Unarchive Folder",
          () =>
            vscode.postMessage({
              type: "noteAction",
              action: "unarchiveNoteFolder",
              relDir: folder.relDir
            }),
          "row-action-btn"
        )
      );
    }
    actionsWrap.appendChild(
      createIconBtn(
        "more",
        uiStrings.moreActions || "More actions",
        (_e, btn) => showContextMenuFromButton(buildNoteDirectoryMenuItems(menuOpts), btn, row),
        "row-action-btn"
      )
    );
    row.appendChild(actionsWrap);

    row.addEventListener("click", () => {
      expandedNoteGroups[groupKey] = !expanded;
      persistLocalState();
      renderTree();
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(buildNoteDirectoryMenuItems(menuOpts), e.clientX, e.clientY, row);
    });
    pushTreeRow(row);
    renderNoteFolderChildren(folder, level, keyScope, expanded);
  }

  function renderNoteFolderChildren(folder, level, keyScope, expanded) {
    if (!expanded) {
      return;
    }
    const childScope = `${keyScope ? keyScope + ":" : ""}${folder.relDir}`;
    for (const childFolder of folder.folders || []) {
      renderNotesFolderGroup(childFolder, level + 1, childScope);
    }
    for (const note of folder.notes || []) {
      pushTreeRow(renderNoteRow(note, level + 1, keyScope));
    }
  }

  function renderNotesOwnerGroup(groupKey, level, label, subtitle, iconName, folders, notes, ownerPayload, archived) {
    const expanded = Boolean(expandedNoteGroups[groupKey]);
    const key = `nown:${groupKey}`;
    const sig = rowSig(
      level,
      label || "",
      subtitle || "",
      iconName || "",
      (folders ? folders.length : 0) + (notes ? notes.length : 0),
      expanded ? 1 : 0,
      archived ? 1 : 0
    );
    const reused = reusableRow(key, sig);
    if (reused) {
      pushTreeRow(reused);
      if (expanded) {
        for (const childFolder of folders || []) {
          renderNotesFolderGroup(childFolder, level + 1, groupKey);
        }
        for (const note of notes || []) {
          pushTreeRow(renderNoteRow(note, level + 1, groupKey));
        }
      }
      return;
    }
    const row = createRowShell(level, {
      collapsible: true,
      expanded,
      extraClass: archived ? "archived-row" : ""
    });
    row.dataset.key = key;
    row.dataset.sig = sig;
    const icon = document.createElement("span");
    icon.className = "row-codicon";
    icon.appendChild(svgIcon(archived ? "archive" : iconName));
    row.appendChild(icon);

    const main = document.createElement("div");
    main.className = "row-main";
    const labelEl = document.createElement("span");
    labelEl.className = "row-label";
    labelEl.textContent = label;
    main.appendChild(labelEl);
    if (subtitle) {
      const desc = document.createElement("span");
      desc.className = "row-desc";
      desc.textContent = subtitle;
      main.appendChild(desc);
    }
    row.appendChild(main);

    const badges = document.createElement("span");
    badges.className = "row-badges";
    const count = document.createElement("span");
    count.className = "badge-count";
    count.textContent = String((folders ? folders.length : 0) + (notes ? notes.length : 0));
    badges.appendChild(count);
    row.appendChild(badges);

    const menuOpts = {
      relDir: ownerPayload.relDir,
      archived: Boolean(archived),
      isOwnerRoot: true,
      canArchive: Boolean(ownerPayload.relDir),
      ownerPayload
    };

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "row-actions";
    if (!archived) {
      actionsWrap.appendChild(
        createIconBtn(
          "plus",
          ownerPayload.ownerKind === "project"
            ? uiStrings.newProjectNote || "New Project Note"
            : uiStrings.newSessionNote || "New Session Note",
          () => vscode.postMessage(Object.assign({ type: "noteAction", action: "newNote" }, ownerPayload)),
          "row-action-btn"
        )
      );
      actionsWrap.appendChild(
        createIconBtn(
          "folderPlus",
          uiStrings.newNoteFolder || "New Folder…",
          () =>
            vscode.postMessage(
              Object.assign({ type: "noteAction", action: "newNoteFolder" }, ownerPayload)
            ),
          "row-action-btn"
        )
      );
    } else {
      actionsWrap.appendChild(
        createIconBtn(
          "archive",
          uiStrings.unarchiveNoteFolder || "Unarchive Folder",
          () =>
            vscode.postMessage({
              type: "noteAction",
              action: "unarchiveNoteFolder",
              relDir: ownerPayload.relDir
            }),
          "row-action-btn"
        )
      );
    }
    actionsWrap.appendChild(
      createIconBtn(
        "more",
        uiStrings.moreActions || "More actions",
        (_e, btn) => showContextMenuFromButton(buildNoteDirectoryMenuItems(menuOpts), btn, row),
        "row-action-btn"
      )
    );
    row.appendChild(actionsWrap);

    row.addEventListener("click", () => {
      expandedNoteGroups[groupKey] = !expanded;
      persistLocalState();
      renderTree();
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      showContextMenu(buildNoteDirectoryMenuItems(menuOpts), e.clientX, e.clientY, row);
    });
    pushTreeRow(row);

    if (expanded) {
      const childScope = groupKey;
      for (const childFolder of folders || []) {
        renderNotesFolderGroup(childFolder, level + 1, childScope);
      }
      for (const note of notes || []) {
        pushTreeRow(renderNoteRow(note, level + 1, groupKey));
      }
    }
  }

  function renderNotesTab() {
    const data = appState.notesTab;
    if (data.emptyKind === "empty") {
      renderEmptyState(uiStrings.notesEmpty || "No notes yet", uiStrings.notesEmptyHint);
      return;
    }
    if (data.emptyKind === "filterEmpty") {
      renderEmptyState(uiStrings.notesFilterEmpty || "No notes match the filter");
      return;
    }

    if (data.hasLibraryRoot) {
      const libKey = "nlib";
      const libExpanded = Boolean(expandedNoteGroups["notes:library"]);
      const libSig = rowSig(
        uiStrings.notesLibrary || "Library",
        (data.libraryFolders ? data.libraryFolders.length : 0) + data.libraryNotes.length,
        libExpanded ? 1 : 0
      );
      let libRow = reusableRow(libKey, libSig);
      if (!libRow) {
      libRow = createRowShell(0, {
        collapsible: true,
        expanded: libExpanded,
        extraClass: "section-row"
      });
      const icon = document.createElement("span");
      icon.className = "row-codicon";
      icon.appendChild(svgIcon("note"));
      libRow.appendChild(icon);

      const main = document.createElement("div");
      main.className = "row-main";
      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = uiStrings.notesLibrary || "Library";
      main.appendChild(label);
      if (uiStrings.helpNotesLibrary) {
        main.appendChild(createHelpBtn(uiStrings.helpNotesLibrary));
      }
      libRow.appendChild(main);

      const badges = document.createElement("span");
      badges.className = "row-badges";
      const count = document.createElement("span");
      count.className = "badge-count";
      count.textContent = String(
        (data.libraryFolders ? data.libraryFolders.length : 0) + data.libraryNotes.length
      );
      badges.appendChild(count);
      libRow.appendChild(badges);

      const libMenuOpts = {
        relDir: "library",
        archived: false,
        isOwnerRoot: true,
        canArchive: false,
        ownerPayload: { ownerKind: "libraryRoot" }
      };

      const actionsWrap = document.createElement("div");
      actionsWrap.className = "row-actions";
      actionsWrap.appendChild(
        createIconBtn(
          "plus",
          uiStrings.newNote || "New Note…",
          () => vscode.postMessage({ type: "noteAction", action: "newNote", ownerKind: "libraryRoot" }),
          "row-action-btn"
        )
      );
      actionsWrap.appendChild(
        createIconBtn(
          "folderPlus",
          uiStrings.newNoteFolder || "New Folder…",
          () =>
            vscode.postMessage({
              type: "noteAction",
              action: "newNoteFolder",
              ownerKind: "libraryRoot"
            }),
          "row-action-btn"
        )
      );
      actionsWrap.appendChild(
        createIconBtn(
          "importIcon",
          uiStrings.importNotes || "Import Markdown Notes…",
          () => vscode.postMessage({ type: "noteAction", action: "importNotes", ownerKind: "libraryRoot" }),
          "row-action-btn"
        )
      );
      libRow.appendChild(actionsWrap);

      libRow.dataset.key = libKey;
      libRow.dataset.sig = libSig;
      libRow.addEventListener("click", () => {
        expandedNoteGroups["notes:library"] = !expandedNoteGroups["notes:library"];
        persistLocalState();
        renderTree();
      });
      libRow.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        showContextMenu(buildNoteDirectoryMenuItems(libMenuOpts), e.clientX, e.clientY, libRow);
      });
      }

      pushTreeRow(libRow);

      if (libExpanded) {
        for (const folder of data.libraryFolders || []) {
          renderNotesFolderGroup(folder, 1, "nlib");
        }
        for (const note of data.libraryNotes) {
          pushTreeRow(renderNoteRow(note, 1, "nlib"));
        }
      }
    }

    const projSection = renderSectionHeader(
      "notes:projects",
      uiStrings.notesProjects || "Projects",
      "folder",
      data.projectGroups.length ? String(data.projectGroups.length) : "",
      undefined,
      uiStrings.helpNotesProjects
    );
    pushTreeRow(projSection.row);
    if (projSection.expanded) {
      for (const grp of data.projectGroups) {
        renderNotesOwnerGroup(
          `notes:proj:${grp.relDir || grp.projectPath}`,
          1,
          grp.displayName,
          "",
          "folder",
          grp.folders,
          grp.notes,
          { ownerKind: "project", projectPath: grp.projectPath, relDir: grp.relDir },
          false
        );
      }
    }

    const sessSection = renderSectionHeader(
      "notes:sessions",
      uiStrings.notesSessions || "Sessions",
      "chat",
      data.sessionGroups.length ? String(data.sessionGroups.length) : "",
      undefined,
      uiStrings.helpNotesSessions
    );
    pushTreeRow(sessSection.row);
    if (sessSection.expanded) {
      for (const grp of data.sessionGroups) {
        renderNotesOwnerGroup(
          `notes:sess:${grp.relDir || `${grp.provider}:${grp.sessionId}`}`,
          1,
          grp.title,
          grp.subtitle,
          "chat",
          grp.folders,
          grp.notes,
          {
            ownerKind: "session",
            provider: grp.provider,
            sessionId: grp.sessionId,
            projectPath: grp.projectPath,
            relDir: grp.relDir
          },
          false
        );
      }
    }

    const archived = data.archived || { projects: [], sessions: [], folders: [], notes: [], totalCount: 0 };
    if (archived.totalCount > 0) {
      const archSection = renderSectionHeader(
        "notes:archived",
        uiStrings.sectionArchived || "Archived",
        "archive",
        String(archived.totalCount),
        undefined,
        uiStrings.helpNotesArchived
      );
      pushTreeRow(archSection.row);
      if (archSection.expanded) {
        for (const grp of archived.projects || []) {
          renderNotesOwnerGroup(
            `notes:proj:archived:${grp.relDir || grp.projectPath}`,
            1,
            grp.displayName,
            "",
            "folder",
            grp.folders,
            grp.notes,
            { ownerKind: "project", projectPath: grp.projectPath, relDir: grp.relDir },
            true
          );
        }
        for (const grp of archived.sessions || []) {
          renderNotesOwnerGroup(
            `notes:sess:archived:${grp.relDir || `${grp.provider}:${grp.sessionId}`}`,
            1,
            grp.title,
            grp.subtitle,
            "chat",
            grp.folders,
            grp.notes,
            {
              ownerKind: "session",
              provider: grp.provider,
              sessionId: grp.sessionId,
              projectPath: grp.projectPath,
              relDir: grp.relDir
            },
            true
          );
        }
        for (const folder of archived.folders || []) {
          renderNotesFolderGroup(folder, 1, "narch");
        }
        for (const note of archived.notes || []) {
          pushTreeRow(renderNoteRow(note, 1, "narch"));
        }
      }
    }
  }

  function renderTree() {
    refreshStaticRev();
    const focusedFilterInput =
      document.activeElement &&
      document.activeElement.classList &&
      document.activeElement.classList.contains("project-filter-input")
        ? document.activeElement
        : null;
    const filterCaret = focusedFilterInput
      ? [focusedFilterInput.selectionStart, focusedFilterInput.selectionEnd]
      : null;
    treeRows = [];
    existingRowByKey = new Map();
    for (const child of treeRootEl.children) {
      const key = child.dataset && child.dataset.key;
      if (key && !existingRowByKey.has(key)) {
        existingRowByKey.set(key, child);
      }
    }
    if (appState && document.hidden === true) {
      pendingHiddenRender = true;
      return;
    }
    if (!appState) {
      renderEmptyState(uiStrings.loading || "Loading…");
    } else {
      const activeTab = appState.activeTab === "acp" ? "sessions" : appState.activeTab;
      if (activeTab === "sessions") {
        renderSessionsTab();
      } else if (activeTab === "gtd") {
        renderGtdTab();
      } else if (activeTab === "notes") {
        renderNotesTab();
      }
    }
    commitTreeRows();
    if (projectFilterFocusRequested) {
      const filterInput = treeRootEl.querySelector(".project-filter-input");
      if (filterInput) {
        projectFilterFocusRequested = false;
        filterInput.focus();
      }
    } else if (focusedFilterInput) {
      const filterInput = treeRootEl.querySelector(".project-filter-input");
      if (filterInput && document.activeElement !== filterInput) {
        filterInput.focus({ preventScroll: true });
        if (filterCaret && typeof filterInput.setSelectionRange === "function") {
          filterInput.setSelectionRange(filterCaret[0], filterCaret[1]);
        }
      }
    }
  }

  function renderMcpPromoBanner() {
    if (!mcpPromoBannerEl) {
      return;
    }
    const visible = Boolean(appState && appState.mcpPromo && appState.mcpPromo.visible);
    if (!visible) {
      mcpPromoBannerEl.classList.add("hidden");
      mcpPromoBannerEl.innerHTML = "";
      return;
    }

    mcpPromoBannerEl.classList.remove("hidden");
    mcpPromoBannerEl.innerHTML = "";

    const header = document.createElement("div");
    header.className = "mcp-promo-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "mcp-promo-title-wrap";
    titleWrap.appendChild(svgIcon("sparkle"));
    const titleText = document.createElement("span");
    titleText.className = "mcp-promo-title-text";
    titleText.textContent = uiStrings.mcpPromoTitle || "Local MCP Ready";
    titleWrap.appendChild(titleText);

    const dismissLabel = uiStrings.mcpPromoDismiss || "Dismiss Local MCP notice";
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "mcp-promo-dismiss";
    dismissBtn.textContent = "×";
    dismissBtn.setAttribute("aria-label", dismissLabel);
    dismissBtn.dataset.tooltip = dismissLabel;
    dismissBtn.addEventListener("mouseenter", () => scheduleTooltipFor(dismissBtn, dismissLabel));
    dismissBtn.addEventListener("mouseleave", hideTooltip);
    dismissBtn.addEventListener("click", () => {
      hideTooltip();
      vscode.postMessage({ type: "dismissMcpPromo" });
    });

    header.appendChild(titleWrap);
    header.appendChild(dismissBtn);

    const body = document.createElement("p");
    body.className = "mcp-promo-body";
    body.textContent =
      uiStrings.mcpPromoBody ||
      "Let Claude Code, Codex, Cursor & more search your local sessions, GTD & notes — works offline even when VS Code is closed.";

    const actions = document.createElement("div");
    actions.className = "mcp-promo-actions";

    const setupBtn = document.createElement("button");
    setupBtn.type = "button";
    setupBtn.className = "mcp-promo-btn mcp-promo-btn-primary";
    setupBtn.textContent = uiStrings.mcpPromoConfigure || "Set Up MCP…";
    setupBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "configureMcp" });
    });

    const learnBtn = document.createElement("button");
    learnBtn.type = "button";
    learnBtn.className = "mcp-promo-btn mcp-promo-btn-secondary";
    learnBtn.textContent = uiStrings.mcpPromoLearnMore || "Details";
    learnBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "openMcpSettings" });
    });

    actions.appendChild(setupBtn);
    actions.appendChild(learnBtn);

    mcpPromoBannerEl.appendChild(header);
    mcpPromoBannerEl.appendChild(body);
    mcpPromoBannerEl.appendChild(actions);
  }

  // Chrome (tabs/toolbar/kind bar/status bar/banner/promo) only depends on the
  // fields below + uiStrings/staticRevToken, so identical renders skip it.
  let lastChromeSig = null;

  function computeChromeSig() {
    const tab = appState.activeTab === "acp" ? "sessions" : appState.activeTab;
    return `${staticRevToken}|${JSON.stringify([
      tab,
      appState.sessionKindFilter || "all",
      appState.currentProjectFilter || null,
      appState.longChatStatus || null,
      appState.activeStatus ? appState.activeStatus.summary || null : null,
      appState.mcpPromo || null,
      appState.capabilities || null,
      (appState.notesTab && appState.notesTab.filterText) || ""
    ])}`;
  }

  let whatsNewSanitizeHookRegistered = false;

  function ensureWhatsNewSanitizeHook() {
    if (whatsNewSanitizeHookRegistered || typeof DOMPurify === "undefined" || typeof DOMPurify.addHook !== "function") {
      return;
    }
    whatsNewSanitizeHookRegistered = true;
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A" && node.hasAttribute("href")) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    });
  }

  function renderWhatsNewMarkdown(markdown) {
    if (typeof marked === "undefined" || typeof DOMPurify === "undefined") {
      return null;
    }
    try {
      ensureWhatsNewSanitizeHook();
      const html = marked.parse(markdown || "", { gfm: true, breaks: false });
      return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    } catch {
      return null;
    }
  }

  function hideWhatsNewOverlay() {
    if (!whatsNewOverlayEl) {
      return;
    }
    whatsNewOverlayEl.classList.add("hidden");
  }

  function renderWhatsNewOverlay() {
    if (!whatsNewOverlayEl) {
      return;
    }
    const notice = appState && appState.whatsNew;
    if (
      !notice ||
      !Array.isArray(notice.releases) ||
      notice.releases.length === 0 ||
      notice.id === dismissedWhatsNewId
    ) {
      hideWhatsNewOverlay();
      return;
    }
    if (renderedWhatsNewId !== notice.id) {
      renderedWhatsNewId = notice.id;
      if (whatsNewTitleEl) {
        whatsNewTitleEl.textContent = uiStrings.whatsNewTitle || "What's New";
      }
      if (whatsNewVersionEl) {
        whatsNewVersionEl.textContent = "v" + (notice.version || "");
      }
      if (whatsNewDismissEl) {
        whatsNewDismissEl.textContent = uiStrings.whatsNewDismiss || "Got it";
      }
      if (whatsNewSupportEl) {
        whatsNewSupportEl.textContent = uiStrings.whatsNewSupport || "Support the Author";
      }
      if (whatsNewCloseEl) {
        whatsNewCloseEl.setAttribute("aria-label", uiStrings.whatsNewDismiss || "Got it");
      }
      if (whatsNewBodyEl) {
        whatsNewBodyEl.innerHTML = "";
        if (notice.herdr && typeof notice.herdr === "object") {
          const warning = document.createElement("section");
          warning.className = "whats-new-herdr-warning";
          warning.setAttribute("role", "alert");

          const title = document.createElement("div");
          title.className = "whats-new-herdr-title";
          title.textContent = typeof notice.herdr.title === "string" ? notice.herdr.title : "";
          warning.appendChild(title);

          const detail = document.createElement("div");
          detail.className = "whats-new-herdr-detail";
          detail.textContent = typeof notice.herdr.detail === "string" ? notice.herdr.detail : "";
          warning.appendChild(detail);

          const actions = Array.isArray(notice.herdr.actions) ? notice.herdr.actions : [];
          if (actions.length > 0) {
            const actionRow = document.createElement("div");
            actionRow.className = "whats-new-herdr-actions";
            for (const action of actions) {
              if (!action || typeof action.id !== "string") {
                continue;
              }
              const button = document.createElement("button");
              button.type = "button";
              button.className = "whats-new-herdr-action-btn";
              button.textContent = typeof action.label === "string" ? action.label : "";
              button.addEventListener("click", () => {
                vscode.postMessage({ type: "herdrRecommendAction", action: action.id });
              });
              actionRow.appendChild(button);
            }
            warning.appendChild(actionRow);
          }
          whatsNewBodyEl.appendChild(warning);
        }
        for (const release of notice.releases) {
          const section = document.createElement("section");
          section.className = "whats-new-release";
          if (notice.releases.length > 1) {
            const title = document.createElement("h3");
            title.className = "whats-new-release-title";
            title.textContent = "v" + release.version;
            section.appendChild(title);
          }
          const body = document.createElement("div");
          body.className = "whats-new-release-body";
          const markdown = typeof release.markdown === "string" ? release.markdown : "";
          const html = renderWhatsNewMarkdown(markdown);
          if (html !== null) {
            body.innerHTML = html;
            body.classList.add("markdown-body");
          } else {
            body.textContent = release.body || "";
          }
          section.appendChild(body);
          whatsNewBodyEl.appendChild(section);
        }
        whatsNewBodyEl.scrollTop = 0;
      }
    }
    whatsNewOverlayEl.classList.remove("hidden");
  }

  function dismissWhatsNew() {
    const id = appState && appState.whatsNew ? appState.whatsNew.id : null;
    if (id !== null && id !== undefined) {
      dismissedWhatsNewId = id;
    }
    hideWhatsNewOverlay();
    vscode.postMessage({ type: "dismissWhatsNew" });
  }

  function renderAll() {
    if (!appState) {
      return;
    }
    if (document.hidden === true) {
      pendingHiddenRender = true;
      return;
    }
    pendingHiddenRender = false;
    refreshStaticRev();
    const chromeSig = computeChromeSig();
    if (chromeSig !== lastChromeSig) {
      lastChromeSig = chromeSig;
      renderLongChatBar();
      renderTabs();
      renderToolbar();
      renderSessionKindBar();
      renderActiveStatusBar();
      renderFilterBanner();
      renderMcpPromoBanner();
    }
    renderTree();
    renderWhatsNewOverlay();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden !== true && pendingHiddenRender) {
      pendingHiddenRender = false;
      renderAll();
    }
  });

  function clearStartupRecoveryTimers() {
    if (readyRetryTimer) {
      clearTimeout(readyRetryTimer);
      readyRetryTimer = null;
    }
    if (readyFallbackTimer) {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = null;
    }
  }

  function renderStartupFallback() {
    if (appState) {
      return;
    }
    treeRootEl.innerHTML = "";
    const box = document.createElement("div");
    box.className = "empty-state";
    const titleEl = document.createElement("div");
    titleEl.className = "empty-state-title";
    titleEl.textContent = "Sidebar is still initializing";
    const hintEl = document.createElement("div");
    hintEl.textContent = "If this happened right after installing or reinstalling the extension, try Retry or Reload Window.";
    const actionsEl = document.createElement("div");
    actionsEl.className = "empty-state-actions";

    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "mcp-promo-btn mcp-promo-btn-secondary empty-state-btn";
    retryBtn.textContent = "Retry";
    retryBtn.addEventListener("click", () => {
      titleEl.textContent = "Loading…";
      vscode.postMessage({ type: "ready" });
    });

    const reloadBtn = document.createElement("button");
    reloadBtn.type = "button";
    reloadBtn.className = "mcp-promo-btn mcp-promo-btn-primary empty-state-btn";
    reloadBtn.textContent = "Reload Window";
    reloadBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "reloadWindow" });
    });

    actionsEl.appendChild(retryBtn);
    actionsEl.appendChild(reloadBtn);
    box.appendChild(titleEl);
    box.appendChild(hintEl);
    box.appendChild(actionsEl);
    treeRootEl.appendChild(box);
  }

  let readyRetryTimer = null;
  let readyFallbackTimer = null;
  const READY_RETRY_DELAYS = [300, 800, 1600, 3000];

  function scheduleReadyRetry(attempt) {
    if (appState || attempt >= READY_RETRY_DELAYS.length) {
      return;
    }
    readyRetryTimer = setTimeout(() => {
      readyRetryTimer = null;
      if (appState) {
        return;
      }
      vscode.postMessage({ type: "ready" });
      scheduleReadyRetry(attempt + 1);
    }, READY_RETRY_DELAYS[attempt]);
    if (readyRetryTimer && typeof readyRetryTimer.unref === "function") {
      readyRetryTimer.unref();
    }
  }

  function scheduleStartupFallback() {
    readyFallbackTimer = setTimeout(() => {
      readyFallbackTimer = null;
      if (!appState) {
        renderStartupFallback();
      }
    }, 3500);
    if (readyFallbackTimer && typeof readyFallbackTimer.unref === "function") {
      readyFallbackTimer.unref();
    }
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) {
      return;
    }
    if (msg.type === "statusPatch") {
      applyStatusPatch(msg);
      if (appState) {
        renderAll();
      }
      return;
    }
    if (msg.type !== "state") {
      return;
    }
    clearStartupRecoveryTimers();
    if (msg.uiStrings !== undefined) {
      uiStrings = msg.uiStrings || {};
    }
    if (msg.providerIcons !== undefined) {
      providerIcons = msg.providerIcons || {};
    }
    if (msg.providerMeta !== undefined && msg.providerMeta) {
      providerMeta = msg.providerMeta;
    }
    if (msg.collapseAll) {
      Object.keys(expandedNoteGroups).forEach((k) => {
        if (k !== "notes:library" && k !== "notes:projects" && k !== "notes:sessions") {
          delete expandedNoteGroups[k];
        }
      });
      persistLocalState();
    }
    if (msg.menuConfig !== undefined) {
      lastMenuConfig = msg.menuConfig;
    }
    appState = Object.assign({}, msg, {
      uiStrings,
      providerIcons,
      menuConfig: msg.menuConfig !== undefined ? msg.menuConfig : lastMenuConfig
    });
    const hostProjectFilter = msg.sessionsTab && msg.sessionsTab.projects
      ? msg.sessionsTab.projects.filterText
      : "";
    if (!projectFilterPosted && hostProjectFilter) {
      projectFilterQuery = String(hostProjectFilter);
      projectFilterExpanded = true;
    }
    renderAll();
  });

  if (whatsNewCloseEl) {
    whatsNewCloseEl.addEventListener("click", dismissWhatsNew);
  }
  if (whatsNewDismissEl) {
    whatsNewDismissEl.addEventListener("click", dismissWhatsNew);
  }
  if (whatsNewSupportEl) {
    whatsNewSupportEl.addEventListener("click", () => {
      vscode.postMessage({ type: "toolbarAction", action: "openSupport" });
    });
  }
  document.addEventListener("click", (e) => {
    if (!contextMenuEl.contains(e.target) && !contextSubmenuEl.contains(e.target)) {
      closeMenus();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (whatsNewOverlayEl && !whatsNewOverlayEl.classList.contains("hidden")) {
        dismissWhatsNew();
        return;
      }
      hideTooltip();
      closeMenus();
    }
  });
  window.addEventListener("blur", () => {
    hideTooltip();
    closeMenus();
  });
  treeRootEl.addEventListener("scroll", () => {
    hideTooltip();
    closeMenus();
  });

  vscode.postMessage({ type: "ready" });
  scheduleReadyRetry(0);
  scheduleStartupFallback();
})();
