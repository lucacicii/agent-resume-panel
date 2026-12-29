(function () {
  const vscode = acquireVsCodeApi();

  /** @type {Array<{id: string, title: string, description?: string, tier?: string, fields: Array<{key: string, label: string, description: string, type: string, default: unknown, enum?: string[], enumLabels?: Record<string, string>, minimum?: number, maximum?: number, tier?: string, visibleWhen?: unknown}>}>} */
  let sections = [];
  /** @type {Record<string, unknown>} */
  let values = {};
  /** @type {Map<string, {key: string, visibleWhen?: unknown}>} */
  let renderedFields = new Map();
  let activeSectionId = "general";
  let advancedExpanded = false;
  let llmApiKeyConfigured = false;
  let apiKeyInput = "";
  /** @type {string[]} */
  let fetchedModels = [];
  let fetchingModels = false;
  let lastModelsSignature = "";
  let modelFetchStatusText = "";
  let modelFetchStatusError = false;
  /** @type {HTMLButtonElement | null} */
  let modelFetchBtn = null;
  /** @type {HTMLSelectElement | null} */
  let modelSelectEl = null;
  /** @type {HTMLDivElement | null} */
  let modelStatusEl = null;

  /** @type {string[]} */
  let projectMenuOrder = [];
  /** @type {Array<{ id: string, title?: string, hint?: string, actions: string[] }>} */
  let projectMenuGroups = [];
  /** @type {Set<string>} */
  let projectMenuChecked = new Set();
  /** @type {Record<string, string>} */
  let projectMenuLabels = {};
  /** @type {string[]} */
  let projectMenuDefaultMainActions = [];
  /** @type {string | null} */
  let draggedProjectMenuActionId = null;
  /** @type {string | null} */
  let draggedProjectMenuGroupId = null;
  let projectMenuDirty = false;

  /** @type {string[]} */
  let sessionMenuOrder = [];
  /** @type {Set<string>} */
  let sessionMenuChecked = new Set();
  /** @type {Record<string, string>} */
  let sessionMenuLabels = {};
  /** @type {string[]} */
  let sessionMenuDefaultMainActions = [];
  /** @type {number | null} */
  let draggedSessionMenuIndex = null;
  let sessionMenuDirty = false;
  /** @type {Record<string, string>} */
  let uiStrings = {};
  /** @type {{ documentation?: string; mcpDocumentation?: string; reportIssue?: string }} */
  let docLinks = {};
  /** @type {{ bundleInstalled?: boolean; bundlePath?: string; registeredClients?: Array<{id: string, label: string, configPath: string}>; detectedClients?: Array<{id: string, label: string, configPath: string, installed: boolean, registered: boolean}> } | null} */
  let mcpStatus = null;
  /** @type {Array<{name: string, description: string}>} */
  let mcpTools = [];
  /** @type {{ hookInstalled?: boolean; hookPath?: string; registeredClients?: Array<{id: string, label: string, configPath: string, persisted?: boolean}> } | null} */
  let recallHookStatus = null;

  let pluginHealthOverview = null;
  let pluginHealthError = "";

  const navList = document.getElementById("settings-nav-list");
  const sectionTitle = document.getElementById("section-title");
  const sectionDescription = document.getElementById("section-description");
  const fieldsEl = document.getElementById("settings-fields");
  const llmActions = document.getElementById("llm-actions");
  const projectMenuActions = document.getElementById("project-menu-actions");
  const projectMenuList = document.getElementById("project-menu-list");
  const sessionMenuActions = document.getElementById("session-menu-actions");
  const sessionMenuList = document.getElementById("session-menu-list");
  const mcpActions = document.getElementById("mcp-actions");
  const mcpStatusCard = document.getElementById("mcp-status-card");
  const configureMcpBtn = document.getElementById("configure-mcp-btn");
  const verifyMcpBtn = document.getElementById("verify-mcp-btn");
  const copyMcpPromptBtn = document.getElementById("copy-mcp-prompt-btn");
  const openMcpGuideBtn = document.getElementById("open-mcp-guide-btn");
  const mcpVerifyResult = document.getElementById("mcp-verify-result");
  const mcpExamplesList = document.getElementById("mcp-examples-list");
  const mcpToolsList = document.getElementById("mcp-tools-list");
  const mcpClientsList = document.getElementById("mcp-clients-list");
  const recallHookStatusCard = document.getElementById("recall-hook-status-card");
  const configureRecallHookBtn = document.getElementById("configure-recall-hook-btn");
  const pluginActions = document.getElementById("plugin-actions");
  const runPluginHealthBtn = document.getElementById("run-plugin-health-btn");
  const pluginHealthResult = document.getElementById("plugin-health-result");
  const pluginHealthSummary = document.getElementById("plugin-health-summary");
  const pluginHealthList = document.getElementById("plugin-health-list");
  const resetProjectMenuBtn = document.getElementById("reset-project-menu");
  const resetSessionMenuBtn = document.getElementById("reset-session-menu");
  const testResult = document.getElementById("test-result");
  const statusBanner = document.getElementById("status-banner");
  const saveBtn = document.getElementById("save-settings");
  const testLlmBtn = document.getElementById("test-llm");
  const footerHint = document.getElementById("settings-footer-hint");
  const linkDocumentationBtn = document.getElementById("settings-link-documentation");
  const linkReportIssueBtn = document.getElementById("settings-link-report-issue");
  const linkOpenVscodeSettingsBtn = document.getElementById("settings-link-open-vscode-settings");
  const linkSupportBtn = document.getElementById("settings-link-support");

  saveBtn.addEventListener("click", () => {
    saveBtn.disabled = true;
    const patch = { ...values };
    if (apiKeyInput.trim()) {
      patch["llm.apiKey"] = apiKeyInput.trim();
    }
    if (projectMenuDirty) {
      patch["projectMenu.actions"] = {
        order: [...projectMenuOrder],
        mainActions: [...projectMenuChecked]
      };
    }
    if (sessionMenuDirty) {
      patch["sessionMenu.actions"] = {
        order: [...sessionMenuOrder],
        mainActions: [...sessionMenuChecked]
      };
    }
    vscode.postMessage({ type: "save", patch });
  });

  testLlmBtn.addEventListener("click", () => {
    testLlmBtn.disabled = true;
    testResult.classList.add("hidden");
    const draft = { ...values };
    if (apiKeyInput.trim()) {
      draft["llm.apiKey"] = apiKeyInput.trim();
    }
    vscode.postMessage({ type: "testLlm", draft });
  });

  resetProjectMenuBtn.addEventListener("click", () => {
    applyProjectMenuDefaults();
    projectMenuDirty = true;
    renderProjectMenuList();
  });

  resetSessionMenuBtn.addEventListener("click", () => {
    applySessionMenuDefaults();
    sessionMenuDirty = true;
    renderSessionMenuList();
  });

  linkDocumentationBtn?.addEventListener("click", () => {
    if (docLinks.documentation) {
      vscode.postMessage({ type: "openExternal", href: docLinks.documentation });
    }
  });

  linkReportIssueBtn?.addEventListener("click", () => {
    if (docLinks.reportIssue) {
      vscode.postMessage({ type: "openExternal", href: docLinks.reportIssue });
    }
  });

  linkOpenVscodeSettingsBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "openVscodeSettings" });
  });

  linkSupportBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "openSupport" });
  });

  configureMcpBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "configureMcp" });
  });

  configureRecallHookBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "configureRecallHook" });
  });

  verifyMcpBtn?.addEventListener("click", () => {
    if (verifyMcpBtn) {
      verifyMcpBtn.disabled = true;
      verifyMcpBtn.textContent = uiStrings.mcpButtonVerifying || "Verifying…";
    }
    mcpVerifyResult?.classList.add("hidden");
    vscode.postMessage({ type: "verifyMcp" });
  });

  copyMcpPromptBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "copyMcpPrompt" });
  });

  openMcpGuideBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "openMcpDocs" });
  });

  runPluginHealthBtn?.addEventListener("click", () => {
    if (runPluginHealthBtn) {
      runPluginHealthBtn.disabled = true;
      runPluginHealthBtn.textContent = uiStrings.pluginsButtonRunning || "Running…";
    }
    pluginHealthError = "";
    vscode.postMessage({ type: "runPluginHealth" });
  });

  window.addEventListener("message", (event) => {
    const message = event.data;

    if (message.type === "init") {
      sections = message.sections || [];
      values = { ...(message.values || {}) };
      llmApiKeyConfigured = Boolean(message.llmApiKeyConfigured);
      uiStrings = message.uiStrings || {};
      docLinks = message.docLinks || {};
      mcpStatus = message.mcpStatus || null;
      mcpTools = Array.isArray(message.mcpTools) ? message.mcpTools : [];
      recallHookStatus = message.recallHookStatus || null;
      apiKeyInput = "";
      saveBtn.disabled = false;
      loadProjectMenuState(message.projectMenu);
      loadSessionMenuState(message.sessionMenu);
      if (message.activeSection) {
        activeSectionId = message.activeSection;
      }
      applyStaticUiStrings();
      renderNav(true);
      renderSection(activeSectionId);
      return;
    }

    if (message.type === "saved") {
      apiKeyInput = "";
      projectMenuDirty = false;
      sessionMenuDirty = false;
      saveBtn.disabled = false;
      showStatus(uiStrings.statusSaved || "Settings saved.", "success");
      renderSection(activeSectionId);
      return;
    }

    if (message.type === "saveError") {
      saveBtn.disabled = false;
      showStatus(message.error || uiStrings.statusSaveFailed || "Save failed.", "error");
      return;
    }

    if (message.type === "testResult") {
      testLlmBtn.disabled = false;
      testResult.classList.remove("hidden");
      testResult.textContent = message.message || "";
      testResult.classList.toggle("error", !message.success);
      return;
    }

    if (message.type === "mcpVerifyResult") {
      if (verifyMcpBtn) {
        verifyMcpBtn.disabled = false;
        verifyMcpBtn.textContent = uiStrings.mcpButtonVerify || "Verify MCP Registration";
      }
      const result = message.result || {};
      if (result.status) {
        mcpStatus = result.status;
        if (activeSectionId === "mcp") {
          renderMcpStatus();
        }
      }
      renderMcpVerifyResult(result);
      return;
    }

    if (message.type === "pluginHealthResult") {
      if (runPluginHealthBtn) {
        runPluginHealthBtn.disabled = false;
        runPluginHealthBtn.textContent = uiStrings.pluginsButtonRun || "Run Self-Check";
      }
      pluginHealthOverview = message.overview || null;
      pluginHealthError = message.error || "";
      if (activeSectionId === "plugins") {
        renderPluginHealth();
      }
      return;
    }

    if (message.type === "llmModelsResult") {
      fetchingModels = false;
      if (message.success) {
        fetchedModels = Array.isArray(message.models) ? message.models : [];
        if (fetchedModels.length === 0) {
          modelFetchStatusError = false;
          modelFetchStatusText = message.silent
            ? ""
            : uiStrings.modelsFetchEmpty || "No models returned by endpoint.";
        } else {
          modelFetchStatusError = false;
          modelFetchStatusText = (uiStrings.modelsFetchedCount || "Fetched {0} models").replace(
            "{0}",
            String(fetchedModels.length)
          );
        }
      } else {
        fetchedModels = [];
        modelFetchStatusError = !message.silent;
        modelFetchStatusText = message.silent
          ? ""
          : message.error || uiStrings.modelsFetchFailed || "Failed to fetch models.";
      }
      updateModelPickerUi();
    }
  });

  function loadProjectMenuState(projectMenu) {
    projectMenuDirty = false;

    if (!projectMenu) {
      projectMenuOrder = [];
      projectMenuGroups = [];
      projectMenuChecked = new Set();
      projectMenuLabels = {};
      projectMenuDefaultMainActions = [];
      return;
    }

    projectMenuGroups = Array.isArray(projectMenu.groups)
      ? projectMenu.groups.filter(
          (group) => group && typeof group.id === "string" && Array.isArray(group.actions)
        )
      : [];
    if (projectMenuGroups.length === 0) {
      projectMenuGroups = [{ id: "other", actions: [] }];
    }
    projectMenuOrder = Array.isArray(projectMenu.order) ? [...projectMenu.order] : [];
    projectMenuOrder = normalizeProjectMenuGroupOrder(projectMenuOrder);
    if (projectMenuGroups[0]?.actions.length === 0) {
      projectMenuGroups[0].actions = [...projectMenuOrder];
    }
    projectMenuChecked = new Set(Array.isArray(projectMenu.mainActions) ? projectMenu.mainActions : []);
    projectMenuLabels = projectMenu.labels || {};
    projectMenuDefaultMainActions = Array.isArray(projectMenu.defaultMainActions)
      ? [...projectMenu.defaultMainActions]
      : [];
  }

  function normalizeProjectMenuGroupOrder(order) {
    const ordered = [];
    const seen = new Set();
    for (const group of projectMenuGroups) {
      for (const actionId of order) {
        if (group.actions.includes(actionId) && !seen.has(actionId)) {
          ordered.push(actionId);
          seen.add(actionId);
        }
      }
    }
    for (const actionId of order) {
      if (!seen.has(actionId)) {
        ordered.push(actionId);
        seen.add(actionId);
      }
    }
    return ordered;
  }

  function loadSessionMenuState(sessionMenu) {
    sessionMenuDirty = false;

    if (!sessionMenu) {
      sessionMenuOrder = [];
      sessionMenuChecked = new Set();
      sessionMenuLabels = {};
      sessionMenuDefaultMainActions = [];
      return;
    }

    sessionMenuOrder = Array.isArray(sessionMenu.order) ? [...sessionMenu.order] : [];
    sessionMenuChecked = new Set(Array.isArray(sessionMenu.mainActions) ? sessionMenu.mainActions : []);
    sessionMenuLabels = sessionMenu.labels || {};
    sessionMenuDefaultMainActions = Array.isArray(sessionMenu.defaultMainActions)
      ? [...sessionMenu.defaultMainActions]
      : [];
  }

  function applySessionMenuDefaults() {
    const defaultSet = new Set(sessionMenuDefaultMainActions);
    const order = [];

    for (const action of sessionMenuDefaultMainActions) {
      order.push(action);
    }

    for (const action of sessionMenuOrder.length ? sessionMenuOrder : Object.keys(sessionMenuLabels)) {
      if (!defaultSet.has(action)) {
        order.push(action);
      }
    }

    sessionMenuOrder = order;
    sessionMenuChecked = new Set(sessionMenuDefaultMainActions);
  }

  function applyProjectMenuDefaults() {
    const defaultSet = new Set(projectMenuDefaultMainActions);
    const order = [];

    for (const action of projectMenuDefaultMainActions) {
      order.push(action);
    }

    for (const action of projectMenuOrder.length ? projectMenuOrder : Object.keys(projectMenuLabels)) {
      if (!defaultSet.has(action)) {
        order.push(action);
      }
    }

    projectMenuOrder = normalizeProjectMenuGroupOrder(order);
    projectMenuChecked = new Set(projectMenuDefaultMainActions);
  }

  const NAV_LAYOUT = [
    { id: "general", tier: "general" },
    { id: "terminal", tier: "general" },
    { id: "resume", tier: "general" },
    { id: "llm", tier: "general" },
    { id: "projectMenu", tier: "general" },
    { id: "sessionMenu", tier: "general" },
    { id: "acp", tier: "advanced" },
    { id: "handoff", tier: "advanced" },
    { id: "mcp", tier: "advanced" },
    { id: "plugins", tier: "advanced" },
    { id: "catalog", tier: "advanced" },
    { id: "dataPaths", tier: "advanced" },
    { id: "filters", tier: "advanced" }
  ];

  function renderNav(expandActiveAdvanced = false) {
    navList.innerHTML = "";
    const activeItem = NAV_LAYOUT.find((item) => item.id === activeSectionId);
    if (expandActiveAdvanced && activeItem?.tier === "advanced") {
      advancedExpanded = true;
    }

    const getItemTitle = (item) => {
      if (item.id === "projectMenu") {
        return uiStrings.navProjectMenu || "Project Menu";
      }
      if (item.id === "sessionMenu") {
        return uiStrings.navSessionMenu || "Session Menu";
      }
      if (item.id === "mcp") {
        return uiStrings.navMcp || "Local MCP";
      }
      if (item.id === "plugins") {
        return uiStrings.navPlugins || "Plugins";
      }
      return sections.find((entry) => entry.id === item.id)?.title || item.id;
    };

    const appendItem = (item) => {
      const title = getItemTitle(item);
      const button = document.createElement("button");
      button.type = "button";
      button.className = `settings-nav-item${item.id === activeSectionId ? " active" : ""}`;
      button.textContent = title;
      button.addEventListener("click", () => {
        activeSectionId = item.id;
        renderNav(true);
        renderSection(item.id);
      });
      navList.appendChild(button);
    };

    const generalLabel = document.createElement("div");
    generalLabel.className = "settings-nav-group-label";
    generalLabel.textContent = uiStrings.navGeneralGroup || "General";
    navList.appendChild(generalLabel);

    const layoutIds = new Set(NAV_LAYOUT.map((item) => item.id));
    const generalItems = NAV_LAYOUT.filter((item) => item.tier === "general");
    const advancedItems = NAV_LAYOUT.filter((item) => item.tier === "advanced");
    for (const section of sections) {
      if (layoutIds.has(section.id)) {
        continue;
      }
      const item = { id: section.id, tier: section.tier === "advanced" ? "advanced" : "general" };
      if (item.tier === "advanced") {
        advancedItems.push(item);
      } else {
        generalItems.push(item);
      }
    }
    for (const item of generalItems) {
      appendItem(item);
    }

    const advancedToggle = document.createElement("button");
    advancedToggle.type = "button";
    advancedToggle.className = "settings-nav-group-toggle";
    advancedToggle.setAttribute("aria-expanded", String(advancedExpanded));
    const chevron = document.createElement("span");
    chevron.className = "settings-nav-group-chevron";
    chevron.textContent = advancedExpanded ? "▾" : "▸";
    advancedToggle.appendChild(chevron);
    advancedToggle.appendChild(document.createTextNode(uiStrings.navAdvancedGroup || "Advanced"));
    advancedToggle.addEventListener("click", () => {
      advancedExpanded = !advancedExpanded;
      renderNav();
    });
    navList.appendChild(advancedToggle);

    if (advancedExpanded) {
      for (const item of advancedItems) {
        appendItem(item);
      }
    }
  }

  function renderMcpStatus() {
    if (!mcpStatusCard) {
      return;
    }
    mcpStatusCard.innerHTML = "";
    const runtimeLine = document.createElement("div");
    const runtimeLabel = uiStrings.mcpRuntimeLabel || "Local Runtime";
    const runtimeState = mcpStatus?.bundleInstalled
      ? `${uiStrings.mcpRuntimeInstalled || "Installed"} (${mcpStatus.bundlePath || ""})`
      : uiStrings.mcpRuntimeNotInstalled || "Not installed yet (installed automatically on registration)";
    runtimeLine.textContent = `${runtimeLabel}: ${runtimeState}`;
    mcpStatusCard.appendChild(runtimeLine);

    const clientsLine = document.createElement("div");
    const clientsLabel = uiStrings.mcpClientsLabel || "Registered Clients";
    const registered = mcpStatus?.registeredClients || [];
    const clientsState =
      registered.length > 0
        ? registered.map((c) => c.label).join(", ")
        : uiStrings.mcpClientsNone || "None";
    clientsLine.textContent = `${clientsLabel}: ${clientsState}`;
    mcpStatusCard.appendChild(clientsLine);

    if (mcpExamplesList) {
      mcpExamplesList.innerHTML = "";
      const examples = [
        {
          title: uiStrings.mcpExample1Title || "Recall past solutions across CLIs",
          prompt:
            uiStrings.mcpExample1Prompt ||
            "Search my Agent Resume history for how we fixed the auth token refresh issue last week."
        },
        {
          title: uiStrings.mcpExample2Title || "Pick up @next GTD tasks",
          prompt:
            uiStrings.mcpExample2Prompt ||
            "List my @next GTD tasks and read any linked notes for this project."
        },
        {
          title: uiStrings.mcpExample3Title || "Load project notes & latest context",
          prompt:
            uiStrings.mcpExample3Prompt ||
            "Read the project notes and latest session transcript for this repo before proposing changes."
        }
      ];
      for (const example of examples) {
        const row = document.createElement("div");
        row.className = "settings-mcp-row";
        const main = document.createElement("div");
        main.className = "settings-mcp-row-main";
        const title = document.createElement("div");
        title.className = "settings-mcp-row-title";
        title.textContent = example.title;
        const sub = document.createElement("div");
        sub.className = "settings-mcp-row-sub settings-mcp-example-prompt";
        sub.textContent = `“${example.prompt}”`;
        main.appendChild(title);
        main.appendChild(sub);

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "settings-btn settings-mcp-copy-btn";
        const defaultLabel = uiStrings.mcpCopyExample || "Copy";
        const copiedLabel = uiStrings.mcpCopiedExample || "Copied";
        copyBtn.textContent = defaultLabel;
        copyBtn.addEventListener("click", () => {
          vscode.postMessage({ type: "copyText", text: example.prompt });
          copyBtn.textContent = copiedLabel;
          window.setTimeout(() => {
            copyBtn.textContent = defaultLabel;
          }, 1500);
        });

        row.appendChild(main);
        row.appendChild(copyBtn);
        mcpExamplesList.appendChild(row);
      }
    }

    if (mcpToolsList) {
      mcpToolsList.innerHTML = "";
      for (const tool of mcpTools) {
        const row = document.createElement("div");
        row.className = "settings-mcp-row";
        const main = document.createElement("div");
        main.className = "settings-mcp-row-main";
        const title = document.createElement("div");
        title.className = "settings-mcp-row-title";
        title.textContent = tool.name;
        const sub = document.createElement("div");
        sub.className = "settings-mcp-row-sub";
        sub.textContent = tool.description;
        main.appendChild(title);
        main.appendChild(sub);
        row.appendChild(main);
        mcpToolsList.appendChild(row);
      }
    }

    if (mcpClientsList) {
      mcpClientsList.innerHTML = "";
      const allClients = mcpStatus?.detectedClients || [];
      for (const client of allClients) {
        const row = document.createElement("div");
        row.className = "settings-mcp-row";
        const main = document.createElement("div");
        main.className = "settings-mcp-row-main";
        const title = document.createElement("div");
        title.className = "settings-mcp-row-title";
        title.textContent = client.label;
        const sub = document.createElement("div");
        sub.className = "settings-mcp-row-sub";
        sub.textContent = client.configPath;
        main.appendChild(title);
        main.appendChild(sub);

        const badge = document.createElement("span");
        badge.className = `settings-mcp-badge${client.registered ? " registered" : client.installed ? " detected" : ""}`;
        badge.textContent = client.registered
          ? uiStrings.mcpBadgeRegistered || "Registered"
          : client.installed
            ? uiStrings.mcpBadgeDetected || "Detected"
            : uiStrings.mcpBadgeNotDetected || "Not detected";
        row.appendChild(main);
        row.appendChild(badge);
        mcpClientsList.appendChild(row);
      }
    }
  }

  function renderRecallHookStatus() {
    if (!recallHookStatusCard) {
      return;
    }
    recallHookStatusCard.innerHTML = "";
    const runtime = document.createElement("div");
    runtime.className = "settings-mcp-status-line";
    runtime.textContent = (
      recallHookStatus?.hookInstalled
        ? uiStrings.recallHookRuntimeInstalled || "Installed ({0})"
        : uiStrings.recallHookRuntimeNotInstalled || "Not installed"
    ).replace("{0}", recallHookStatus?.hookPath || "");
    recallHookStatusCard.appendChild(runtime);
    const clients = document.createElement("div");
    clients.className = "settings-mcp-status-line";
    const registered = recallHookStatus?.registeredClients || [];
    clients.textContent = (
      registered.length > 0
        ? uiStrings.recallHookRegisteredLabel || "Registered clients: {0}"
        : uiStrings.recallHookClientsNone || "No clients registered yet."
    ).replace(
      "{0}",
      registered
        .map((client) =>
          client.persisted
            ? `${client.label} (${uiStrings.recallHookPersistedTag || "plugin unloaded"})`
            : client.label
        )
        .join(", ")
    );
    recallHookStatusCard.appendChild(clients);
  }

  function renderMcpVerifyResult(result) {
    if (!mcpVerifyResult) {
      return;
    }
    mcpVerifyResult.classList.remove("hidden");
    const broken = Array.isArray(result.brokenClients) ? result.brokenClients : [];
    const registeredCount = result.status?.registeredClients?.length ?? 0;
    const probe = result.probe;

    if (broken.length > 0) {
      mcpVerifyResult.classList.add("error");
      const detail = broken.map((b) => `${b.label}: ${b.reason}`).join("; ");
      mcpVerifyResult.textContent = (uiStrings.mcpVerifyBrokenClients || "Broken client configs: {0}").replace("{0}", detail);
      return;
    }

    if (!probe || !probe.ok) {
      mcpVerifyResult.classList.add("error");
      mcpVerifyResult.textContent = (uiStrings.mcpVerifyFailed || "MCP handshake check failed: {0}").replace(
        "{0}",
        probe?.error || "MCP runtime not found"
      );
      return;
    }

    mcpVerifyResult.classList.remove("error");
    const toolsCount = Array.isArray(probe.tools) ? probe.tools.length : 0;
    if (registeredCount > 0) {
      mcpVerifyResult.textContent = (
        uiStrings.mcpVerifySuccessRegistered ||
        "Verified: {0} client(s) registered · stdio handshake OK ({1} tools, {2}ms)"
      )
        .replace("{0}", String(registeredCount))
        .replace("{1}", String(toolsCount))
        .replace("{2}", String(probe.durationMs ?? 0));
    } else {
      mcpVerifyResult.textContent = (
        uiStrings.mcpVerifySuccessNotRegistered ||
        "Runtime handshake OK ({0} tools, {1}ms), but no client is registered yet."
      )
        .replace("{0}", String(toolsCount))
        .replace("{1}", String(probe.durationMs ?? 0));
    }
  }

  function pluginStatusLabel(status) {
    const labels = {
      ok: uiStrings.pluginsStatusOk || "OK",
      warn: uiStrings.pluginsStatusWarn || "Warning",
      error: uiStrings.pluginsStatusError || "Error",
      pending: uiStrings.pluginsStatusPending || "Pending approval",
      disabled: uiStrings.pluginsStatusDisabled || "Disabled",
      skipped: uiStrings.pluginsStatusSkipped || "Skipped"
    };
    return labels[status] || status;
  }

  function renderPluginHealth() {
    if (!pluginHealthSummary || !pluginHealthList) {
      return;
    }
    pluginHealthSummary.innerHTML = "";
    pluginHealthList.innerHTML = "";
    pluginHealthResult?.classList.add("hidden");

    if (pluginHealthError) {
      if (pluginHealthResult) {
        pluginHealthResult.classList.remove("hidden");
        pluginHealthResult.classList.add("error");
        pluginHealthResult.textContent = (uiStrings.pluginsRunFailed || "Plugin self-check failed: {0}").replace(
          "{0}",
          pluginHealthError
        );
      }
      return;
    }

    if (!pluginHealthOverview) {
      pluginHealthSummary.textContent = uiStrings.pluginsEmpty || "No plugin self-check results yet.";
      return;
    }

    const reports = Array.isArray(pluginHealthOverview.reports) ? pluginHealthOverview.reports : [];
    const summary = pluginHealthOverview.summary || {};
    const summaryParts = [];
    for (const status of ["ok", "warn", "error", "pending", "disabled"]) {
      const count = Number(summary[status] || 0);
      if (count > 0) {
        summaryParts.push(`${count} ${pluginStatusLabel(status)}`);
      }
    }
    pluginHealthSummary.textContent = summaryParts.join(" · ");

    for (const report of reports) {
      const card = document.createElement("div");
      card.className = `settings-plugin-card status-${report.status}`;

      const header = document.createElement("div");
      header.className = "settings-plugin-header";

      const name = document.createElement("span");
      name.className = "settings-plugin-name";
      name.textContent = report.label || report.id;
      header.appendChild(name);

      const source = document.createElement("span");
      source.className = "settings-plugin-badge";
      source.textContent =
        report.source === "builtin"
          ? uiStrings.pluginsSourceBuiltin || "Built-in"
          : uiStrings.pluginsSourceExternal || "External";
      header.appendChild(source);

      const status = document.createElement("span");
      status.className = `settings-plugin-badge status-${report.status}`;
      status.textContent = pluginStatusLabel(report.status);
      header.appendChild(status);

      card.appendChild(header);

      const meta = document.createElement("div");
      meta.className = "settings-plugin-meta";
      meta.textContent = `${report.id} · v${report.version || "?"}`;
      card.appendChild(meta);

      const checks = document.createElement("div");
      checks.className = "settings-plugin-checks";
      for (const check of Array.isArray(report.checks) ? report.checks : []) {
        const row = document.createElement("div");
        row.className = `settings-plugin-check status-${check.status}`;
        const dot = document.createElement("span");
        dot.className = "settings-plugin-check-dot";
        dot.textContent = check.status === "ok" ? "✓" : check.status === "error" ? "✕" : check.status === "skipped" ? "–" : "!";
        row.appendChild(dot);
        const text = document.createElement("span");
        text.className = "settings-plugin-check-text";
        text.textContent = check.detail ? `${check.message} (${check.detail})` : check.message;
        row.appendChild(text);
        checks.appendChild(row);
      }
      card.appendChild(checks);
      pluginHealthList.appendChild(card);
    }
  }

  function evaluateVisibility(condition) {
    if (!condition || typeof condition !== "object") {
      return true;
    }
    if (Array.isArray(condition.allOf)) {
      return condition.allOf.every(evaluateVisibility);
    }
    if (Array.isArray(condition.anyOf)) {
      return condition.anyOf.some(evaluateVisibility);
    }
    if (condition.not) {
      return !evaluateVisibility(condition.not);
    }
    if (typeof condition.key !== "string") {
      return true;
    }
    const value = values[condition.key];
    if ("equals" in condition) {
      return value === condition.equals;
    }
    if ("notEquals" in condition) {
      return value !== condition.notEquals;
    }
    if (Array.isArray(condition.in)) {
      return condition.in.includes(value);
    }
    if (Array.isArray(condition.notIn)) {
      return !condition.notIn.includes(value);
    }
    return true;
  }

  function isFieldVisible(field) {
    return evaluateVisibility(field.visibleWhen);
  }

  function setFieldValue(key, value) {
    values[key] = value;
    refreshFieldVisibility();
  }

  function refreshFieldVisibility() {
    for (const wrapper of fieldsEl.querySelectorAll(".settings-field[data-field-key]")) {
      const field = renderedFields.get(wrapper.dataset.fieldKey);
      if (!field) {
        continue;
      }
      wrapper.classList.toggle("hidden", !isFieldVisible(field));
    }
    for (const details of fieldsEl.querySelectorAll("details.settings-advanced-fields")) {
      const hasVisibleField = Boolean(details.querySelector(".settings-field:not(.hidden)"));
      details.classList.toggle("hidden", !hasVisibleField);
    }
    for (const group of fieldsEl.querySelectorAll(".settings-group")) {
      const hasVisibleField = Boolean(group.querySelector(".settings-field:not(.hidden)"));
      group.classList.toggle("hidden", !hasVisibleField);
    }
  }

  function renderSection(sectionId) {
    fieldsEl.innerHTML = "";
    renderedFields = new Map();
    llmActions.classList.add("hidden");
    projectMenuActions.classList.add("hidden");
    sessionMenuActions.classList.add("hidden");
    mcpActions?.classList.add("hidden");
    pluginActions?.classList.add("hidden");
    testResult.classList.add("hidden");

    if (sectionId === "plugins") {
      sectionTitle.textContent = uiStrings.pluginsTitle || "Plugins";
      sectionDescription.textContent = uiStrings.pluginsDescription || "";
      pluginActions?.classList.remove("hidden");
      renderPluginHealth();
      return;
    }

    if (sectionId === "mcp") {
      sectionTitle.textContent = uiStrings.mcpTitle || "Local MCP Server";
      sectionDescription.textContent = uiStrings.mcpDescription || "";
      mcpActions?.classList.remove("hidden");
      renderMcpStatus();
      return;
    }

    if (sectionId === "projectMenu") {
      sectionTitle.textContent = uiStrings.projectMenuTitle || "Project Menu";
      sectionDescription.textContent = uiStrings.projectMenuDescription || "Configure and drag to reorder project context menu actions.";
      projectMenuActions.classList.remove("hidden");
      renderProjectMenuList();
      return;
    }

    if (sectionId === "sessionMenu") {
      sectionTitle.textContent = uiStrings.sessionMenuTitle || "Session Menu";
      sectionDescription.textContent = uiStrings.sessionMenuDescription || "Configure and drag to reorder session context menu actions.";
      sessionMenuActions.classList.remove("hidden");
      renderSessionMenuList();
      return;
    }

    const section = sections.find((entry) => entry.id === sectionId);
    if (!section) {
      return;
    }

    sectionTitle.textContent = section.title;
    sectionDescription.textContent = section.description || "";

    if (sectionId === "llm") {
      fieldsEl.appendChild(renderLlmTip());
    }

    if (section.groups?.length) {
      for (const group of section.groups) {
        fieldsEl.appendChild(renderFieldGroup(group));
      }
    } else {
      const fields = section.fields ?? [];
      const commonFields =
        section.tier === "advanced" ? fields : fields.filter((field) => field.tier !== "advanced");
      const advancedFields =
        section.tier === "advanced" ? [] : fields.filter((field) => field.tier === "advanced");
      for (const field of commonFields) {
        fieldsEl.appendChild(renderField(field));
        if (sectionId === "llm" && field.key === "llm.baseUrl") {
          fieldsEl.appendChild(renderApiKeyField());
        }
      }
      if (advancedFields.length) {
        const details = document.createElement("details");
        details.className = "settings-advanced-fields";
        const summary = document.createElement("summary");
        summary.className = "settings-advanced-summary";
        summary.textContent = uiStrings.advancedOptions || "Advanced options";
        details.appendChild(summary);
        const body = document.createElement("div");
        body.className = "settings-advanced-body";
        for (const field of advancedFields) {
          body.appendChild(renderField(field));
        }
        details.appendChild(body);
        fieldsEl.appendChild(details);
      }
    }

    refreshFieldVisibility();

    if (sectionId === "llm") {
      llmActions.classList.remove("hidden");
      maybeAutoFetchModels();
    }
  }

  function renderFieldGroup(group) {
    const wrapper = document.createElement("section");
    wrapper.className = "settings-group";

    const title = document.createElement("h3");
    title.className = "settings-group-title";
    title.textContent = group.title;
    wrapper.appendChild(title);

    if (group.description) {
      const description = document.createElement("div");
      description.className = "settings-group-description";
      description.textContent = group.description;
      wrapper.appendChild(description);
    }

    const body = document.createElement("div");
    body.className = "settings-group-body";
    for (const field of group.fields) {
      body.appendChild(renderField(field));
    }
    wrapper.appendChild(body);
    return wrapper;
  }

  function renderProjectMenuList() {
    if (!projectMenuList) {
      return;
    }

    projectMenuList.innerHTML = "";
    const groups = projectMenuGroups.length
      ? projectMenuGroups
      : [{ id: "other", actions: [...projectMenuOrder] }];
    const renderedActions = new Set();

    for (const group of groups) {
      const groupActions = projectMenuOrder.filter((actionId) => group.actions.includes(actionId));
      if (groupActions.length === 0) {
        continue;
      }
      for (const actionId of groupActions) {
        renderedActions.add(actionId);
      }
      projectMenuList.appendChild(renderProjectMenuGroup(group, groupActions));
    }

    const orphanActions = projectMenuOrder.filter((actionId) => !renderedActions.has(actionId));
    if (orphanActions.length > 0) {
      projectMenuList.appendChild(
        renderProjectMenuGroup({ id: "other", actions: orphanActions }, orphanActions)
      );
    }
  }

  function renderProjectMenuGroup(group, actionIds) {
    const section = document.createElement("section");
    section.className = "project-menu-group";

    if (group.title) {
      const title = document.createElement("h3");
      title.className = "project-menu-group-title";
      title.textContent = group.title;
      section.appendChild(title);
    }

    if (group.hint) {
      const hint = document.createElement("p");
      hint.className = "project-menu-group-hint";
      hint.textContent = group.hint;
      section.appendChild(hint);
    }

    const list = document.createElement("div");
    list.className = "project-menu-list";
    for (const actionId of actionIds) {
      list.appendChild(renderProjectMenuRow(actionId, group));
    }
    section.appendChild(list);
    return section;
  }

  function renderProjectMenuRow(actionId, group) {
    const row = document.createElement("div");
    row.className = "project-menu-row";
    row.dataset.actionId = actionId;

    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "project-menu-drag-handle";
    handle.title = uiStrings.dragHandleTitle || "Drag to reorder";
    handle.setAttribute("aria-label", uiStrings.dragHandleTitle || "Drag to reorder");
    handle.draggable = true;
    handle.textContent = "⋮⋮";

    handle.addEventListener("dragstart", (event) => {
      draggedProjectMenuActionId = actionId;
      draggedProjectMenuGroupId = group.id;
      row.classList.add("is-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", actionId);
      }
    });

    handle.addEventListener("dragend", () => {
      clearProjectMenuDragState();
    });

    row.addEventListener("dragover", (event) => {
      if (draggedProjectMenuGroupId !== group.id) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "move";
      }
      row.classList.add("drag-over");
    });

    row.addEventListener("dragleave", () => {
      row.classList.remove("drag-over");
    });

    row.addEventListener("drop", (event) => {
      event.preventDefault();
      if (draggedProjectMenuGroupId !== group.id) {
        clearProjectMenuDragState();
        return;
      }
      const sourceActionId =
        draggedProjectMenuActionId ?? event.dataTransfer?.getData("text/plain") ?? null;
      reorderProjectMenuItem(sourceActionId, actionId);
      clearProjectMenuDragState();
    });

    row.appendChild(handle);

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = projectMenuChecked.has(actionId);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        projectMenuChecked.add(actionId);
      } else {
        projectMenuChecked.delete(actionId);
      }
      projectMenuDirty = true;
    });
    row.appendChild(checkbox);

    const label = document.createElement("span");
    label.className = "project-menu-label";
    label.textContent = projectMenuLabels[actionId] || actionId;
    row.appendChild(label);
    return row;
  }

  function clearProjectMenuDragState() {
    draggedProjectMenuActionId = null;
    draggedProjectMenuGroupId = null;
    projectMenuList.querySelectorAll(".project-menu-row").forEach((row) => {
      row.classList.remove("is-dragging", "drag-over");
    });
  }

  function reorderProjectMenuItem(sourceActionId, targetActionId) {
    if (!sourceActionId || !targetActionId || sourceActionId === targetActionId) {
      return;
    }

    const group = projectMenuGroups.find(
      (entry) => entry.actions.includes(sourceActionId) && entry.actions.includes(targetActionId)
    );
    if (!group) {
      return;
    }

    const groupOrder = projectMenuOrder.filter((actionId) => group.actions.includes(actionId));
    const fromIndex = groupOrder.indexOf(sourceActionId);
    const toIndex = groupOrder.indexOf(targetActionId);
    if (fromIndex < 0 || toIndex < 0) {
      return;
    }

    const [item] = groupOrder.splice(fromIndex, 1);
    groupOrder.splice(toIndex, 0, item);

    const next = [];
    for (const entry of projectMenuGroups) {
      if (entry.id === group.id) {
        next.push(...groupOrder);
      } else {
        next.push(...projectMenuOrder.filter((actionId) => entry.actions.includes(actionId)));
      }
    }
    for (const actionId of projectMenuOrder) {
      if (!next.includes(actionId)) {
        next.push(actionId);
      }
    }

    projectMenuOrder = next;
    projectMenuDirty = true;
    renderProjectMenuList();
  }

  function renderSessionMenuList() {
    if (!sessionMenuList) {
      return;
    }

    sessionMenuList.innerHTML = "";

    sessionMenuOrder.forEach((actionId, index) => {
      const row = document.createElement("div");
      row.className = "project-menu-row";
      row.dataset.index = String(index);

      const handle = document.createElement("button");
      handle.type = "button";
      handle.className = "project-menu-drag-handle";
      handle.title = uiStrings.dragHandleTitle || "Drag to reorder";
      handle.setAttribute("aria-label", uiStrings.dragHandleTitle || "Drag to reorder");
      handle.draggable = true;
      handle.textContent = "⋮⋮";

      handle.addEventListener("dragstart", (event) => {
        draggedSessionMenuIndex = index;
        row.classList.add("is-dragging");
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", String(index));
        }
      });

      handle.addEventListener("dragend", () => {
        draggedSessionMenuIndex = null;
        clearSessionMenuDragState();
      });

      row.addEventListener("dragover", (event) => {
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = "move";
        }
        row.classList.add("drag-over");
      });

      row.addEventListener("dragleave", () => {
        row.classList.remove("drag-over");
      });

      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const fromIndex =
          draggedSessionMenuIndex ?? Number(event.dataTransfer?.getData("text/plain") ?? Number.NaN);
        reorderSessionMenuItem(fromIndex, index);
        clearSessionMenuDragState();
      });

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = sessionMenuChecked.has(actionId);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          sessionMenuChecked.add(actionId);
        } else {
          sessionMenuChecked.delete(actionId);
        }
        sessionMenuDirty = true;
      });

      const label = document.createElement("span");
      label.className = "project-menu-label";
      label.textContent = sessionMenuLabels[actionId] || actionId;

      row.appendChild(handle);
      row.appendChild(checkbox);
      row.appendChild(label);
      sessionMenuList.appendChild(row);
    });
  }

  function clearSessionMenuDragState() {
    sessionMenuList.querySelectorAll(".project-menu-row").forEach((row) => {
      row.classList.remove("is-dragging", "drag-over");
    });
  }

  function reorderSessionMenuItem(fromIndex, toIndex) {
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= sessionMenuOrder.length ||
      toIndex >= sessionMenuOrder.length
    ) {
      return;
    }

    const next = [...sessionMenuOrder];
    const [item] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, item);
    sessionMenuOrder = next;
    sessionMenuDirty = true;
    renderSessionMenuList();
  }

  function renderLlmTip() {
    const tip = document.createElement("div");
    tip.className = "settings-tip";
    tip.textContent =
      uiStrings.llmTip ||
      "Tip: Use a fast, low-cost model when possible. Summarize and Auto Rename work well with lightweight models such as gpt-4o-mini or deepseek-chat — a large reasoning model is not required.";
    return tip;
  }

  const svgNs = "http://www.w3.org/2000/svg";
  const weuiEyeOnPath =
    "M12 17.8c4.034 0 7.686-2.25 9.648-5.8C19.686 8.45 16.034 6.2 12 6.2S4.314 8.45 2.352 12c1.962 3.55 5.614 5.8 9.648 5.8M12 5c4.808 0 8.972 2.848 11 7c-2.028 4.152-6.192 7-11 7s-8.972-2.848-11-7c2.028-4.152 6.192-7 11-7m0 9.8a2.8 2.8 0 1 0 0-5.6a2.8 2.8 0 0 0 0 5.6m0 1.2a4 4 0 1 1 0-8a4 4 0 0 1 0 8";
  const weuiEyeOffPath =
    "m18.67 16.973l2.755 2.755l-.849.848L3.85 3.85L4.697 3l2.855 2.855C8.932 5.303 10.432 5 12 5c4.808 0 8.972 2.848 11 7a12.65 12.65 0 0 1-4.33 4.973M8.486 6.79l1.664 1.664a4 4 0 0 1 5.398 5.398l2.255 2.255c1.574-1 2.904-2.403 3.845-4.106C19.686 8.45 16.034 6.2 12 6.2a10.8 10.8 0 0 0-3.514.59m6.152 6.152a2.8 2.8 0 0 0-3.579-3.579zm1.81 5.204c-1.38.552-2.88.855-4.448.855c-4.808 0-8.972-2.848-11-7a12.65 12.65 0 0 1 4.33-4.973l.867.867A11.36 11.36 0 0 0 2.352 12c1.962 3.55 5.614 5.8 9.648 5.8a10.8 10.8 0 0 0 3.514-.59l.934.935zM8.453 10.15l.909.91a2.8 2.8 0 0 0 3.579 3.579l.91.908a4 4 0 0 1-5.398-5.398z";

  function createWeuiPasswordIcon(pathD) {
    const svg = document.createElementNS(svgNs, "svg");
    svg.setAttribute("class", "settings-password-icon");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");

    const path = document.createElementNS(svgNs, "path");
    path.setAttribute("fill", "currentColor");
    path.setAttribute("fill-rule", "evenodd");
    path.setAttribute("d", pathD);
    svg.appendChild(path);

    return svg;
  }

  function setPasswordToggleIcon(button, passwordVisible) {
    button.replaceChildren(
      createWeuiPasswordIcon(passwordVisible ? weuiEyeOffPath : weuiEyeOnPath)
    );
  }

  function renderApiKeyField() {
    const wrapper = document.createElement("div");
    wrapper.className = "settings-field";

    const label = document.createElement("label");
    label.className = "settings-label";
    label.textContent = uiStrings.apiKeyLabel || "API Key";
    wrapper.appendChild(label);

    const description = document.createElement("div");
    description.className = "settings-description";
    description.textContent = llmApiKeyConfigured
      ? uiStrings.apiKeyDescriptionConfigured ||
        "Configured. Enter a new key to replace, or leave blank to keep the current key."
      : uiStrings.apiKeyDescriptionEmpty ||
        "OpenAI-compatible API key. Stored securely in VS Code Secret Storage.";
    wrapper.appendChild(description);

    const row = document.createElement("div");
    row.className = "settings-password-row";

    const input = document.createElement("input");
    input.className = "settings-input settings-password-input";
    input.type = "password";
    input.autocomplete = "off";
    input.placeholder = llmApiKeyConfigured
      ? uiStrings.apiKeyPlaceholderConfigured || "••••••••"
      : uiStrings.apiKeyPlaceholderEmpty || "sk-...";
    input.value = apiKeyInput;
    input.addEventListener("input", () => {
      apiKeyInput = input.value;
    });
    input.addEventListener("blur", () => {
      maybeAutoFetchModels();
    });

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "settings-password-toggle";
    setPasswordToggleIcon(toggle, false);
    toggle.setAttribute("aria-label", uiStrings.passwordToggleShow || "Show password");
    toggle.title = uiStrings.passwordToggleShow || "Show password";
    toggle.addEventListener("click", () => {
      const revealing = input.type === "password";
      input.type = revealing ? "text" : "password";
      setPasswordToggleIcon(toggle, revealing);
      const hideLabel = uiStrings.passwordToggleHide || "Hide password";
      const showLabel = uiStrings.passwordToggleShow || "Show password";
      toggle.setAttribute("aria-label", revealing ? hideLabel : showLabel);
      toggle.title = revealing ? hideLabel : showLabel;
      toggle.classList.toggle("is-visible", revealing);
    });

    row.appendChild(input);
    row.appendChild(toggle);
    wrapper.appendChild(row);

    return wrapper;
  }

  function buildLlmDraft() {
    const draft = { ...values };
    if (apiKeyInput.trim()) {
      draft["llm.apiKey"] = apiKeyInput.trim();
    }
    return draft;
  }

  function isLocalEndpointUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || "").trim());
      return (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]"
      );
    } catch {
      return false;
    }
  }

  function requestFetchModels(silent) {
    if (fetchingModels) {
      return;
    }
    const baseUrl = String(values["llm.baseUrl"] ?? "").trim();
    if (!baseUrl) {
      return;
    }
    const signature = `${baseUrl}|${apiKeyInput.trim()}|${llmApiKeyConfigured ? "1" : "0"}`;
    lastModelsSignature = signature;
    fetchingModels = true;
    if (!silent) {
      modelFetchStatusError = false;
      modelFetchStatusText = "";
    }
    updateModelPickerUi();
    vscode.postMessage({
      type: "fetchLlmModels",
      draft: buildLlmDraft(),
      silent: Boolean(silent)
    });
  }

  function maybeAutoFetchModels() {
    if (activeSectionId !== "llm" || fetchingModels) {
      return;
    }
    const baseUrl = String(values["llm.baseUrl"] ?? "").trim();
    if (!baseUrl) {
      return;
    }
    const hasAuth = llmApiKeyConfigured || Boolean(apiKeyInput.trim()) || isLocalEndpointUrl(baseUrl);
    if (!hasAuth) {
      return;
    }
    const signature = `${baseUrl}|${apiKeyInput.trim()}|${llmApiKeyConfigured ? "1" : "0"}`;
    if (signature === lastModelsSignature) {
      return;
    }
    requestFetchModels(true);
  }

  function updateModelPickerUi() {
    if (modelFetchBtn) {
      modelFetchBtn.disabled = fetchingModels;
      modelFetchBtn.textContent = fetchingModels
        ? uiStrings.buttonFetchingModels || "Fetching..."
        : uiStrings.buttonFetchModels || "Fetch Models";
    }
    if (modelSelectEl) {
      modelSelectEl.innerHTML = "";
      if (fetchedModels.length > 0) {
        const placeholder = document.createElement("option");
        placeholder.value = "";
        placeholder.textContent = uiStrings.modelsSelectPlaceholder || "Select a fetched model...";
        modelSelectEl.appendChild(placeholder);

        const currentModel = String(values["llm.model"] ?? "").trim();
        for (const modelId of fetchedModels) {
          const opt = document.createElement("option");
          opt.value = modelId;
          opt.textContent = modelId;
          if (modelId === currentModel) {
            opt.selected = true;
          }
          modelSelectEl.appendChild(opt);
        }
        modelSelectEl.classList.remove("hidden");
      } else {
        modelSelectEl.classList.add("hidden");
      }
    }
    if (modelStatusEl) {
      modelStatusEl.textContent = modelFetchStatusText;
      modelStatusEl.classList.toggle("hidden", !modelFetchStatusText);
      modelStatusEl.classList.toggle("error", modelFetchStatusError);
    }
  }

  function renderField(field) {
    const wrapper = document.createElement("div");
    wrapper.className = "settings-field";
    wrapper.dataset.fieldKey = field.key;
    renderedFields.set(field.key, field);

    const label = document.createElement("label");
    label.className = "settings-label";
    label.textContent = field.label;
    wrapper.appendChild(label);

    const description = document.createElement("div");
    description.className = "settings-description";
    description.textContent = field.description;
    wrapper.appendChild(description);

    if (field.type === "boolean") {
      const row = document.createElement("div");
      row.className = "settings-checkbox-row";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(values[field.key]);
      input.addEventListener("change", () => {
        setFieldValue(field.key, input.checked);
      });
      row.appendChild(input);
      wrapper.appendChild(row);
      return wrapper;
    }

    if (field.type === "enum" && field.enum) {
      const select = document.createElement("select");
      select.className = "settings-select";
      for (const option of field.enum) {
        const el = document.createElement("option");
        el.value = option;
        el.textContent = field.enumLabels?.[option] || option;
        select.appendChild(el);
      }
      select.value = String(values[field.key] ?? field.default);
      select.addEventListener("change", () => {
        setFieldValue(field.key, select.value);
      });
      wrapper.appendChild(select);
      return wrapper;
    }

    if (field.type === "stringArray") {
      const textarea = document.createElement("textarea");
      textarea.className = "settings-textarea";
      textarea.rows = 3;
      const current = values[field.key] ?? field.default;
      textarea.value = Array.isArray(current) ? current.join("\n") : String(current ?? "");
      textarea.addEventListener("input", () => {
        setFieldValue(
          field.key,
          textarea.value
            .split("\n")
            .map((entry) => entry.trim())
            .filter(Boolean)
        );
      });
      wrapper.appendChild(textarea);
      return wrapper;
    }

    if (field.key === "llm.model") {
      const row = document.createElement("div");
      row.className = "settings-model-row";

      const input = document.createElement("input");
      input.className = "settings-input settings-model-input";
      input.type = "text";
      input.value = String(values[field.key] ?? field.default);
      input.addEventListener("input", () => {
        setFieldValue(field.key, input.value);
        if (modelSelectEl) {
          modelSelectEl.value = fetchedModels.includes(input.value.trim()) ? input.value.trim() : "";
        }
      });

      const fetchBtn = document.createElement("button");
      fetchBtn.type = "button";
      fetchBtn.className = "settings-secondary-button settings-model-fetch-btn";
      fetchBtn.addEventListener("click", () => {
        requestFetchModels(false);
      });

      const select = document.createElement("select");
      select.className = "settings-select settings-model-select hidden";
      select.addEventListener("change", () => {
        if (!select.value) {
          return;
        }
        setFieldValue(field.key, select.value);
        input.value = select.value;
      });

      const status = document.createElement("div");
      status.className = "settings-model-status hidden";

      modelFetchBtn = fetchBtn;
      modelSelectEl = select;
      modelStatusEl = status;

      row.appendChild(input);
      row.appendChild(fetchBtn);
      wrapper.appendChild(row);
      wrapper.appendChild(select);
      wrapper.appendChild(status);
      updateModelPickerUi();
      return wrapper;
    }

    const input = document.createElement("input");
    input.className = "settings-input";
    input.type = field.type === "number" ? "number" : "text";
    if (field.minimum !== undefined) {
      input.min = String(field.minimum);
    }
    if (field.maximum !== undefined) {
      input.max = String(field.maximum);
    }
    input.value = String(values[field.key] ?? field.default);
    input.addEventListener("input", () => {
      setFieldValue(field.key, field.type === "number" ? Number(input.value) : input.value);
    });
    if (field.key === "llm.baseUrl") {
      input.addEventListener("blur", () => {
        maybeAutoFetchModels();
      });
    }
    wrapper.appendChild(input);
    return wrapper;
  }

  function applyStaticUiStrings() {
    const navTitle = document.querySelector(".settings-nav-title");
    if (navTitle) {
      navTitle.textContent = uiStrings.navTitle || "Settings";
    }
    if (saveBtn) {
      saveBtn.textContent = uiStrings.buttonSave || "Save";
    }
    if (testLlmBtn) {
      testLlmBtn.textContent = uiStrings.buttonTestConnection || "Test Connection";
    }
    if (resetProjectMenuBtn) {
      resetProjectMenuBtn.textContent = uiStrings.buttonResetDefaults || "Reset to Defaults";
    }
    if (resetSessionMenuBtn) {
      resetSessionMenuBtn.textContent = uiStrings.buttonResetDefaults || "Reset to Defaults";
    }
    const llmHint = document.querySelector("#llm-actions .settings-hint");
    if (llmHint) {
      llmHint.textContent = uiStrings.hintTestConnection || llmHint.textContent;
    }
    const projectHint = document.querySelector("#project-menu-actions .settings-hint");
    if (projectHint) {
      projectHint.textContent = uiStrings.hintProjectMenu || projectHint.textContent;
    }
    const sessionHint = document.querySelector("#session-menu-actions .settings-hint");
    if (sessionHint) {
      sessionHint.textContent = uiStrings.hintSessionMenu || sessionHint.textContent;
    }
    const mcpHint = document.getElementById("mcp-hint");
    if (mcpHint) {
      mcpHint.textContent = uiStrings.mcpHint || "";
    }
    const pluginsHint = document.getElementById("plugins-hint");
    if (pluginsHint) {
      pluginsHint.textContent = uiStrings.pluginsHint || "";
    }
    if (runPluginHealthBtn) {
      runPluginHealthBtn.textContent = uiStrings.pluginsButtonRun || "Run Self-Check";
    }
    if (configureMcpBtn) {
      configureMcpBtn.textContent = uiStrings.mcpButtonConfigure || "Configure Local MCP Server…";
    }
    if (verifyMcpBtn) {
      verifyMcpBtn.textContent = uiStrings.mcpButtonVerify || "Verify MCP Registration";
    }
    if (copyMcpPromptBtn) {
      copyMcpPromptBtn.textContent = uiStrings.mcpButtonCopyPrompt || "Copy Agent Install Prompt";
    }
    if (openMcpGuideBtn) {
      openMcpGuideBtn.textContent = uiStrings.mcpButtonGuide || "MCP Guide";
    }
    if (configureRecallHookBtn) {
      configureRecallHookBtn.textContent = uiStrings.recallHookButtonConfigure || "Configure Recall Hook…";
    }
    const recallHookTitle = document.getElementById("recall-hook-title");
    if (recallHookTitle) {
      recallHookTitle.textContent = uiStrings.recallHookTitle || "Automatic Recall Hook";
    }
    const recallHookDesc = document.getElementById("recall-hook-desc");
    if (recallHookDesc) {
      recallHookDesc.textContent = uiStrings.recallHookDescription || "";
    }
    renderRecallHookStatus();
    const mcpExamplesTitle = document.getElementById("mcp-examples-title");
    if (mcpExamplesTitle) {
      mcpExamplesTitle.textContent = uiStrings.mcpExamplesSectionTitle || "What You Can Ask Your Agent";
    }
    const mcpExamplesDesc = document.getElementById("mcp-examples-desc");
    if (mcpExamplesDesc) {
      mcpExamplesDesc.textContent = uiStrings.mcpExamplesSectionDescription || "";
    }
    const mcpToolsTitle = document.getElementById("mcp-tools-title");
    if (mcpToolsTitle) {
      mcpToolsTitle.textContent = uiStrings.mcpToolsSectionTitle || "Included MCP Services (Tools)";
    }
    const mcpToolsDesc = document.getElementById("mcp-tools-desc");
    if (mcpToolsDesc) {
      mcpToolsDesc.textContent = uiStrings.mcpToolsSectionDescription || "";
    }
    const mcpClientsTitle = document.getElementById("mcp-clients-title");
    if (mcpClientsTitle) {
      mcpClientsTitle.textContent = uiStrings.mcpClientsSectionTitle || "Supported Agents & Clients";
    }
    if (sectionTitle && sectionTitle.textContent.trim() === "Loading...") {
      sectionTitle.textContent = uiStrings.loading || sectionTitle.textContent;
    }
    if (footerHint) {
      footerHint.textContent = uiStrings.footerHint || "";
    }
    if (linkDocumentationBtn) {
      linkDocumentationBtn.textContent = uiStrings.linkDocumentation || "Documentation";
    }
    if (linkReportIssueBtn) {
      linkReportIssueBtn.textContent = uiStrings.linkReportIssue || "Report Issue";
    }
    if (linkOpenVscodeSettingsBtn) {
      linkOpenVscodeSettingsBtn.textContent = uiStrings.linkOpenVscodeSettings || "Open in VS Code Settings";
    }
    if (linkSupportBtn) {
      linkSupportBtn.textContent = uiStrings.linkSupport || "Support the Author";
    }
  }

  function showStatus(text, kind) {
    statusBanner.textContent = text;
    statusBanner.className = `settings-status ${kind}`;
    statusBanner.classList.remove("hidden");
    window.setTimeout(() => {
      statusBanner.classList.add("hidden");
    }, 3000);
  }

  vscode.postMessage({ type: "ready" });
})();