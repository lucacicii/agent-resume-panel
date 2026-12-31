(function (root) {
  function createScopedDocument(rawDocument, scopeRoot, listeners) {
    if (!scopeRoot || scopeRoot === rawDocument) {
      const trackedRaw = {
        addEventListener(type, fn, opts) {
          rawDocument.addEventListener(type, fn, opts);
          listeners.push(() => rawDocument.removeEventListener(type, fn, opts));
        }
      };
      return new Proxy(rawDocument, {
        get(target, prop) {
          if (prop === "addEventListener") {
            return trackedRaw.addEventListener;
          }
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    }
    const eventTarget = scopeRoot;
    return new Proxy(rawDocument, {
      get(target, prop) {
        if (prop === "getElementById") {
          return (id) => (typeof scopeRoot.getElementById === "function"
            ? scopeRoot.getElementById(id)
            : scopeRoot.querySelector?.(`#${id}`) || null);
        }
        if (prop === "addEventListener") {
          return (type, fn, opts) => {
            eventTarget.addEventListener(type, fn, opts);
            listeners.push(() => eventTarget.removeEventListener(type, fn, opts));
          };
        }
        if (prop === "removeEventListener") {
          return (type, fn, opts) => eventTarget.removeEventListener(type, fn, opts);
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
  }

  function createScopedWindow(realWindow, artifacts, listeners) {
    return new Proxy(realWindow, {
      get(target, prop) {
        if (prop === "AcpArtifacts" && artifacts) {
          return artifacts;
        }
        if (prop === "addEventListener") {
          return (type, fn, opts) => {
            target.addEventListener(type, fn, opts);
            listeners.push(() => target.removeEventListener(type, fn, opts));
          };
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
  }

  function createScopedVscode(api, viewId, stateStore) {
    if (!viewId && !stateStore) {
      return api;
    }
    return {
      postMessage(message) {
        return api.postMessage(viewId ? { ...message, __acpViewId: viewId } : message);
      },
      getState() {
        return stateStore ? stateStore.get(viewId) : api.getState();
      },
      setState(state) {
        if (stateStore) {
          stateStore.set(viewId, state);
        } else {
          api.setState(state);
        }
      }
    };
  }

  function createAcpChatView(options) {
  const viewId = options?.viewId || null;
  const realDocument = options?.ownerDocument || options?.document || root.document;
  const listeners = [];
  const disposeFns = [];
  const document = createScopedDocument(realDocument, options?.root, listeners);
  const window = createScopedWindow(root, options?.artifacts, listeners);
  const vscode = createScopedVscode(options?.vscode || acquireVsCodeApi(), viewId, options?.stateStore);
  const realBody = realDocument?.body || null;
  const rootClassEl = options?.classTarget || realBody;
  const headerIcon = document.getElementById("header-icon");
  const headerTitle = document.getElementById("header-title");
  const headerMeta = document.getElementById("header-meta");
  const headerUsage = document.getElementById("header-usage");
  const longChatMemoryBtn = document.getElementById("long-chat-memory-btn");
  const longChatMemoryLabel = document.getElementById("long-chat-memory-label");
  const statusPill = document.getElementById("status-pill");
  const statusDot = document.getElementById("status-dot");
  const statusLabelEl = document.getElementById("status-label");
  const messagesEl = document.getElementById("messages");
  const messagesInner = document.getElementById("messages-inner");
  const emptyStateEl = document.getElementById("empty-state");
  const scrollBottomBtn = document.getElementById("scroll-bottom");
  const composerCard = document.getElementById("composer-card");
  const input = document.getElementById("input");
  const sendStopBtn = document.getElementById("send-stop");
  const reconnectBtn = document.getElementById("reconnect");
  const attachBtn = document.getElementById("attach");
  const slashTriggerBtn = document.getElementById("slash-trigger");
  const slashMenuEl = document.getElementById("slash-menu");
  const mentionMenuEl = document.getElementById("mention-menu");
  const configControlsEl = document.getElementById("config-controls");
  const fileInput = document.getElementById("file-input");
  const pendingImagesEl = document.getElementById("pending-images");
  const lightboxEl = document.getElementById("image-lightbox");
  const lightboxImg = document.getElementById("image-lightbox-img");
  const dispatchToggleBtn = document.getElementById("dispatch-toggle");
  const dispatchBadge = document.getElementById("dispatch-badge");
  const dispatchDecisionsEl = document.getElementById("dispatch-decisions");
  const dispatchActiveStrip = document.getElementById("dispatch-active-strip");
  const pipelinePinnedBar = document.getElementById("pipeline-pinned-bar");
  const dispatchDrawer = document.getElementById("dispatch-drawer");
  const dispatchTitleEl = document.getElementById("dispatch-title");
  const dispatchList = document.getElementById("dispatch-list");
  const dispatchCounts = document.getElementById("dispatch-counts");
  const dispatchClose = document.getElementById("dispatch-close");
  const dispatchDetail = document.getElementById("dispatch-detail");
  const dispatchDetailName = document.getElementById("dispatch-detail-name");
  const dispatchOutputRow = document.getElementById("dispatch-output-row");
  const dispatchOutputName = document.getElementById("dispatch-output-name");
  const dispatchOutputOpen = document.getElementById("dispatch-output-open");
  const dispatchOutputCite = document.getElementById("dispatch-output-cite");
  const dispatchScreen = document.getElementById("dispatch-screen");
  const dispatchInputRow = document.getElementById("dispatch-input-row");
  const dispatchInput = document.getElementById("dispatch-input");
  const dispatchSend = document.getElementById("dispatch-send");
  const dispatchStop = document.getElementById("dispatch-stop");
  const dispatchOpen = document.getElementById("dispatch-open");
  const dispatchPreview = document.getElementById("dispatch-preview");
  const dispatchRefresh = document.getElementById("dispatch-refresh");
  const dispatchNotice = document.getElementById("dispatch-notice");

  const MAX_IMAGES = 4;
  const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
  const ALLOWED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

  let streamingRow = null;
  let streamingMessageId = null;
  let lastInit = null;
  let uiStrings = {};
  let dispatchTasks = [];
  let dispatchPipelines = [];
  let dispatchDecisions = [];
  let pinnedPipelineId = null;
  let filterPipelineId = null;
  let failedWakeupAlert = null;
  const dispatchTaskById = new Map();
  const messageTaskIds = new Set();
  const taskFallbackMeta = new Map();
  let lastTaskEnhanceSignature = "";
  let dispatchSelectedId = null;
  let dispatchDrawerOpen = false;
  let dispatchCompletedOpen = null;
  let dispatchStopConfirmTaskId = null;
  let dispatchStopConfirmTimer = null;
  let dispatchStoppingTaskId = null;
  let dispatchProjects = [];
  let dispatchAgents = [];
  let longChatSummary = null;
  let imageUploadEnabled = false;
  let pendingImages = [];
  let availableCommands = [];
  let filteredCommands = [];
  let slashActiveIndex = 0;
  let slashMenuOpen = false;
  let filteredMentionAgents = [];
  let filteredMentionProjects = [];
  let mentionSection = "agents";
  let mentionUserPinnedSection = false;
  let mentionAgentIndex = 0;
  let mentionProjectIndex = 0;
  let mentionMenuOpen = false;
  let mentionRange = null;
  let autoScrollEnabled = true;
  let pendingDelta = null;
  let rafId = null;
  let draftRestored = false;
  let draftSaveTimer = null;
  let dragDepth = 0;
  const rowById = new Map();
  let streamText = "";
  let streamThinking = "";
  let streamView = null; // { id, mdHtml, mdUpTo, lastMdAt, mdDirty }
  const HISTORY_WINDOW = 80;
  const HISTORY_CHUNK = 100;
  const MARKDOWN_STREAM_INTERVAL = 700;
  let historyOlder = [];
  let historySentinel = null;
  let historyObserver = null;
  let historyLoadingOlder = false;
  let historyLoadTimer = null;
  let historyGen = 0;

  function isLightTheme() {
    const hasLightClass = (el) =>
      Boolean(el?.classList?.contains("vscode-light") || el?.classList?.contains("vscode-high-contrast-light"));
    return hasLightClass(rootClassEl) || hasLightClass(realBody);
  }

  function syncRootThemeClass() {
    if (!rootClassEl || rootClassEl === realBody) {
      return;
    }
    rootClassEl.classList.toggle(
      "vscode-light",
      Boolean(
        realBody?.classList.contains("vscode-light") ||
          realBody?.classList.contains("vscode-high-contrast-light")
      )
    );
  }

  function resolveAgentIcon(iconEntry) {
    if (!iconEntry) {
      return "";
    }
    if (typeof iconEntry === "string") {
      return iconEntry;
    }
    return isLightTheme() ? iconEntry.light || iconEntry.dark || "" : iconEntry.dark || iconEntry.light || "";
  }

  function formatUi(template, ...args) {
    let text = template || "";
    args.forEach((arg, index) => {
      text = text.replaceAll(`{${index}}`, String(arg));
    });
    return text;
  }

  function newId() {
    return typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `img-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function statusLabel(state) {
    if (state?.status === "needs_input") {
      return uiStrings.statusNeedsInput || "needs approval";
    }
    if (state?.isConnecting) {
      return uiStrings.statusConnecting || "connecting";
    }
    if (state?.isRunning) {
      return uiStrings.statusRunning || "running";
    }
    if (state?.status === "error") {
      return uiStrings.statusError || "error";
    }
    return uiStrings.statusReady || "ready";
  }

  function updateStatusBadge(state) {
    if (!statusPill) {
      return;
    }
    let kind = "ready";
    if (state?.status === "needs_input") {
      kind = "needs_input";
    } else if (state?.isConnecting) {
      kind = "connecting";
    } else if (state?.isRunning) {
      kind = "running";
    } else if (state?.status === "error") {
      kind = "error";
    }
    statusPill.className = `status-pill ${kind}`;
    if (statusDot) {
      statusDot.className = `status-dot ${kind}`;
    }
    if (statusLabelEl) {
      statusLabelEl.textContent = statusLabel(state);
    }
  }

  function formatCompactTokens(value) {
    const n = Number(value) || 0;
    if (n >= 1000) {
      return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
    }
    return String(n);
  }

  function renderLongChatMeta() {
    if (!lastInit?.isLongChat) {
      return;
    }
    const parts = [lastInit.providerLabel || lastInit.provider];
    if (longChatSummary) {
      if (longChatSummary.compactCount > 0) {
        parts.push(
          formatUi(uiStrings.longChatMetaCompacts || "compacted #{0}", longChatSummary.compactCount)
        );
      }
      if (longChatSummary.factsCount > 0) {
        parts.push(
          formatUi(uiStrings.longChatMetaFacts || "{0} memories", longChatSummary.factsCount)
        );
      }
    }
    headerMeta.textContent = parts.filter(Boolean).join(" · ");
  }

  function renderLongChatMemoryButton() {
    if (!longChatMemoryBtn || !longChatMemoryLabel) {
      return;
    }
    const isLongChat = Boolean(lastInit?.isLongChat);
    longChatMemoryBtn.hidden = !isLongChat;
    if (!isLongChat) {
      return;
    }
    const summary = longChatSummary || {
      compactCount: 0,
      factsCount: 0,
      summaryNodesCount: 0,
      sessionTokenGrowth: 0,
      sessionTokenBudget: 48_000,
      sessionCharGrowth: 0,
      sessionCharBudget: 192_000,
      isCompacting: false
    };
    const isCompacting = Boolean(summary.isCompacting);
    const busy = Boolean(lastInit?.isRunning || lastInit?.isConnecting || isCompacting);
    longChatMemoryBtn.disabled = busy;
    longChatMemoryBtn.classList.toggle("is-compacting", isCompacting);

    const tokenRatio =
      summary.sessionTokenBudget > 0 ? summary.sessionTokenGrowth / summary.sessionTokenBudget : 0;
    const charRatio =
      summary.sessionCharBudget > 0 ? summary.sessionCharGrowth / summary.sessionCharBudget : 0;
    const ratio = Math.max(tokenRatio, charRatio);
    longChatMemoryBtn.classList.toggle("is-near-budget", !isCompacting && ratio >= 0.75);

    if (isCompacting) {
      longChatMemoryLabel.textContent = uiStrings.longChatCompacting || "Compacting…";
    } else if (summary.sessionTokenGrowth > 0) {
      longChatMemoryLabel.textContent = `${formatCompactTokens(summary.sessionTokenGrowth)}/${formatCompactTokens(summary.sessionTokenBudget)}`;
    } else if (summary.sessionCharGrowth > 0) {
      longChatMemoryLabel.textContent = `${Math.min(100, Math.round(charRatio * 100))}%`;
    } else {
      longChatMemoryLabel.textContent = uiStrings.longChatCompactShort || "Compact";
    }

    const tooltipLines = [
      formatUi(
        uiStrings.longChatCompactTooltip || "Click to compact context in-place (auto at {0} tokens)",
        formatCompactTokens(summary.sessionTokenBudget)
      ),
      formatUi(
        uiStrings.longChatMemoryTooltipStats || "Growth: {0} / {1} tokens · Compacts: #{2} · Facts: {3}",
        summary.sessionTokenGrowth.toLocaleString(),
        summary.sessionTokenBudget.toLocaleString(),
        summary.compactCount,
        summary.factsCount
      )
    ];
    if (lastInit?.usage?.used != null && lastInit?.usage?.size != null) {
      tooltipLines.push(
        formatUi(
          uiStrings.contextUsageTooltip || "Context window: {0} / {1}",
          lastInit.usage.used.toLocaleString(),
          lastInit.usage.size.toLocaleString()
        )
      );
    }
    const tooltip = tooltipLines.join("\n");
    longChatMemoryBtn.title = tooltip;
    longChatMemoryBtn.setAttribute("aria-label", uiStrings.longChatCompactShort || "Compact context");
  }

  function renderHeader(init) {
    if (!init) {
      return;
    }
    lastInit = init;
    if (init.uiStrings) {
      uiStrings = init.uiStrings;
    }
    if (init.longChat) {
      longChatSummary = init.longChat;
    }

    const iconSrc = resolveAgentIcon(init.agentIcon);
    if (headerIcon) {
      if (iconSrc) {
        headerIcon.src = iconSrc;
        headerIcon.hidden = false;
      } else {
        headerIcon.hidden = true;
      }
    }

    headerTitle.textContent = init.title || uiStrings.defaultTitle || "ACP Chat";
    if (init.isLongChat) {
      renderLongChatMeta();
    } else {
      const metaParts = [init.providerLabel || init.provider, init.projectPath].filter(Boolean);
      headerMeta.textContent = metaParts.join(" · ");
    }
    updateStatusBadge(init);
    renderUsage(init.usage);
    renderLongChatMemoryButton();
    renderEmptyState();
  }

  function renderUsage(usage) {
    if (!headerUsage) {
      return;
    }
    if (lastInit?.isLongChat) {
      headerUsage.hidden = true;
      renderLongChatMemoryButton();
      return;
    }
    if (!usage || (usage.used == null && usage.size == null && usage.costAmount == null)) {
      headerUsage.hidden = true;
      return;
    }

    const parts = [];
    if (usage.used != null && usage.size != null) {
      const pct = usage.size > 0 ? Math.round((usage.used / usage.size) * 100) : 0;
      parts.push(`${pct}%`);
      headerUsage.title = formatUi(
        uiStrings.contextUsageTooltip || "Context window: {0} / {1}",
        usage.used.toLocaleString(),
        usage.size.toLocaleString()
      );
    }
    if (usage.costAmount != null) {
      const currency = usage.costCurrency || "USD";
      const prefix = currency === "USD" ? "$" : `${currency} `;
      parts.push(`${prefix}${usage.costAmount.toFixed(4)}`);
    }

    if (!parts.length) {
      headerUsage.hidden = true;
      return;
    }
    headerUsage.textContent = parts.join(" · ");
    headerUsage.hidden = false;
  }

  function applyStarterPrompt(promptText) {
    if (!input || !promptText) {
      return;
    }
    input.value = promptText;
    resizeInput();
    updateSendStopButton();
    saveDraft();
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }

  function renderEmptyState() {
    if (!emptyStateEl) {
      return;
    }
    const hasMessages = Boolean(messagesInner && messagesInner.children.length > 0);
    if (hasMessages || !lastInit) {
      emptyStateEl.hidden = true;
      return;
    }

    emptyStateEl.hidden = false;
    emptyStateEl.replaceChildren();

    const iconSrc = resolveAgentIcon(lastInit.agentIcon);
    if (iconSrc) {
      const icon = document.createElement("img");
      icon.className = "empty-state-icon";
      icon.src = iconSrc;
      icon.alt = "";
      emptyStateEl.appendChild(icon);
    }

    const title = document.createElement("div");
    title.className = "empty-state-title";
    title.textContent = lastInit.isLongChat
      ? lastInit.title || "Long Chat"
      : lastInit.providerLabel || lastInit.provider || uiStrings.defaultTitle || "ACP Chat";
    emptyStateEl.appendChild(title);

    if (!lastInit.isLongChat && lastInit.projectPath) {
      const pathEl = document.createElement("div");
      pathEl.className = "empty-state-path";
      pathEl.textContent = lastInit.projectPath;
      emptyStateEl.appendChild(pathEl);
    }

    if (lastInit.isLongChat) {
      const primaryAgent = dispatchAgents[0]?.id || "claude";
      const reviewAgent = dispatchAgents[1]?.id || primaryAgent;
      const starters = [
        {
          label: uiStrings.longChatStarterPipelineTitle || "Multi-agent pipeline",
          prompt: formatUi(
            uiStrings.longChatStarterPipelinePrompt ||
              "Have @{0} implement the change, then have @{1} review it and send feedback back to @{0} to resolve.",
            primaryAgent,
            reviewAgent
          )
        },
        {
          label: uiStrings.longChatStarterDispatchTitle || "Dispatch a worker",
          prompt: formatUi(
            uiStrings.longChatStarterDispatchPrompt || "@{0} ",
            primaryAgent
          )
        },
        {
          label: uiStrings.longChatStarterRecallTitle || "Recall past context",
          prompt:
            uiStrings.longChatStarterRecallPrompt ||
            "Search our earlier discussion and summarize the open decisions and TODOs."
        }
      ];
      const starterList = document.createElement("div");
      starterList.className = "empty-starters";
      for (const starter of starters) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "empty-starter-btn";
        btn.textContent = starter.label;
        btn.addEventListener("click", () => applyStarterPrompt(starter.prompt));
        starterList.appendChild(btn);
      }
      emptyStateEl.appendChild(starterList);
    } else {
      const hint = document.createElement("div");
      hint.className = "empty-state-hint";
      hint.textContent =
        uiStrings.emptyHint ||
        "Start a conversation in this workspace. Ask questions, inspect files, or run tasks.";
      emptyStateEl.appendChild(hint);
    }

    const shortcuts = document.createElement("div");
    shortcuts.className = "empty-state-shortcuts";
    const items = [
      uiStrings.emptyShortcutSend || "Enter to send",
      uiStrings.emptyShortcutNewline || "Shift+Enter for new line"
    ];
    if (lastInit.isLongChat && dispatchAgents.length) {
      items.push(uiStrings.emptyShortcutMention || "@ to target agents");
    } else if (availableCommands.length) {
      items.push(uiStrings.emptyShortcutSlash || "/ for commands");
    }
    if (imageUploadEnabled) {
      items.push(uiStrings.emptyShortcutImages || "Paste or drop images");
    }
    for (const label of items) {
      const chip = document.createElement("span");
      chip.className = "empty-shortcut";
      chip.textContent = label;
      shortcuts.appendChild(chip);
    }
    emptyStateEl.appendChild(shortcuts);
  }

  function applyStaticUi() {
    if (reconnectBtn) {
      const label = uiStrings.reconnect || "Reconnect";
      reconnectBtn.title = label;
      reconnectBtn.setAttribute("aria-label", label);
    }
    if (attachBtn) {
      const label = uiStrings.attachImage || "Attach image";
      attachBtn.title = label;
      attachBtn.setAttribute("aria-label", label);
    }
    if (slashTriggerBtn) {
      const label = uiStrings.slashCommands || "Slash commands";
      slashTriggerBtn.title = label;
      slashTriggerBtn.setAttribute("aria-label", label);
    }
    if (scrollBottomBtn) {
      const label = uiStrings.scrollToBottom || "Scroll to bottom";
      scrollBottomBtn.title = label;
      scrollBottomBtn.setAttribute("aria-label", label);
    }
    if (dispatchTitleEl) {
      dispatchTitleEl.textContent = uiStrings.dispatchWorkers || "Workers";
    }
    if (dispatchClose) {
      const label = uiStrings.dispatchClose || "Close";
      dispatchClose.title = label;
      dispatchClose.setAttribute("aria-label", label);
    }
    updateComposerChrome(lastInit);
    updateSendStopButton();
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatJson(value) {
    if (value == null) {
      return "";
    }
    if (typeof value === "string") {
      return value;
    }
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }

  function renderToolCallContent(content) {
    if (!Array.isArray(content) || !content.length) {
      return "";
    }

    return content
      .map((item) => {
        if (item && typeof item === "object") {
          if (item.type === "text" && typeof item.text === "string") {
            return item.text;
          }
          return formatJson(item);
        }
        return String(item);
      })
      .filter(Boolean)
      .join("\n");
  }

  function renderMarkdown(text) {
    if (window.AcpMarkdown && typeof window.AcpMarkdown.renderMarkdown === "function") {
      return window.AcpMarkdown.renderMarkdown(text);
    }
    return null;
  }

  function copyWithFeedback(text, button) {
    if (!text) {
      return;
    }
    const done = () => {
      if (!button) {
        return;
      }
      const original = button.textContent;
      button.classList.add("copied");
      button.textContent = uiStrings.copied || "Copied";
      setTimeout(() => {
        button.classList.remove("copied");
        button.textContent = uiStrings.copy || original || "Copy";
      }, 1500);
    };

    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text).then(done).catch(() => {
        vscode.postMessage({ type: "copyText", text });
        done();
      });
    } else {
      vscode.postMessage({ type: "copyText", text });
      done();
    }
  }

  function enhanceCodeBlocks(container, messageId) {
    if (messageId) {
      window.AcpArtifacts?.clearMessageArtifacts(messageId);
    }
    const pres = container.querySelectorAll("pre");
    for (const pre of pres) {
      if (
        pre.parentElement?.classList.contains("code-block-wrap") ||
        pre.parentElement?.classList.contains("artifact-card")
      ) {
        continue;
      }
      if (
        window.AcpArtifacts &&
        window.AcpArtifacts.tryEnhancePre(pre, {
          messageId,
          uiStrings,
          copyWithFeedback,
          postMessage: (msg) => vscode.postMessage(msg)
        })
      ) {
        continue;
      }
      const codeEl = pre.querySelector("code");
      const langClass = [...(codeEl?.classList ?? [])].find((c) => c.startsWith("language-"));
      const lang = langClass ? langClass.slice("language-".length) : "code";

      if (codeEl && lang && lang !== "code") {
        window.AcpMarkdown?.highlightCodeBlock?.(codeEl, lang);
      }

      const wrap = document.createElement("div");
      wrap.className = "code-block-wrap";

      const header = document.createElement("div");
      header.className = "code-block-header";

      const langLabel = document.createElement("span");
      langLabel.className = "code-block-lang";
      langLabel.textContent = lang;

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-copy-btn";
      copyBtn.textContent = uiStrings.copy || "Copy";
      copyBtn.addEventListener("click", () => {
        copyWithFeedback(codeEl ? codeEl.textContent || "" : pre.textContent || "", copyBtn);
      });

      header.append(langLabel, copyBtn);
      pre.parentNode?.insertBefore(wrap, pre);
      wrap.append(header, pre);
    }
    if (window.AcpArtifacts && typeof window.AcpArtifacts.tryEnhanceTable === "function") {
      const tables = [...container.querySelectorAll("table")];
      for (const table of tables) {
        window.AcpArtifacts.tryEnhanceTable(table, {
          messageId,
          uiStrings,
          copyWithFeedback,
          postMessage: (msg) => vscode.postMessage(msg)
        });
      }
    }
    window.AcpMarkdown?.renderMathInElement?.(container);
  }

  const FILE_LINE_SUFFIX_RE =
    /(?::\d+(?:-\d+|:\d+)?|#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?|\(\d+(?:,\d+)?\))$/i;
  const FILE_EXT_RE = /\.[A-Za-z0-9]{1,10}(?=$|[:#(])/;
  const KNOWN_BARE_FILENAMES_RE =
    /(?:^|[\\/])(?:Makefile|Dockerfile|Jenkinsfile|Procfile|README|LICENSE|Cargo\.lock|Gemfile|Rakefile|\.[A-Za-z0-9._-]+)(?=$|[:#(])/;
  const PLAIN_FILE_PATH_RE =
    /(?:file:\/\/[^\s"'`<>()[\]]+|(?:~|\.\.?|\/[A-Za-z0-9._-]+)\/[A-Za-z0-9._@\-/]+(?:\.[A-Za-z0-9]{1,10})?(?::\d+(?:-\d+|:\d+)?|#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?)?|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10}(?::\d+(?:-\d+|:\d+)?|#L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?)?)/g;

  function looksLikeFileReference(raw) {
    const text = (raw || "").trim();
    if (!text || text.length > 400 || /[\r\n\t]/.test(text)) {
      return false;
    }
    if (/[|&;<>`$=]/.test(text) || /\s{2,}/.test(text)) {
      return false;
    }
    if (/^(?:https?|mailto|ftp|tel|vscode|vscode-insiders|data|javascript):/i.test(text)) {
      return false;
    }
    if (/^file:\/\//i.test(text)) {
      return true;
    }
    if (/^(?:~\/|\.\/|\.\.\/|[A-Za-z]:[\\/])/.test(text)) {
      return !/\s/.test(text) || FILE_EXT_RE.test(text) || FILE_LINE_SUFFIX_RE.test(text);
    }
    // POSIX absolute path with at least 2 segments (avoid matching slash commands like /plan)
    if (/^\/[^/\s]+\/[^/\s]+/.test(text)) {
      return !/\s/.test(text) || FILE_EXT_RE.test(text) || FILE_LINE_SUFFIX_RE.test(text);
    }
    if (/\s/.test(text)) {
      return false;
    }
    // Relative path with directory separator and file extension, known filename, or line suffix
    if (text.includes("/") && !text.startsWith("//")) {
      return (
        FILE_EXT_RE.test(text) ||
        KNOWN_BARE_FILENAMES_RE.test(text) ||
        FILE_LINE_SUFFIX_RE.test(text)
      );
    }
    // Bare filename with extension AND explicit line/range suffix (e.g. acpChatPanel.ts:728)
    if (FILE_EXT_RE.test(text) && FILE_LINE_SUFFIX_RE.test(text)) {
      return !/^v?\d+\.\d+/i.test(text);
    }
    return false;
  }

  function enhanceFileReferences(container) {
    // 1. Inline <code> elements containing file paths
    const inlineCodes = container.querySelectorAll("code");
    for (const code of inlineCodes) {
      if (code.closest("pre, a, button") || code.classList.contains("file-path-code")) {
        continue;
      }
      const raw = (code.textContent || "").trim();
      if (!looksLikeFileReference(raw)) {
        continue;
      }
      code.classList.add("file-path-code");
      code.dataset.fileRef = raw;
      code.setAttribute("role", "button");
      code.setAttribute("tabindex", "0");
      code.title = formatUi(uiStrings.openFileTooltip || "Open {0}", raw);
    }

    // 2. Plain text nodes inside paragraphs / list items
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    let current;
    while ((current = walker.nextNode())) {
      const parent = current.parentElement;
      if (!parent || parent.closest("pre, code, a, button, script, style")) {
        continue;
      }
      if (current.nodeValue && (current.nodeValue.includes("/") || current.nodeValue.includes("file://"))) {
        textNodes.push(current);
      }
    }

    for (const node of textNodes) {
      const text = node.nodeValue || "";
      PLAIN_FILE_PATH_RE.lastIndex = 0;
      let match;
      let lastIndex = 0;
      let fragment = null;

      while ((match = PLAIN_FILE_PATH_RE.exec(text)) !== null) {
        let candidate = match[0];
        const start = match.index;
        const prevChar = start > 0 ? text[start - 1] : "";
        // Skip URL path segments (e.g. https://example.com/a/b.ts) or word-joined tokens
        if (prevChar === ":" || (prevChar && /[A-Za-z0-9_]/.test(prevChar))) {
          continue;
        }
        // Trim trailing sentence punctuation
        while (/[.,;:!?'"）)】]$/.test(candidate)) {
          candidate = candidate.slice(0, -1);
        }
        if (!looksLikeFileReference(candidate)) {
          continue;
        }
        if (!fragment) {
          fragment = document.createDocumentFragment();
        }
        if (start > lastIndex) {
          fragment.appendChild(document.createTextNode(text.slice(lastIndex, start)));
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "inline-file-link";
        btn.dataset.fileRef = candidate;
        btn.textContent = candidate;
        btn.title = formatUi(uiStrings.openFileTooltip || "Open {0}", candidate);
        fragment.appendChild(btn);
        lastIndex = start + candidate.length;
      }

      if (fragment) {
        if (lastIndex < text.length) {
          fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
        }
        node.parentNode?.replaceChild(fragment, node);
      }
    }
  }

  const DISPATCH_TASK_ID_PATTERN = /"taskId"\s*:\s*"([0-9a-fA-F]{8})"/g;
  const INLINE_TASK_ID_RE = /\b[0-9a-fA-F]{8}\b/g;

  function collectToolCallText(value, parts) {
    if (typeof value === "string") {
      parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collectToolCallText(item, parts);
      }
      return;
    }
    if (value && typeof value === "object") {
      let handled = false;
      if (typeof value.text === "string") {
        parts.push(value.text);
        handled = true;
      }
      if (value.content !== undefined) {
        collectToolCallText(value.content, parts);
        handled = true;
      }
      if (!handled) {
        try {
          parts.push(JSON.stringify(value));
        } catch {
          // ignore non-serializable tool payloads
        }
      }
    }
  }

  function isDispatchToolCall(call) {
    if (!call || typeof call !== "object") {
      return false;
    }
    const rawInput = call.rawInput && typeof call.rawInput === "object" ? call.rawInput : null;
    const haystack = [
      call.title,
      typeof call.rawInput === "string" ? call.rawInput : "",
      rawInput?.command,
      rawInput?.tool
    ]
      .filter((value) => typeof value === "string")
      .join("\n");
    if (/dispatch_task|dispatchTask/i.test(haystack)) {
      return true;
    }
    return Boolean(
      rawInput &&
        typeof rawInput.prompt === "string" &&
        !("task_id" in rawInput) &&
        !("taskId" in rawInput)
    );
  }

  function parseDispatchMeta(call) {
    const meta = {};
    const rawInput = call.rawInput;
    if (typeof rawInput === "string") {
      meta.command = rawInput;
    } else if (rawInput && typeof rawInput === "object") {
      if (typeof rawInput.command === "string") {
        meta.command = rawInput.command;
      }
      if (typeof rawInput.name === "string") {
        meta.name = rawInput.name;
      }
      if (typeof rawInput.provider === "string") {
        meta.provider = rawInput.provider;
      }
      if (typeof rawInput.projectPath === "string") {
        meta.projectPath = rawInput.projectPath;
      }
      if (typeof rawInput.project_path === "string") {
        meta.projectPath = rawInput.project_path;
      }
    }
    if (meta.command) {
      const flagSource = meta.command.split(/\s+--prompt(?:\s|=)/)[0];
      const flag = (name) => {
        const match = flagSource.match(
          new RegExp(`--${name}(?:\\s+|=)(?:'([^']*)'|"([^"]*)"|(\\S+))`)
        );
        return match ? match[1] ?? match[2] ?? match[3] : undefined;
      };
      meta.name = meta.name || flag("name");
      meta.provider = meta.provider || flag("provider");
      meta.projectPath = meta.projectPath || flag("project-path") || flag("project_path");
    }
    return meta;
  }

  function matchToolField(text, field) {
    const match = text.match(new RegExp(`"${field}"\\s*:\\s*"([^"]*)"`));
    return match ? match[1] : undefined;
  }

  function extractDispatchRefs(message) {
    const refs = [];
    const seen = new Set();
    const toolCalls = Array.isArray(message?.toolCalls) ? message.toolCalls : [];
    for (const call of toolCalls) {
      if (!isDispatchToolCall(call)) {
        continue;
      }
      const parts = [];
      collectToolCallText(call.rawOutput, parts);
      collectToolCallText(call.content, parts);
      const text = parts.join("\n");
      const meta = parseDispatchMeta(call);
      DISPATCH_TASK_ID_PATTERN.lastIndex = 0;
      let match;
      while ((match = DISPATCH_TASK_ID_PATTERN.exec(text)) !== null) {
        const taskId = match[1].toLowerCase();
        if (seen.has(taskId)) {
          continue;
        }
        seen.add(taskId);
        refs.push({
          taskId,
          name: meta.name,
          provider: matchToolField(text, "provider") || meta.provider,
          projectPath: matchToolField(text, "projectPath") || meta.projectPath,
          address: matchToolField(text, "address")
        });
      }
    }
    return refs;
  }

  function registerDispatchRefs(message) {
    const refs = extractDispatchRefs(message);
    for (const ref of refs) {
      messageTaskIds.add(ref.taskId);
      const prev = taskFallbackMeta.get(ref.taskId) || {};
      taskFallbackMeta.set(ref.taskId, {
        ...prev,
        ...(ref.name ? { name: ref.name } : {}),
        ...(ref.provider ? { provider: ref.provider } : {}),
        ...(ref.projectPath ? { projectPath: ref.projectPath } : {}),
        ...(ref.address ? { address: ref.address } : {})
      });
    }
    return refs;
  }

  function rebuildDispatchTaskLookup() {
    dispatchTaskById.clear();
    for (const task of dispatchTasks) {
      if (task?.taskId) {
        dispatchTaskById.set(String(task.taskId).toLowerCase(), task);
      }
    }
  }

  function resolveDispatchTaskView(taskId) {
    const id = String(taskId || "").toLowerCase();
    const task = dispatchTaskById.get(id);
    const fallback = taskFallbackMeta.get(id) || {};
    return {
      taskId: id,
      name: task?.name || fallback.name || "",
      provider: task?.provider || fallback.provider || "",
      projectPath: task?.projectPath || fallback.projectPath || "",
      status: task?.status || "",
      terminalState: task?.terminalState || "",
      address: task?.address || fallback.address || "",
      sessionRef: task?.sessionRef
    };
  }

  function dispatchStatusClass(status) {
    return status ? `status-${String(status).replace(/[^a-z0-9_-]/gi, "")}` : "";
  }

  function dispatchChipTitle(view) {
    const parts = [
      view.name || view.taskId,
      view.name ? view.taskId : "",
      view.provider,
      basenameOf(view.projectPath),
      view.status ? dispatchStatusLabel(view.status) : ""
    ].filter(Boolean);
    if (view.terminalState === "live") {
      parts.push(uiStrings.dispatchOpen || "Open terminal");
    } else if (view.sessionRef) {
      parts.push(uiStrings.dispatchResumeSession || "Resume session");
    }
    return parts.join(" · ");
  }

  function applyTaskRefState(el, taskId) {
    const view = resolveDispatchTaskView(taskId);
    el.dataset.status = view.status || "";
    el.title = dispatchChipTitle(view);
    if (el.tagName === "CODE") {
      el.setAttribute("aria-label", el.title || view.taskId);
    }
  }

  function enhanceTaskReferences(container) {
    if (!container) {
      return;
    }
    const known = new Set(dispatchTaskById.keys());
    for (const id of messageTaskIds) {
      known.add(id);
    }
    if (!known.size) {
      return;
    }

    const inlineCodes = container.querySelectorAll("code");
    for (const code of inlineCodes) {
      if (code.closest("pre, a, button") || code.classList.contains("task-ref-code")) {
        continue;
      }
      const raw = (code.textContent || "").trim().toLowerCase();
      if (!known.has(raw)) {
        continue;
      }
      code.classList.add("task-ref-code");
      code.dataset.taskId = raw;
      code.setAttribute("role", "button");
      code.setAttribute("tabindex", "0");
      applyTaskRefState(code, raw);
    }

    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    let current;
    while ((current = walker.nextNode())) {
      const parent = current.parentElement;
      if (!parent || parent.closest("pre, code, a, button, script, style")) {
        continue;
      }
      if (current.nodeValue && /[0-9a-fA-F]{8}/.test(current.nodeValue)) {
        textNodes.push(current);
      }
    }

    for (const node of textNodes) {
      const text = node.nodeValue || "";
      INLINE_TASK_ID_RE.lastIndex = 0;
      let match;
      let lastIndex = 0;
      let fragment = null;
      while ((match = INLINE_TASK_ID_RE.exec(text)) !== null) {
        const candidate = match[0].toLowerCase();
        if (!known.has(candidate)) {
          continue;
        }
        const start = match.index;
        if (!fragment) {
          fragment = document.createDocumentFragment();
        }
        if (start > lastIndex) {
          fragment.appendChild(document.createTextNode(text.slice(lastIndex, start)));
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "inline-task-ref";
        btn.dataset.taskId = candidate;
        btn.textContent = match[0];
        applyTaskRefState(btn, candidate);
        fragment.appendChild(btn);
        lastIndex = start + match[0].length;
      }
      if (fragment) {
        if (lastIndex < text.length) {
          fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
        }
        node.parentNode?.replaceChild(fragment, node);
      }
    }
  }

  function buildMessageDispatchChip(taskId) {
    const view = resolveDispatchTaskView(taskId);
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `dispatch-strip-pill message-dispatch-chip${
      view.status ? ` ${dispatchStatusClass(view.status)}` : ""
    }`;
    chip.dataset.taskId = view.taskId;
    chip.title = dispatchChipTitle(view);
    chip.setAttribute("aria-label", chip.title || view.taskId);
    const dot = document.createElement("span");
    dot.className = "dispatch-strip-dot";
    dot.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "dispatch-strip-name";
    name.textContent = view.name || view.taskId;
    chip.append(dot, name);
    if (view.status) {
      const state = document.createElement("span");
      state.className = "dispatch-strip-status";
      state.textContent = dispatchStatusLabel(view.status);
      chip.appendChild(state);
    }
    return chip;
  }

  function renderMessageDispatchRefs(card, refs) {
    if (!card) {
      return;
    }
    let container = card.querySelector(".message-dispatch-refs");
    const list = Array.isArray(refs) ? refs : [];
    if (!list.length) {
      container?.remove();
      return;
    }
    if (!container) {
      container = document.createElement("div");
      container.className = "message-dispatch-refs";
      const textEl = card.querySelector(".text");
      if (textEl && textEl.parentNode === card) {
        card.insertBefore(container, textEl.nextSibling);
      } else {
        card.appendChild(container);
      }
    }
    const ids = list.map((ref) => ref.taskId);
    container.dataset.taskIds = ids.join(",");
    container.replaceChildren();
    for (const taskId of ids) {
      container.appendChild(buildMessageDispatchChip(taskId));
    }
  }

  function refreshMessageDispatchRefs() {
    if (!messagesInner) {
      return;
    }
    const containers = messagesInner.querySelectorAll(".message-dispatch-refs[data-task-ids]");
    for (const container of containers) {
      const ids = (container.dataset.taskIds || "").split(",").filter(Boolean);
      container.replaceChildren();
      for (const id of ids) {
        container.appendChild(buildMessageDispatchChip(id));
      }
    }
    const refEls = messagesInner.querySelectorAll("[data-task-id]");
    for (const el of refEls) {
      if (el.closest(".message-dispatch-refs")) {
        continue;
      }
      applyTaskRefState(el, el.dataset.taskId);
    }
    const known = new Set(dispatchTaskById.keys());
    for (const id of messageTaskIds) {
      known.add(id);
    }
    const signature = [...known].sort().join(",");
    if (signature !== lastTaskEnhanceSignature) {
      for (const textEl of messagesInner.querySelectorAll(".text")) {
        enhanceTaskReferences(textEl);
      }
      lastTaskEnhanceSignature = signature;
    }
  }

  function getTurnCard(row) {
    return row?.querySelector(".turn-card") ?? null;
  }

  function turnRowClass(role) {
    if (role === "user") {
      return "outgoing";
    }
    if (role === "assistant" || role === "plan") {
      return "incoming";
    }
    return "system";
  }

  function renderTurnHeader(card, message) {
    if (message.role !== "user" && message.role !== "assistant") {
      return;
    }

    const authorLabel =
      message.role === "assistant"
        ? lastInit?.providerLabel || lastInit?.provider || "Agent"
        : uiStrings.roleYou || "You";

    let header = card.querySelector(".turn-header");
    const pipelineId = message.pipelineId || "";
    const pipelineObj = pipelineId ? dispatchPipelines.find((p) => p.pipelineId === pipelineId) : null;
    const pipelineTitle = pipelineObj ? pipelineObj.title : pipelineId;
    if (
      header &&
      card.dataset.headerRole === message.role &&
      card.dataset.headerLabel === authorLabel &&
      card.dataset.headerPipeline === `${pipelineId}:${pipelineTitle}`
    ) {
      // Identity unchanged: only the copy button visibility can differ between updates.
      const copyBtn = header.querySelector(".turn-copy-btn");
      if (copyBtn) {
        copyBtn.hidden = !message.text;
      }
      return;
    }

    if (!header) {
      header = document.createElement("div");
      header.className = "turn-header";
      card.prepend(header);
    }
    header.replaceChildren();
    card.dataset.headerRole = message.role;
    card.dataset.headerLabel = authorLabel;
    card.dataset.headerPipeline = `${pipelineId}:${pipelineTitle}`;
    if (card.parentElement) {
      card.parentElement.dataset.pipelineId = pipelineId;
      applyPipelineFilterToRow(card.parentElement);
    }

    const author = document.createElement("span");
    author.className = "turn-author";

    if (message.role === "assistant") {
      const iconSrc = resolveAgentIcon(lastInit?.agentIcon);
      if (iconSrc) {
        const img = document.createElement("img");
        img.className = "turn-author-icon";
        img.src = iconSrc;
        img.alt = "";
        author.appendChild(img);
      }
      const label = document.createElement("span");
      label.textContent = authorLabel;
      author.appendChild(label);
    } else {
      const label = document.createElement("span");
      label.textContent = authorLabel;
      author.appendChild(label);
    }

    if (pipelineId && lastInit?.isLongChat) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "pipeline-msg-pill";
      pill.textContent = pipelineTitle;
      pill.title = "Filter by pipeline";
      pill.addEventListener("click", (event) => {
        event.stopPropagation();
        filterPipelineId = filterPipelineId === pipelineId ? null : pipelineId;
        applyPipelineFilterToAllRows();
        renderPipelinePinnedBar();
      });
      author.appendChild(pill);
    }

    if (message.role === "user" && lastInit?.isLongChat && dispatchPipelines.length > 0) {
      const select = document.createElement("select");
      select.className = "pipeline-reassign-select";
      select.title = "Assign message to pipeline";
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = "⇄";
      select.appendChild(noneOpt);
      for (const p of dispatchPipelines) {
        if (p.status === "archived" && p.pipelineId !== pipelineId) {
          continue;
        }
        const opt = document.createElement("option");
        opt.value = p.pipelineId;
        opt.textContent = p.title;
        if (p.pipelineId === pipelineId) {
          opt.selected = true;
        }
        select.appendChild(opt);
      }
      select.addEventListener("change", () => {
        vscode.postMessage({
          type: "annotateMessage",
          messageId: message.id,
          pipelineId: select.value
        });
      });
      author.appendChild(select);
    }

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "turn-copy-btn";
    copyBtn.textContent = uiStrings.copy || "Copy";
    copyBtn.hidden = !message.text;
    copyBtn.addEventListener("click", () => {
      copyWithFeedback(card.dataset.rawText || "", copyBtn);
    });

    header.append(author, copyBtn);
  }

  function scrollThinkingBodyToBottom(body) {
    if (!body) {
      return;
    }
    body.scrollTop = body.scrollHeight;
  }

  function renderThinking(card, thinkingText, isStreaming) {
    const trimmed = (thinkingText || "").trim();
    let block = card.querySelector(".thinking-block");

    if (!trimmed) {
      block?.remove();
      return;
    }

    const isActivelyThinking = Boolean(isStreaming && !card.dataset.hasAnswerText);
    const wasOpen = Boolean(block?.open);
    if (!block) {
      block = document.createElement("details");
      block.className = "thinking-block";
      block.open = isActivelyThinking;
      block.addEventListener("toggle", () => {
        if (block.open && block.classList.contains("is-thinking")) {
          scrollThinkingBodyToBottom(block.querySelector(".thinking-body"));
        }
        if (block.dataset.programmatic === "1") {
          return;
        }
        block.dataset.userToggled = "1";
      });
      const anchor = card.querySelector(".tool-calls-group") || card.querySelector(".text");
      card.insertBefore(block, anchor);
    }

    block.classList.toggle("is-thinking", isActivelyThinking);
    if (block.dataset.userToggled !== "1") {
      block.dataset.programmatic = "1";
      block.open = isActivelyThinking;
      delete block.dataset.programmatic;
    }

    let summary = block.querySelector(".thinking-summary");
    if (!summary) {
      summary = document.createElement("summary");
      summary.className = "thinking-summary";
      summary.innerHTML =
        '<span class="thinking-dot" aria-hidden="true"></span>' +
        '<span class="thinking-label"></span>' +
        '<span class="thinking-chevron" aria-hidden="true">▸</span>';
      block.appendChild(summary);
    }

    const labelEl = summary.querySelector(".thinking-label");
    if (labelEl) {
      labelEl.textContent = isActivelyThinking
        ? uiStrings.thinkingActive || "Thinking…"
        : uiStrings.thinkingTitle || "Thinking";
    }

    let body = block.querySelector(".thinking-body");
    if (!body) {
      body = document.createElement("div");
      body.className = "thinking-body";
      block.appendChild(body);
    }
    // Append only the new suffix while streaming so the browser does not re-lay out the whole text each frame.
    const current = body.childNodes.length === 1 && body.firstChild.nodeType === Node.TEXT_NODE ? body.firstChild.data : null;
    const textChanged = current !== thinkingText;
    if (textChanged) {
      if (current !== null && thinkingText.startsWith(current)) {
        body.firstChild.appendData(thinkingText.slice(current.length));
      } else {
        body.textContent = thinkingText;
      }
    }
    if (block.open && (textChanged || isActivelyThinking || !wasOpen)) {
      scrollThinkingBodyToBottom(body);
    }
  }

  function setMessageText(card, message) {
    if (!card) {
      return;
    }

    const textEl = card.querySelector(".text");
    clearStreamDom(textEl);
    textEl.classList.remove("plain-stream");
    const text = message.text || "";
    card.dataset.rawText = text;
    card.dataset.hasAnswerText = text.trim() ? "1" : "";

    const copyBtn = card.querySelector(".turn-copy-btn");
    if (copyBtn) {
      copyBtn.hidden = !text.trim();
    }

    if (message.role === "plan" && Array.isArray(message.planEntries) && message.planEntries.length) {
      textEl.innerHTML = "";
      textEl.classList.remove("markdown-body");
      textEl.hidden = true;
      renderPlanCard(card, message.planEntries);
      return;
    }

    card.querySelector(".plan-card")?.remove();

    const useMarkdown = message.role === "assistant" || message.role === "plan";
    const html = useMarkdown ? renderMarkdown(text) : null;

    if (!text) {
      textEl.innerHTML = "";
      textEl.classList.remove("markdown-body");
      textEl.hidden = Boolean(message.images?.length || message.toolCalls?.length || message.thinking);
      return;
    }

    textEl.hidden = false;
    if (html != null) {
      textEl.innerHTML = html;
      textEl.classList.add("markdown-body");
      enhanceCodeBlocks(textEl, message.id);
      enhanceFileReferences(textEl);
      enhanceTaskReferences(textEl);
    } else {
      textEl.textContent = text;
      textEl.classList.remove("markdown-body");
    }
  }

  function renderPlanCard(card, entries) {
    let planCard = card.querySelector(".plan-card");
    if (!planCard) {
      planCard = document.createElement("div");
      planCard.className = "plan-card";
      card.appendChild(planCard);
    }

    const doneCount = entries.filter((entry) => entry.status === "completed").length;
    planCard.replaceChildren();

    const header = document.createElement("div");
    header.className = "plan-card-header";

    const title = document.createElement("span");
    title.className = "plan-card-title";
    title.textContent = uiStrings.planTitle || "Plan";

    const progress = document.createElement("span");
    progress.className = "plan-card-progress";
    progress.textContent = formatUi(uiStrings.planProgress || "{0}/{1} done", doneCount, entries.length);

    header.append(title, progress);
    planCard.appendChild(header);

    const list = document.createElement("ul");
    list.className = "plan-entries";

    for (const entry of entries) {
      const li = document.createElement("li");
      li.className = `plan-entry ${entry.status || "pending"}`;

      const icon = document.createElement("span");
      icon.className = "plan-entry-icon";
      icon.textContent =
        entry.status === "completed" ? "✓" : entry.status === "in_progress" ? "◐" : "○";

      const content = document.createElement("span");
      content.className = "plan-entry-text";
      content.textContent = entry.content;

      li.append(icon, content);
      list.appendChild(li);
    }

    planCard.appendChild(list);
  }

  function renderMessageImages(card, images) {
    let container = card.querySelector(".message-images");
    if (!images?.length) {
      container?.remove();
      return;
    }

    if (!container) {
      container = document.createElement("div");
      container.className = "message-images";
      const textEl = card.querySelector(".text");
      card.insertBefore(container, textEl);
    }

    // Keyed diff: reuse unchanged <img> nodes so the browser never re-decodes them per update.
    const existing = new Map();
    for (const img of container.children) {
      existing.set(img.dataset.src, img);
    }
    const nodes = [];
    let changed = false;
    for (const image of images) {
      const key = image.previewUrl;
      const current = existing.get(key);
      if (current) {
        nodes.push(current);
        continue;
      }
      changed = true;
      const img = document.createElement("img");
      img.className = "message-image";
      img.src = key;
      img.alt = image.fileName || "Attached image";
      img.loading = "lazy";
      img.dataset.src = key;
      img.addEventListener("click", () => openLightbox(key, img.alt));
      nodes.push(img);
    }
    if (changed || nodes.length !== container.children.length) {
      container.replaceChildren(...nodes);
    }
  }

  function toolStatusGlyph(status) {
    switch (status) {
      case "completed":
        return "✓";
      case "failed":
        return "✕";
      case "in_progress":
        return "◌";
      default:
        return "○";
    }
  }

  function createLocationButton(loc) {
    const label = `${loc.path}${loc.line != null ? `:${loc.line}` : ""}`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tool-location-link";
    btn.textContent = label;
    btn.title = formatUi(uiStrings.openFileTooltip || "Open {0}", label);
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: "openFile", path: loc.path, line: loc.line });
    });
    return btn;
  }

  const toolCallItemSignatures = new WeakMap();

  // Every delta carries fresh tool call objects, so compare by value instead of identity.
  // Objects are compared exactly (they are small); strings only by length, since streamed output only grows.
  function toolCallSignature(toolCall) {
    const size = (value) => {
      if (typeof value === "string") {
        return value.length;
      }
      try {
        return JSON.stringify(value);
      } catch {
        return -1;
      }
    };
    const content = toolCall.content;
    return JSON.stringify([
      toolCall.status,
      toolCall.title,
      toolCall.kind,
      toolCall.locations,
      size(toolCall.rawInput),
      toolCall.rawOutput?.length,
      Array.isArray(content) ? content.map(size) : size(content)
    ]);
  }

  function createToolCallItem(toolCall, open) {
    const item = document.createElement("details");
    const status = toolCall.status || "pending";
    item.className = `tool-call-item tool-status-${status}`;
    item.dataset.toolCallId = toolCall.toolCallId;

    const itemSummary = document.createElement("summary");
    itemSummary.className = "tool-call-summary";

    const icon = document.createElement("span");
    icon.className = "tool-call-icon";
    icon.textContent = toolStatusGlyph(status);

    const titleEl = document.createElement("span");
    titleEl.className = "tool-call-title";
    titleEl.textContent = toolCall.title || toolCall.kind || "Tool";

    itemSummary.append(icon, titleEl);

    if (toolCall.kind && toolCall.kind !== "other") {
      const kindBadge = document.createElement("span");
      kindBadge.className = "tool-call-kind";
      kindBadge.textContent = toolCall.kind;
      itemSummary.appendChild(kindBadge);
    }

    const firstLocation = toolCall.locations?.[0];
    if (firstLocation) {
      itemSummary.appendChild(createLocationButton(firstLocation));
    }

    const statusEl = document.createElement("span");
    statusEl.className = "tool-call-status";
    statusEl.textContent = status;
    itemSummary.appendChild(statusEl);

    item.appendChild(itemSummary);

    const detail = document.createElement("div");
    detail.className = "tool-call-detail";

    const sections = [];
    if (toolCall.rawInput != null) {
      sections.push({ label: uiStrings.toolInput || "Input", value: formatJson(toolCall.rawInput) });
    }
    if (toolCall.rawOutput != null) {
      sections.push({ label: uiStrings.toolOutput || "Output", value: formatJson(toolCall.rawOutput) });
    }
    const contentText = renderToolCallContent(toolCall.content);
    if (contentText) {
      sections.push({ label: uiStrings.toolContent || "Content", value: contentText });
    }

    if (!sections.length && !toolCall.locations?.length) {
      const empty = document.createElement("div");
      empty.className = "tool-call-empty";
      empty.textContent = uiStrings.noDetailsYet || "No details yet.";
      detail.appendChild(empty);
    } else {
      for (const section of sections) {
        const block = document.createElement("div");
        block.className = "tool-call-section";

        const label = document.createElement("div");
        label.className = "tool-call-section-label";
        label.textContent = section.label;

        const body = document.createElement("pre");
        body.className = "tool-call-section-body";
        body.textContent = section.value;

        block.append(label, body);
        detail.appendChild(block);
      }

      if (toolCall.locations?.length) {
        const block = document.createElement("div");
        block.className = "tool-call-section";

        const label = document.createElement("div");
        label.className = "tool-call-section-label";
        label.textContent = uiStrings.toolLocations || "Locations";

        const locsList = document.createElement("div");
        locsList.className = "tool-call-locations-list";
        for (const loc of toolCall.locations) {
          locsList.appendChild(createLocationButton(loc));
        }

        block.append(label, locsList);
        detail.appendChild(block);
      }
    }

    item.appendChild(detail);
    item.open = open;
    return item;
  }

  function renderToolCalls(card, toolCalls) {
    const calls = toolCalls ?? [];
    let group = card.querySelector(".tool-calls-group");

    if (!calls.length) {
      group?.remove();
      return;
    }

    if (!group) {
      group = document.createElement("details");
      group.className = "tool-calls-group";
      const textEl = card.querySelector(".text");
      card.insertBefore(group, textEl);
    }

    const completed = calls.filter((entry) => entry.status === "completed" || entry.status === "failed").length;
    let summary = group.querySelector(":scope > .tool-calls-summary");
    if (!summary) {
      summary = document.createElement("summary");
      summary.className = "tool-calls-summary";
      const summaryText = document.createElement("span");
      summaryText.className = "tool-calls-summary-text";
      const chevron = document.createElement("span");
      chevron.className = "tool-calls-chevron";
      chevron.setAttribute("aria-hidden", "true");
      chevron.textContent = "▸";
      summary.append(summaryText, chevron);
      group.appendChild(summary);
    }
    const doneSuffix =
      completed > 0 ? formatUi(uiStrings.toolCallsDone || ", {0} done", completed) : "";
    summary.querySelector(".tool-calls-summary-text").textContent = formatUi(
      uiStrings.toolCallsSummary || "Tool calls ({0}{1})",
      calls.length,
      doneSuffix
    );

    let list = group.querySelector(":scope > .tool-calls-list");
    if (!list) {
      list = document.createElement("div");
      list.className = "tool-calls-list";
      group.appendChild(list);
    }

    // Keep unchanged items in place: rebuilding them would re-lay out every open detail on each delta.
    const existing = new Map();
    for (const item of list.children) {
      existing.set(item.dataset.toolCallId, item);
    }
    const seen = new Set();
    for (const toolCall of calls) {
      const signature = toolCallSignature(toolCall);
      const item = existing.get(toolCall.toolCallId);
      seen.add(toolCall.toolCallId);
      if (item && toolCallItemSignatures.get(item) === signature) {
        continue;
      }
      const next = createToolCallItem(toolCall, item?.open ?? false);
      toolCallItemSignatures.set(next, signature);
      if (item) {
        item.replaceWith(next);
      } else {
        list.appendChild(next);
      }
    }
    for (const [id, item] of existing) {
      if (!seen.has(id)) {
        toolCallItemSignatures.delete(item);
        item.remove();
      }
    }
  }

  function findMessageRow(id) {
    return rowById.get(id) || null;
  }

  function createMessageRow(message) {
    const row = document.createElement("div");
    row.className = `turn-row ${turnRowClass(message.role)}`;
    row.dataset.id = message.id;

    const card = document.createElement("div");
    card.className = `turn-card ${message.role}`;
    card.innerHTML = '<div class="message-images"></div><div class="text"></div>';
    row.appendChild(card);
    return row;
  }

  function setStreamingState(row, active) {
    const card = getTurnCard(row);
    card?.classList.toggle("streaming", active);
  }

  function isNearBottom() {
    const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    return distance < 80;
  }

  function updateScrollBottomButton() {
    if (!scrollBottomBtn) {
      return;
    }
    const show = !autoScrollEnabled && messagesEl.scrollHeight > messagesEl.clientHeight + 40;
    scrollBottomBtn.hidden = !show;
  }

  function scrollToBottom(force = false) {
    if (force) {
      autoScrollEnabled = true;
    }
    if (autoScrollEnabled) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    updateScrollBottomButton();
  }

  function parseCompactNotice(text) {
    const match = String(text || "").trim().match(/^Long Chat context compacted \(#(\d+)\)(?::\s*(.*)|\.)?$/i);
    if (!match) {
      return null;
    }
    return { count: match[1], detail: (match[2] || "").trim() };
  }

  function applyPipelineFilterToRow(row) {
    if (!row) {
      return;
    }
    if (!filterPipelineId) {
      row.classList.remove("pipeline-filtered-out");
      return;
    }
    const rowPid = row.dataset.pipelineId || "";
    row.classList.toggle("pipeline-filtered-out", rowPid !== filterPipelineId);
  }

  function applyPipelineFilterToAllRows() {
    for (const row of rowById.values()) {
      applyPipelineFilterToRow(row);
    }
  }

  function buildMessageRow(message) {
    if (message.role === "system") {
      if (message.messageKind === "pipeline_event") {
        const row = document.createElement("div");
        row.className = "turn-row system pipeline-event-row";
        row.dataset.id = message.id;
        row.dataset.pipelineId = message.pipelineId || "";
        const strip = document.createElement("div");
        strip.className = "pipeline-event-strip";
        strip.textContent = message.text || "Pipeline update";
        strip.title = message.text || "";
        row.appendChild(strip);
        applyPipelineFilterToRow(row);
        rowById.set(message.id, row);
        return row;
      }
      const compactInfo = parseCompactNotice(message.text);
      if (compactInfo) {
        const row = document.createElement("div");
        row.className = "turn-row system compact-divider-row";
        row.dataset.id = message.id;
        const divider = document.createElement("div");
        divider.className = "compact-divider";
        if (compactInfo.detail) {
          divider.title = compactInfo.detail;
        }
        const badge = document.createElement("span");
        badge.className = "compact-divider-pill";
        badge.textContent = formatUi(
          uiStrings.longChatCompactedDivider || "Context compacted #{0} · earlier messages remain recallable",
          compactInfo.count
        );
        divider.appendChild(badge);
        row.appendChild(divider);
        rowById.set(message.id, row);
        return row;
      }
    }
    const row = createMessageRow(message);
    const card = getTurnCard(row);
    renderTurnHeader(card, message);
    renderMessageImages(card, message.images);
    const dispatchRefs = message.role === "assistant" ? registerDispatchRefs(message) : [];
    setMessageText(card, message);
    if (message.role === "assistant") {
      renderThinking(card, message.thinking, false);
      renderToolCalls(card, message.toolCalls);
      renderMessageDispatchRefs(card, dispatchRefs);
    }
    rowById.set(message.id, row);
    return row;
  }

  function appendMessage(message) {
    if (message.role === "tool") {
      return null;
    }
    const row = buildMessageRow(message);
    messagesInner.appendChild(row);
    renderEmptyState();
    scrollToBottom(message.role === "user");
    return row;
  }

  function updateMessage(message, options = {}) {
    if (message.role === "tool") {
      return null;
    }

    let row = findMessageRow(message.id);
    if (!row) {
      if (historyOlder.length) {
        historyOlder = historyOlder.filter((entry) => entry.id !== message.id);
      }
      row = appendMessage(message);
    }
    if (!row) {
      return null;
    }
    if (streamView && streamView.id === message.id) {
      streamText = message.text || "";
      streamThinking = message.thinking || "";
      streamView.mdHtml = "";
      streamView.mdUpTo = 0;
      streamView.lastMdAt = 0;
      streamView.mdDirty = false;
    }

    const card = getTurnCard(row);
    renderTurnHeader(card, message);
    renderMessageImages(card, message.images);
    const dispatchRefs = message.role === "assistant" ? registerDispatchRefs(message) : [];
    setMessageText(card, message);
    if (message.role === "assistant") {
      const streaming = Boolean(options.streaming);
      renderThinking(card, message.thinking, streaming);
      renderToolCalls(card, message.toolCalls);
      renderMessageDispatchRefs(card, dispatchRefs);
    }
    if (options.streaming != null) {
      setStreamingState(row, options.streaming);
    }
    scrollToBottom(false);
    return row;
  }

  function ensureStreamingRow(id) {
    if (streamingRow && streamingMessageId === id) {
      return getTurnCard(streamingRow);
    }

    const existing = findMessageRow(id);
    if (existing) {
      streamingRow = existing;
      streamingMessageId = id;
      setStreamingState(streamingRow, true);
      return getTurnCard(streamingRow);
    }

    streamingRow = appendMessage({ id, role: "assistant", text: "", thinking: "", toolCalls: [] });
    streamingMessageId = id;
    setStreamingState(streamingRow, true);
    return getTurnCard(streamingRow);
  }

  function clearStreamingRow() {
    if (streamingRow) {
      setStreamingState(streamingRow, false);
    }
    streamingRow = null;
    streamingMessageId = null;
  }

  function resetStreamView() {
    streamText = "";
    streamThinking = "";
    streamView = null;
  }

  function clearStreamDom(textEl) {
    if (textEl._mdBody) {
      textEl._mdBody.remove();
      textEl._mdBody = null;
      textEl._mdTail = null;
    }
  }

  /**
   * Streaming render: markdown re-parses at most once per MARKDOWN_STREAM_INTERVAL;
   * between parses only the unparsed suffix (plain text tail) updates, so a growing
   * answer costs O(1) DOM work per frame instead of a full markdown rebuild.
   */
  function renderStreamingAnswer(card, text) {
    const textEl = card.querySelector(".text");
    card.dataset.rawText = text;
    card.dataset.hasAnswerText = text.trim() ? "1" : "";
    const copyBtn = card.querySelector(".turn-copy-btn");
    if (copyBtn) {
      copyBtn.hidden = !text.trim();
    }
    card.querySelector(".plan-card")?.remove();

    if (!text) {
      textEl.hidden = true;
      textEl.classList.remove("markdown-body", "plain-stream");
      clearStreamDom(textEl);
      textEl.textContent = "";
      return;
    }
    textEl.hidden = false;

    const now = performance.now();
    if (now - streamView.lastMdAt >= MARKDOWN_STREAM_INTERVAL) {
      const html = renderMarkdown(text);
      if (html != null) {
        streamView.mdHtml = html;
        streamView.mdUpTo = text.length;
        streamView.lastMdAt = now;
        streamView.mdDirty = true;
      }
    }

    if (!streamView.mdHtml) {
      textEl.classList.add("plain-stream");
      textEl.classList.remove("markdown-body");
      clearStreamDom(textEl);
      textEl.textContent = text;
      return;
    }

    textEl.classList.remove("plain-stream");
    textEl.classList.add("markdown-body");
    let mdBody = textEl._mdBody;
    const createdMdDom = !mdBody;
    if (createdMdDom) {
      textEl.textContent = "";
      mdBody = document.createElement("div");
      mdBody.className = "stream-md";
      const tailEl = document.createElement("span");
      tailEl.className = "stream-tail";
      textEl.appendChild(mdBody);
      textEl.appendChild(tailEl);
      textEl._mdBody = mdBody;
      textEl._mdTail = tailEl;
    }
    if (createdMdDom || streamView.mdDirty) {
      mdBody.innerHTML = streamView.mdHtml;
      window.AcpMarkdown?.renderMathInElement?.(mdBody);
      streamView.mdDirty = false;
    }
    textEl._mdTail.textContent = text.slice(streamView.mdUpTo);
  }

  function flushPendingDelta() {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (!pendingDelta) {
      return;
    }
    const delta = pendingDelta;
    pendingDelta = null;
    const card = ensureStreamingRow(delta.id);
    const streaming = delta.streaming !== false;

    if (!streamView || streamView.id !== delta.id) {
      resetStreamView();
      if (delta.text === undefined && delta.deltaText && card.dataset.rawText) {
        streamText = card.dataset.rawText;
      }
      streamView = { id: delta.id, mdHtml: "", mdUpTo: 0, lastMdAt: 0, mdDirty: false };
    }
    if (delta.text !== undefined) {
      streamText = delta.text;
      // An explicit text overwrite invalidates any previously parsed markdown prefix.
      streamView.mdHtml = "";
      streamView.mdUpTo = 0;
      streamView.lastMdAt = 0;
      streamView.mdDirty = false;
    }
    if (delta.deltaText) {
      streamText += delta.deltaText;
    }
    if (delta.thinking !== undefined) {
      streamThinking = delta.thinking;
    }
    if (delta.deltaThinking) {
      streamThinking += delta.deltaThinking;
    }

    renderStreamingAnswer(card, streamText);
    renderThinking(card, streamThinking, streaming);
    if (delta.toolCalls !== undefined) {
      renderToolCalls(card, delta.toolCalls);
    }
    if (streamingRow) {
      setStreamingState(streamingRow, streaming);
    }
    scrollToBottom(false);
  }

  function scheduleDelta(delta) {
    if (pendingDelta && pendingDelta.id === delta.id) {
      const merged = { ...pendingDelta, ...delta };
      if (delta.text !== undefined) {
        delete merged.deltaText;
      } else if (pendingDelta.deltaText || delta.deltaText) {
        merged.deltaText = (pendingDelta.deltaText || "") + (delta.deltaText || "");
      }
      if (delta.thinking !== undefined) {
        delete merged.deltaThinking;
      } else if (pendingDelta.deltaThinking || delta.deltaThinking) {
        merged.deltaThinking = (pendingDelta.deltaThinking || "") + (delta.deltaThinking || "");
      }
      pendingDelta = merged;
    } else {
      if (pendingDelta) {
        flushPendingDelta();
      }
      pendingDelta = { ...delta };
    }
    if (rafId != null) {
      return;
    }
    rafId = requestAnimationFrame(() => {
      rafId = null;
      flushPendingDelta();
    });
  }

  function appendSystemMessage(text, className = "", options = {}) {
    const row = document.createElement("div");
    row.className = "turn-row system";

    const card = document.createElement("div");
    card.className = `turn-card system${className ? ` ${className}` : ""}`;

    const textEl = document.createElement("span");
    textEl.className = "text";
    textEl.textContent = text;
    card.appendChild(textEl);

    if (options.showReconnect) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "system-action-btn";
      btn.textContent = uiStrings.reconnect || "Reconnect";
      btn.addEventListener("click", () => vscode.postMessage({ type: "reconnect" }));
      card.appendChild(btn);
    }

    row.appendChild(card);
    messagesInner.appendChild(row);
    renderEmptyState();
    scrollToBottom(false);
  }

  function getConfigOptionsFromInit(init) {
    let options = Array.isArray(init?.configOptions) && init.configOptions.length
      ? init.configOptions
      : [];
    if (!options.length) {
      const modes = init?.modes ?? [];
      if (modes.length) {
        options = [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: init.modeId || modes[0].id,
            options: modes.map((m) => ({ value: m.id, name: m.name || m.id })),
            source: "mode"
          }
        ];
      }
    }
    if (!init?.isLongChat) {
      return options;
    }
    return options.filter((opt) => opt.category !== "mode" && opt.id !== "mode");
  }

  function renderConfigControls(init) {
    if (!configControlsEl) {
      return;
    }
    configControlsEl.replaceChildren();
    const options = getConfigOptionsFromInit(init);
    const busy = Boolean(init?.isRunning || init?.isConnecting);

    for (const opt of options) {
      if (opt.type === "boolean") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "config-toggle";
        btn.setAttribute("aria-pressed", String(Boolean(opt.currentValue)));
        btn.textContent = opt.name;
        btn.title = opt.description ? `${opt.name}: ${opt.description}` : opt.name;
        btn.disabled = busy;
        btn.addEventListener("click", () => {
          vscode.postMessage({
            type: "setConfigOption",
            configId: opt.id,
            value: !opt.currentValue,
            valueType: "boolean",
            source: opt.source || "configOption"
          });
        });
        configControlsEl.appendChild(btn);
        continue;
      }

      if (opt.type === "select" && Array.isArray(opt.options) && opt.options.length) {
        const select = document.createElement("select");
        select.className = "config-select";
        select.setAttribute("aria-label", opt.name);
        select.title = opt.description ? `${opt.name}: ${opt.description}` : opt.name;
        select.disabled = busy;

        if (Array.isArray(opt.groups) && opt.groups.length) {
          for (const group of opt.groups) {
            const optGroup = document.createElement("optgroup");
            optGroup.label = group.name || group.group;
            for (const choice of group.options) {
              const optionEl = document.createElement("option");
              optionEl.value = choice.value;
              optionEl.textContent = choice.name || choice.value;
              optionEl.selected = choice.value === opt.currentValue;
              optGroup.appendChild(optionEl);
            }
            select.appendChild(optGroup);
          }
        } else {
          for (const choice of opt.options) {
            const optionEl = document.createElement("option");
            optionEl.value = choice.value;
            optionEl.textContent = choice.name || choice.value;
            optionEl.selected = choice.value === opt.currentValue;
            select.appendChild(optionEl);
          }
        }

        select.addEventListener("change", () => {
          vscode.postMessage({
            type: "setConfigOption",
            configId: opt.id,
            value: select.value,
            valueType: "select",
            source: opt.source || "configOption"
          });
        });
        configControlsEl.appendChild(select);
      }
    }
  }

  function resizeInput() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  }

  function updateComposerChrome(init) {
    imageUploadEnabled = Boolean(init?.imageUpload);
    if (attachBtn) {
      attachBtn.hidden = !imageUploadEnabled;
    }
    if (slashTriggerBtn) {
      slashTriggerBtn.hidden = availableCommands.length === 0;
    }
    if (input) {
      if (lastInit?.isLongChat) {
        input.placeholder =
          uiStrings.longChatInputPlaceholder ||
          "Assign work with @agent or ask anything…";
      } else {
        input.placeholder = imageUploadEnabled
          ? uiStrings.inputPlaceholderWithImages || "Message the agent… (paste or drop images)"
          : uiStrings.inputPlaceholder || "Message the agent…";
      }
    }
  }

  function updateSendStopButton() {
    if (!sendStopBtn) {
      return;
    }
    const isRunning = Boolean(lastInit?.isRunning);
    const isConnecting = Boolean(lastInit?.isConnecting);
    const hasContent = Boolean(input.value.trim() || pendingImages.length);

    sendStopBtn.classList.toggle("is-stop", isRunning);
    if (isRunning) {
      const stopLabel = uiStrings.stop || "Stop";
      sendStopBtn.disabled = false;
      sendStopBtn.title = stopLabel;
      sendStopBtn.setAttribute("aria-label", stopLabel);
    } else {
      const sendLabel = uiStrings.send || "Send";
      sendStopBtn.disabled = isConnecting || !hasContent;
      sendStopBtn.title = sendLabel;
      sendStopBtn.setAttribute("aria-label", sendLabel);
    }
  }

  function setComposerState(status) {
    const merged = { ...(lastInit || {}), ...status };
    lastInit = merged;
    const busy = Boolean(merged.isRunning || merged.isConnecting);
    if (reconnectBtn) {
      reconnectBtn.disabled = Boolean(merged.isRunning);
    }
    if (attachBtn) {
      attachBtn.disabled = busy || !imageUploadEnabled;
    }
    if (configControlsEl) {
      for (const el of configControlsEl.querySelectorAll("select, button")) {
        el.disabled = busy;
      }
    }
    renderLongChatMemoryButton();
    updateStatusBadge(merged);
    updateSendStopButton();
    if (!merged.isRunning) {
      flushPendingDelta();
      resetStreamView();
      clearStreamingRow();
    }
  }

  function saveDraft() {
    if (!lastInit?.chatId) {
      return;
    }
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      vscode.setState({ chatId: lastInit.chatId, draft: input.value });
    }, 150);
  }

  function restoreDraftIfMatching(chatId) {
    if (draftRestored || !chatId) {
      return;
    }
    draftRestored = true;
    const saved = vscode.getState();
    if (saved && saved.chatId === chatId && typeof saved.draft === "string" && !input.value) {
      input.value = saved.draft;
      resizeInput();
      updateSendStopButton();
    }
  }

  function renderSlashMenu() {
    if (!slashMenuEl) {
      return;
    }
    if (!slashMenuOpen || !filteredCommands.length) {
      slashMenuEl.hidden = true;
      slashMenuEl.replaceChildren();
      return;
    }

    slashMenuEl.hidden = false;
    slashMenuEl.replaceChildren();

    filteredCommands.forEach((cmd, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `slash-item${index === slashActiveIndex ? " active" : ""}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(index === slashActiveIndex));

      const nameEl = document.createElement("span");
      nameEl.className = "slash-item-name";
      nameEl.textContent = `/${cmd.name}`;

      const descEl = document.createElement("span");
      descEl.className = "slash-item-desc";
      descEl.textContent = cmd.description || cmd.inputHint || "";

      btn.append(nameEl, descEl);
      btn.addEventListener("mousedown", (event) => {
        event.preventDefault();
        applySlashCommand(cmd);
      });
      slashMenuEl.appendChild(btn);
    });
  }

  function updateSlashAutocomplete() {
    if (!availableCommands.length) {
      slashMenuOpen = false;
      renderSlashMenu();
      return;
    }
    const match = input.value.match(/^\/([^\s]*)$/);
    if (!match) {
      slashMenuOpen = false;
      renderSlashMenu();
      return;
    }
    const query = match[1].toLowerCase();
    filteredCommands = availableCommands.filter(
      (cmd) =>
        cmd.name.toLowerCase().includes(query) ||
        (cmd.description && cmd.description.toLowerCase().includes(query))
    );
    slashActiveIndex = 0;
    slashMenuOpen = filteredCommands.length > 0;
    renderSlashMenu();
  }

  function applySlashCommand(cmd) {
    input.value = `/${cmd.name} `;
    slashMenuOpen = false;
    renderSlashMenu();
    resizeInput();
    updateSendStopButton();
    saveDraft();
    input.focus();
  }

  function isMentionBoundary(raw, idx) {
    if (idx <= 0) {
      return true;
    }
    const prev = raw[idx - 1];
    const curr = raw[idx];
    if (/[-_/\s\\.~:]/.test(prev)) {
      return true;
    }
    return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
  }

  function canSubsequenceFrom(lower, q, textStart, qStart) {
    let ti = textStart;
    for (let qi = qStart; qi < q.length; qi += 1) {
      const found = lower.indexOf(q[qi], ti);
      if (found < 0) {
        return false;
      }
      ti = found + 1;
    }
    return true;
  }

  function fuzzyMatchMention(query, rawText) {
    const raw = String(rawText || "");
    if (!query) {
      return { score: 0, indices: [] };
    }
    const q = query.toLowerCase();
    const lower = raw.toLowerCase();
    const subIdx = lower.indexOf(q);
    if (subIdx >= 0) {
      const indices = [];
      for (let i = 0; i < q.length; i += 1) {
        indices.push(subIdx + i);
      }
      let score;
      if (subIdx === 0) {
        score = 1000 - Math.min(lower.length, 200);
      } else if (isMentionBoundary(raw, subIdx)) {
        score = 720 - Math.min(subIdx, 200);
      } else {
        score = 520 - Math.min(subIdx, 200);
      }
      return { score, indices };
    }

    const indices = [];
    let cursor = 0;
    let boundaryHits = 0;
    let consecutiveHits = 0;
    for (let qi = 0; qi < q.length; qi += 1) {
      const ch = q[qi];
      let firstIdx = -1;
      let boundaryIdx = -1;
      for (let ti = cursor; ti < lower.length; ti += 1) {
        if (lower[ti] !== ch) {
          continue;
        }
        if (firstIdx < 0) {
          firstIdx = ti;
        }
        if (isMentionBoundary(raw, ti) && canSubsequenceFrom(lower, q, ti + 1, qi + 1)) {
          boundaryIdx = ti;
          break;
        }
      }
      if (firstIdx < 0) {
        return null;
      }
      const chosen = boundaryIdx >= 0 ? boundaryIdx : firstIdx;
      if (boundaryIdx >= 0) {
        boundaryHits += 1;
      }
      if (indices.length > 0 && chosen === indices[indices.length - 1] + 1) {
        consecutiveHits += 1;
      }
      indices.push(chosen);
      cursor = chosen + 1;
    }

    const span = indices[indices.length - 1] - indices[0] + 1;
    const score = 120 + boundaryHits * 35 + consecutiveHits * 25 - (span - q.length) * 3 - indices[0];
    return { score, indices };
  }

  function appendHighlightedMention(container, text, indices) {
    const raw = String(text || "");
    if (!indices || !indices.length) {
      container.textContent = raw;
      return;
    }
    const set = new Set(indices);
    let i = 0;
    while (i < raw.length) {
      const hit = set.has(i);
      let j = i + 1;
      while (j < raw.length && set.has(j) === hit) {
        j += 1;
      }
      const chunk = raw.slice(i, j);
      if (hit) {
        const mark = document.createElement("mark");
        mark.className = "mention-match";
        mark.textContent = chunk;
        container.appendChild(mark);
      } else {
        container.appendChild(document.createTextNode(chunk));
      }
      i = j;
    }
  }

  function closeMentionMenu() {
    mentionMenuOpen = false;
    mentionRange = null;
    mentionUserPinnedSection = false;
    renderMentionMenu();
  }

  function hasMentionResults() {
    return filteredMentionAgents.length > 0 || filteredMentionProjects.length > 0;
  }

  function renderMentionMenu() {
    if (!mentionMenuEl) {
      return;
    }
    if (!mentionMenuOpen || !hasMentionResults()) {
      mentionMenuEl.hidden = true;
      mentionMenuEl.replaceChildren();
      return;
    }
    if (mentionSection === "agents" && !filteredMentionAgents.length && filteredMentionProjects.length) {
      mentionSection = "projects";
    } else if (mentionSection === "projects" && !filteredMentionProjects.length && filteredMentionAgents.length) {
      mentionSection = "agents";
    }
    mentionAgentIndex = Math.max(0, Math.min(mentionAgentIndex, Math.max(0, filteredMentionAgents.length - 1)));
    mentionProjectIndex = Math.max(0, Math.min(mentionProjectIndex, Math.max(0, filteredMentionProjects.length - 1)));

    mentionMenuEl.hidden = false;
    mentionMenuEl.replaceChildren();

    const tabs = document.createElement("div");
    tabs.className = "mention-tabs";
    tabs.setAttribute("role", "tablist");

    const makeTab = (section, label, count) => {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = `mention-tab${mentionSection === section ? " is-active" : ""}`;
      tab.disabled = count === 0;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(mentionSection === section));
      const title = document.createElement("span");
      title.textContent = label;
      const badge = document.createElement("span");
      badge.className = "mention-tab-count";
      badge.textContent = String(count);
      tab.append(title, badge);
      tab.addEventListener("mousedown", (event) => {
        event.preventDefault();
        if (count > 0) {
          mentionSection = section;
          mentionUserPinnedSection = true;
          renderMentionMenu();
        }
      });
      return tab;
    };

    tabs.append(
      makeTab("agents", uiStrings.mentionSectionAgents || "Agents", filteredMentionAgents.length),
      makeTab("projects", uiStrings.mentionSectionProjects || "Projects", filteredMentionProjects.length)
    );
    mentionMenuEl.appendChild(tabs);

    const cols = document.createElement("div");
    cols.className = "mention-columns";

    const agentsCol = document.createElement("div");
    agentsCol.className = `mention-col${mentionSection === "agents" ? " is-active" : ""}`;
    agentsCol.setAttribute("role", "listbox");
    agentsCol.setAttribute("aria-label", uiStrings.mentionSectionAgents || "Agents");

    if (!filteredMentionAgents.length) {
      const empty = document.createElement("div");
      empty.className = "mention-col-empty";
      empty.textContent = uiStrings.mentionEmpty || "No matches";
      agentsCol.appendChild(empty);
    } else {
      filteredMentionAgents.forEach((entry, index) => {
        const { agent, idIndices, labelIndices } = entry;
        const isActive = mentionSection === "agents" && index === mentionAgentIndex;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `slash-item mention-item${isActive ? " active" : ""}`;
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", String(isActive));

        const nameWrap = document.createElement("span");
        nameWrap.className = "mention-item-name";
        const agentIconSrc = resolveAgentIcon(agent.icon);
        if (agentIconSrc) {
          const img = document.createElement("img");
          img.className = "dispatch-agent-icon";
          img.src = agentIconSrc;
          img.alt = "";
          nameWrap.appendChild(img);
        }
        const idSpan = document.createElement("span");
        idSpan.className = "slash-item-name";
        idSpan.appendChild(document.createTextNode("@"));
        appendHighlightedMention(idSpan, agent.id, idIndices);
        nameWrap.appendChild(idSpan);

        const descEl = document.createElement("span");
        descEl.className = "slash-item-desc";
        appendHighlightedMention(descEl, agent.label || agent.id, labelIndices);

        btn.append(nameWrap, descEl);
        btn.addEventListener("mouseenter", () => {
          if (mentionSection !== "agents" || mentionAgentIndex !== index) {
            mentionSection = "agents";
            mentionAgentIndex = index;
            mentionUserPinnedSection = true;
            renderMentionMenu();
          }
        });
        btn.addEventListener("mousedown", (event) => {
          event.preventDefault();
          applyMentionAgent(agent);
        });
        agentsCol.appendChild(btn);
      });
    }

    const projectsCol = document.createElement("div");
    projectsCol.className = `mention-col${mentionSection === "projects" ? " is-active" : ""}`;
    projectsCol.setAttribute("role", "listbox");
    projectsCol.setAttribute("aria-label", uiStrings.mentionSectionProjects || "Projects");

    if (!filteredMentionProjects.length) {
      const empty = document.createElement("div");
      empty.className = "mention-col-empty";
      empty.textContent = uiStrings.mentionEmpty || "No matches";
      projectsCol.appendChild(empty);
    } else {
      const currentTag = uiStrings.dispatchProjectCurrent || "current";
      filteredMentionProjects.forEach((entry, index) => {
        const { project, nameIndices, pathIndices } = entry;
        const isActive = mentionSection === "projects" && index === mentionProjectIndex;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `slash-item mention-item mention-project-item${isActive ? " active" : ""}`;
        btn.setAttribute("role", "option");
        btn.setAttribute("aria-selected", String(isActive));
        btn.title = project.path;

        const topRow = document.createElement("span");
        topRow.className = "mention-project-top";
        const nameEl = document.createElement("span");
        nameEl.className = "mention-project-name";
        appendHighlightedMention(nameEl, project.name, nameIndices);
        topRow.appendChild(nameEl);
        if (project.isCurrentWorkspace) {
          const badge = document.createElement("span");
          badge.className = "mention-project-badge";
          badge.textContent = currentTag;
          topRow.appendChild(badge);
        }

        const pathEl = document.createElement("span");
        pathEl.className = "mention-project-path";
        appendHighlightedMention(pathEl, project.displayPath || project.path, pathIndices);

        btn.append(topRow, pathEl);
        btn.addEventListener("mouseenter", () => {
          if (mentionSection !== "projects" || mentionProjectIndex !== index) {
            mentionSection = "projects";
            mentionProjectIndex = index;
            mentionUserPinnedSection = true;
            renderMentionMenu();
          }
        });
        btn.addEventListener("mousedown", (event) => {
          event.preventDefault();
          applyMentionProject(project);
        });
        projectsCol.appendChild(btn);
      });
    }

    cols.append(agentsCol, projectsCol);
    mentionMenuEl.appendChild(cols);

    const activeEl = mentionMenuEl.querySelector(".mention-col.is-active .mention-item.active");
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }

  function updateMentionAutocomplete() {
    if (!lastInit?.isLongChat || slashMenuOpen || (!dispatchAgents.length && !dispatchProjects.length)) {
      closeMentionMenu();
      return;
    }
    const caret = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, caret);
    const match = before.match(/(?:^|\s)@([^\s]*)$/);
    if (!match) {
      closeMentionMenu();
      return;
    }
    const query = match[1];
    const atStart = before.length - query.length - 1;
    const wasOpen = mentionMenuOpen;
    mentionRange = { start: atStart, end: caret };

    const isPathQuery = /^[~/.\\]/.test(query);

    if (isPathQuery) {
      filteredMentionAgents = [];
    } else {
      const scoredAgents = [];
      dispatchAgents.forEach((agent, order) => {
        const idMatch = fuzzyMatchMention(query, agent.id);
        const labelMatch = fuzzyMatchMention(query, agent.label || "");
        if (!idMatch && !labelMatch) {
          return;
        }
        const score = Math.max(
          idMatch ? idMatch.score + 40 : -Infinity,
          labelMatch ? labelMatch.score : -Infinity
        );
        scoredAgents.push({
          agent,
          score,
          order,
          idIndices: idMatch?.indices || [],
          labelIndices: labelMatch?.indices || []
        });
      });
      scoredAgents.sort((a, b) => b.score - a.score || a.order - b.order);
      filteredMentionAgents = scoredAgents;
    }

    const scoredProjects = [];
    dispatchProjects.forEach((project, order) => {
      const displayPath = project.displayPath || project.path;
      const nameMatch = isPathQuery ? null : fuzzyMatchMention(query, project.name);
      const displayMatch = fuzzyMatchMention(query, displayPath);
      const rawMatch = displayMatch ? null : fuzzyMatchMention(query, project.path);
      if (!nameMatch && !displayMatch && !rawMatch) {
        return;
      }
      const score = Math.max(
        nameMatch ? nameMatch.score + 60 : -Infinity,
        displayMatch ? displayMatch.score + 20 : -Infinity,
        rawMatch ? rawMatch.score : -Infinity
      );
      scoredProjects.push({
        project,
        score,
        order,
        nameIndices: nameMatch?.indices || [],
        pathIndices: displayMatch?.indices || []
      });
    });
    scoredProjects.sort((a, b) => b.score - a.score || a.order - b.order);
    filteredMentionProjects = scoredProjects;

    if (!hasMentionResults()) {
      closeMentionMenu();
      return;
    }

    if (!wasOpen) {
      mentionUserPinnedSection = false;
      mentionSection = isPathQuery
        ? "projects"
        : filteredMentionAgents.length > 0
          ? "agents"
          : "projects";
    } else if (isPathQuery && filteredMentionProjects.length > 0) {
      mentionSection = "projects";
    } else if (!query && !mentionUserPinnedSection && filteredMentionAgents.length > 0) {
      mentionSection = "agents";
    } else if (mentionSection === "agents" && !filteredMentionAgents.length && filteredMentionProjects.length) {
      mentionSection = "projects";
    } else if (mentionSection === "projects" && !filteredMentionProjects.length && filteredMentionAgents.length) {
      mentionSection = "agents";
    }

    mentionAgentIndex = 0;
    mentionProjectIndex = 0;
    mentionMenuOpen = true;
    renderMentionMenu();
  }

  function insertMentionToken(token) {
    if (!token || !mentionRange) {
      return;
    }
    const before = input.value.slice(0, mentionRange.start);
    const after = input.value.slice(mentionRange.end);
    const trailingSpace = after && /^\s/.test(after) ? "" : " ";
    input.value = `${before}${token}${trailingSpace}${after}`;
    const nextCaret = before.length + token.length + trailingSpace.length;
    closeMentionMenu();
    resizeInput();
    updateSendStopButton();
    saveDraft();
    input.focus();
    input.setSelectionRange(nextCaret, nextCaret);
  }

  function applyMentionAgent(agent) {
    if (!agent) {
      return;
    }
    insertMentionToken(`@${agent.id}`);
  }

  function applyMentionProject(project) {
    if (!project) {
      return;
    }
    const rawPath = project.displayPath || project.path;
    const token = /\s/.test(rawPath) ? `@"${rawPath}"` : `@${rawPath}`;
    insertMentionToken(token);
  }

  function applyActiveMentionSelection() {
    if (mentionSection === "projects" && filteredMentionProjects[mentionProjectIndex]) {
      applyMentionProject(filteredMentionProjects[mentionProjectIndex].project);
      return;
    }
    if (filteredMentionAgents[mentionAgentIndex]) {
      applyMentionAgent(filteredMentionAgents[mentionAgentIndex].agent);
    }
  }

  function openLightbox(src, alt) {
    if (!lightboxEl || !lightboxImg || !src) {
      return;
    }
    lightboxImg.src = src;
    lightboxImg.alt = alt || "";
    lightboxEl.hidden = false;
  }

  function closeLightbox() {
    if (!lightboxEl || lightboxEl.hidden) {
      return;
    }
    lightboxEl.hidden = true;
    if (lightboxImg) {
      lightboxImg.src = "";
    }
  }

  function renderPendingImages() {
    if (!pendingImagesEl) {
      return;
    }

    pendingImagesEl.replaceChildren();
    if (!pendingImages.length) {
      pendingImagesEl.hidden = true;
      updateSendStopButton();
      return;
    }

    pendingImagesEl.hidden = false;
    for (const image of pendingImages) {
      const item = document.createElement("div");
      item.className = "pending-image";
      item.dataset.id = image.id;

      const thumb = document.createElement("img");
      thumb.src = image.previewUrl;
      thumb.alt = image.fileName;

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "pending-image-remove";
      remove.title = uiStrings.removeImage || "Remove image";
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        pendingImages = pendingImages.filter((entry) => entry.id !== image.id);
        renderPendingImages();
      });

      item.append(thumb, remove);
      pendingImagesEl.appendChild(item);
    }
    updateSendStopButton();
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error ?? new Error("Failed to read image."));
      reader.readAsDataURL(file);
    });
  }

  function dataUrlToBase64(dataUrl) {
    const comma = dataUrl.indexOf(",");
    return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  }

  function showImageError(message) {
    appendSystemMessage(message, "error");
  }

  async function stageImageFile(file) {
    if (!imageUploadEnabled) {
      showImageError(uiStrings.imageUnsupportedAgent || "This agent does not support image uploads.");
      return;
    }
    if (!file || !ALLOWED_MIME_TYPES.has(file.type)) {
      showImageError(
        uiStrings.imageUnsupportedType || "Unsupported image type. Use PNG, JPEG, WebP, or GIF."
      );
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      showImageError(
        formatUi(uiStrings.imageTooLarge || "\"{0}\" exceeds the 5 MB limit.", file.name)
      );
      return;
    }
    if (pendingImages.length >= MAX_IMAGES) {
      showImageError(
        formatUi(uiStrings.imageTooMany || "At most {0} images per message.", MAX_IMAGES)
      );
      return;
    }

    const dataUrl = await readFileAsDataUrl(file);
    pendingImages.push({
      id: newId(),
      mimeType: file.type,
      fileName: file.name,
      data: dataUrlToBase64(dataUrl),
      previewUrl: dataUrl
    });
    renderPendingImages();
  }

  async function stageFiles(files) {
    for (const file of files) {
      try {
        await stageImageFile(file);
      } catch (error) {
        showImageError(error instanceof Error ? error.message : String(error));
      }
    }
  }

  messagesEl.addEventListener("scroll", () => {
    autoScrollEnabled = isNearBottom();
    updateScrollBottomButton();
  });

  scrollBottomBtn?.addEventListener("click", () => {
    scrollToBottom(true);
  });

  messagesInner.addEventListener("click", (event) => {
    const taskEl = event.target.closest("[data-task-id]");
    if (taskEl && taskEl.dataset.taskId) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: "dispatchAction", action: "open", taskId: taskEl.dataset.taskId });
      return;
    }
    const fileEl = event.target.closest("[data-file-ref]");
    if (fileEl && fileEl.dataset.fileRef) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: "openFile", path: fileEl.dataset.fileRef });
      return;
    }
    const link = event.target.closest("a[href]");
    if (!link) {
      return;
    }
    event.preventDefault();
    vscode.postMessage({ type: "openLink", href: link.getAttribute("href") });
  });

  messagesInner.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") {
      return;
    }
    const taskEl = event.target.closest("code.task-ref-code[data-task-id]");
    if (taskEl && taskEl.dataset.taskId) {
      event.preventDefault();
      vscode.postMessage({ type: "dispatchAction", action: "open", taskId: taskEl.dataset.taskId });
      return;
    }
    const fileEl = event.target.closest("code.file-path-code[data-file-ref]");
    if (!fileEl || !fileEl.dataset.fileRef) {
      return;
    }
    event.preventDefault();
    vscode.postMessage({ type: "openFile", path: fileEl.dataset.fileRef });
  });

  lightboxEl?.addEventListener("click", closeLightbox);

  function teardownHistoryLoader() {
    historyGen += 1;
    if (historyLoadTimer != null) {
      clearTimeout(historyLoadTimer);
      historyLoadTimer = null;
    }
    if (historyObserver) {
      historyObserver.disconnect();
      historyObserver = null;
    }
    historySentinel?.remove();
    historySentinel = null;
    historyOlder = [];
    historyLoadingOlder = false;
  }

  /** Prepend one idle-chunked batch of older messages, keeping the viewport anchored. */
  function loadOlderHistoryChunk() {
    if (historyLoadingOlder || !historyOlder.length) {
      if (!historyOlder.length) {
        teardownHistoryLoader();
      }
      return;
    }
    historyLoadingOlder = true;
    const gen = historyGen;
    const chunk = historyOlder.slice(Math.max(0, historyOlder.length - HISTORY_CHUNK));
    historyOlder = historyOlder.slice(0, Math.max(0, historyOlder.length - HISTORY_CHUNK));

    historyLoadTimer = setTimeout(() => {
      historyLoadTimer = null;
      if (gen !== historyGen) {
        return;
      }
      const fragment = document.createDocumentFragment();
      for (const entry of chunk) {
        if (entry.role === "tool" || rowById.has(entry.id)) {
          continue;
        }
        fragment.appendChild(buildMessageRow(entry));
      }
      const before = historySentinel?.nextElementSibling || messagesInner.firstElementChild;
      const beforeHeight = messagesEl.scrollHeight;
      messagesInner.insertBefore(fragment, before);
      const heightDelta = messagesEl.scrollHeight - beforeHeight;
      if (heightDelta > 0) {
        messagesEl.scrollTop += heightDelta;
      }
      historyLoadingOlder = false;
      if (!historyOlder.length) {
        teardownHistoryLoader();
      }
    }, 0);
  }

  function dispatchStatusLabel(status) {
    const labels = {
      working: uiStrings.dispatchStatusWorking,
      blocked: uiStrings.dispatchStatusBlocked,
      error: uiStrings.dispatchStatusError,
      done: uiStrings.dispatchStatusDone,
      stopped: uiStrings.dispatchStatusStopped,
      idle: uiStrings.dispatchStatusIdle,
      unknown: uiStrings.dispatchStatusUnknown
    };
    return labels[status] || status;
  }

  function basenameOf(filePath) {
    if (!filePath) {
      return "";
    }
    const parts = String(filePath).split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || filePath;
  }

  function syncDispatchAgents() {
    dispatchAgents = Boolean(lastInit?.isLongChat) && Array.isArray(lastInit?.dispatchAgents)
      ? lastInit.dispatchAgents
      : [];
  }

  function isActiveDispatchTask(task) {
    return task.status === "working" || task.status === "blocked" || task.status === "error";
  }

  function formatTaskDuration(task) {
    if (!task?.createdAt) {
      return "";
    }
    const endMs = task.finishedAt || Date.now();
    const sec = Math.max(0, Math.floor((endMs - task.createdAt) / 1000));
    if (sec < 60) {
      return `${sec}s`;
    }
    const min = Math.floor(sec / 60);
    if (min < 60) {
      return `${min}m`;
    }
    return `${Math.floor(min / 60)}h`;
  }

  function renderPipelinePinnedBar() {
    if (!pipelinePinnedBar) {
      return;
    }
    const pinned = pinnedPipelineId
      ? dispatchPipelines.find((p) => p.pipelineId === pinnedPipelineId)
      : null;
    const filtered = filterPipelineId
      ? dispatchPipelines.find((p) => p.pipelineId === filterPipelineId)
      : null;
    if (!pinned && pinnedPipelineId) {
      pinnedPipelineId = null;
    }
    if (!filtered && filterPipelineId) {
      filterPipelineId = null;
      applyPipelineFilterToAllRows();
    }
    const show = Boolean(lastInit?.isLongChat && (pinned || filtered));
    pipelinePinnedBar.hidden = !show;
    pipelinePinnedBar.replaceChildren();
    if (!show) {
      return;
    }
    if (pinned) {
      const pill = document.createElement("span");
      pill.className = "pipeline-pin-pill";
      const label = document.createElement("span");
      label.textContent = `→ ${pinned.title}`;
      const clear = document.createElement("button");
      clear.type = "button";
      clear.className = "pipeline-pin-clear";
      clear.textContent = "×";
      clear.addEventListener("click", () => {
        pinnedPipelineId = null;
        renderPipelinePinnedBar();
        renderDispatchActiveStrip();
      });
      pill.append(label, clear);
      pipelinePinnedBar.appendChild(pill);
    }
    if (filtered) {
      const pill = document.createElement("span");
      pill.className = "pipeline-pin-pill filter-pill";
      const label = document.createElement("span");
      label.textContent = `Filter: ${filtered.title}`;
      const clear = document.createElement("button");
      clear.type = "button";
      clear.className = "pipeline-pin-clear";
      clear.textContent = "×";
      clear.addEventListener("click", () => {
        filterPipelineId = null;
        applyPipelineFilterToAllRows();
        renderPipelinePinnedBar();
      });
      pill.append(label, clear);
      pipelinePinnedBar.appendChild(pill);
    }
  }

  function renderDispatchDecisions() {
    if (!dispatchDecisionsEl) {
      return;
    }
    const isLongChat = Boolean(lastInit?.isLongChat);
    const hasCards = isLongChat && (dispatchDecisions.length > 0 || Boolean(failedWakeupAlert));
    dispatchDecisionsEl.hidden = !hasCards;
    dispatchDecisionsEl.replaceChildren();
    if (!hasCards) {
      return;
    }
    if (failedWakeupAlert) {
      const card = document.createElement("div");
      card.className = "decision-card kind-conflict";
      const title = document.createElement("div");
      title.className = "decision-card-title";
      title.textContent = failedWakeupAlert.message || "Coordinator wakeup failed";
      const actions = document.createElement("div");
      actions.className = "decision-card-actions";
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "decision-btn primary";
      retryBtn.textContent = uiStrings.pipelineRetryWakeup || "Retry coordinator wakeup";
      retryBtn.addEventListener("click", () => {
        const events = failedWakeupAlert?.events || [];
        failedWakeupAlert = null;
        renderDispatchDecisions();
        vscode.postMessage({ type: "retryWakeup", events });
      });
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.className = "decision-btn";
      dismissBtn.textContent = uiStrings.pipelineCancel || "Cancel";
      dismissBtn.addEventListener("click", () => {
        failedWakeupAlert = null;
        renderDispatchDecisions();
      });
      actions.append(retryBtn, dismissBtn);
      card.append(title, actions);
      dispatchDecisionsEl.appendChild(card);
    }

    for (const dec of dispatchDecisions) {
      const card = document.createElement("div");
      card.className = `decision-card${dec.kind === "repo_conflict" ? " kind-conflict" : ""}`;
      const title = document.createElement("div");
      title.className = "decision-card-title";
      const meta = document.createElement("div");
      meta.className = "decision-card-meta";
      const actions = document.createElement("div");
      actions.className = "decision-card-actions";

      if (dec.kind === "route") {
        title.textContent = uiStrings.pipelineRouteTitle || "Choose target task pipeline";
        meta.textContent = dec.reason || dec.originalText || "";
        for (const cand of dec.candidates || []) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "decision-btn primary";
          btn.textContent = [cand.title, cand.projectName, cand.status].filter(Boolean).join(" · ");
          btn.addEventListener("click", () => {
            vscode.postMessage({
              type: "dispatchDecision",
              decisionId: dec.decisionId,
              choice: { action: "select_pipeline", pipelineId: cand.pipelineId }
            });
          });
          actions.appendChild(btn);
        }
        const newBtn = document.createElement("button");
        newBtn.type = "button";
        newBtn.className = "decision-btn";
        newBtn.textContent = uiStrings.pipelineRouteNewTask || "+ New task";
        newBtn.addEventListener("click", () => {
          vscode.postMessage({
            type: "dispatchDecision",
            decisionId: dec.decisionId,
            choice: { action: "new_pipeline" }
          });
        });
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "decision-btn";
        cancelBtn.textContent = uiStrings.pipelineCancel || "Cancel";
        cancelBtn.addEventListener("click", () => {
          vscode.postMessage({
            type: "dispatchDecision",
            decisionId: dec.decisionId,
            choice: { action: "cancel" }
          });
        });
        actions.append(newBtn, cancelBtn);
        card.append(title, meta, actions);
      } else if (dec.kind === "repo_conflict") {
        title.textContent = `${uiStrings.pipelineConflictTitle || "Same working tree write conflict"} · ${basenameOf(dec.effectiveDir)}`;
        const blockers = [
          ...(dec.conflictingPipelines || []).map((p) => `${p.title} (${p.status})`),
          ...(dec.conflictingOrphanTaskIds || []).map((id) => `worker ${id}`)
        ];
        meta.textContent = `${dec.pipelineTitle} ← ${blockers.join(", ")}`;
        card.append(title, meta);

        if (dec.hasUnbornHead || !dec.isGitRepo) {
          const warn = document.createElement("div");
          warn.className = "decision-card-warn";
          warn.textContent = uiStrings.pipelineConflictUnbornHint || "Git worktree unavailable.";
          card.appendChild(warn);
        } else if (dec.hasDirtyWorkingTree) {
          const warn = document.createElement("div");
          warn.className = "decision-card-warn";
          warn.textContent =
            uiStrings.pipelineConflictDirtyHint ||
            "Worktree is created from HEAD (excludes uncommitted changes and node_modules).";
          card.appendChild(warn);
        }
        if (dec.lastError) {
          const err = document.createElement("div");
          err.className = "decision-card-error";
          err.textContent = dec.lastError;
          card.appendChild(err);
        }

        const wtBtn = document.createElement("button");
        wtBtn.type = "button";
        wtBtn.className = "decision-btn primary";
        wtBtn.disabled = !dec.isGitRepo || Boolean(dec.hasUnbornHead);
        wtBtn.textContent = dec.requiresAbortConfirm
          ? uiStrings.pipelineConflictConfirmAbort || "Confirm abort & worktree"
          : uiStrings.pipelineConflictWorktree || "New git worktree";
        wtBtn.addEventListener("click", () => {
          vscode.postMessage({
            type: "dispatchDecision",
            decisionId: dec.decisionId,
            choice: { action: "worktree", confirmAbortRunning: Boolean(dec.requiresAbortConfirm) }
          });
        });

        const queueBtn = document.createElement("button");
        queueBtn.type = "button";
        queueBtn.className = "decision-btn";
        queueBtn.textContent = uiStrings.pipelineConflictQueue || "Queue";
        queueBtn.addEventListener("click", () => {
          vscode.postMessage({
            type: "dispatchDecision",
            decisionId: dec.decisionId,
            choice: { action: "queue" }
          });
        });

        const forceBtn = document.createElement("button");
        forceBtn.type = "button";
        forceBtn.className = "decision-btn";
        forceBtn.textContent = uiStrings.pipelineConflictForce || "Run in current dir";
        forceBtn.addEventListener("click", () => {
          vscode.postMessage({
            type: "dispatchDecision",
            decisionId: dec.decisionId,
            choice: { action: "force" }
          });
        });

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "decision-btn";
        cancelBtn.textContent = uiStrings.pipelineCancel || "Cancel";
        cancelBtn.addEventListener("click", () => {
          vscode.postMessage({
            type: "dispatchDecision",
            decisionId: dec.decisionId,
            choice: { action: "cancel" }
          });
        });

        actions.append(wtBtn, queueBtn, forceBtn, cancelBtn);
        card.appendChild(actions);
      }

      dispatchDecisionsEl.appendChild(card);
    }
  }

  function renderDispatchActiveStrip() {
    if (!dispatchActiveStrip) {
      return;
    }
    const isLongChat = Boolean(lastInit?.isLongChat);
    const visiblePipelines = dispatchPipelines.filter((p) => p.status !== "archived");
    if (isLongChat && visiblePipelines.length > 0) {
      dispatchActiveStrip.hidden = false;
      dispatchActiveStrip.replaceChildren();
      for (const pipeline of visiblePipelines) {
        const workers = dispatchTasks.filter((t) => t.pipelineId === pipeline.pipelineId && !t.retiredAt);
        const liveCount = workers.filter((t) => t.terminalState === "live").length;
        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = `dispatch-strip-pill status-${pipeline.status}${pinnedPipelineId === pipeline.pipelineId ? " is-pinned" : ""}`;
        pill.title = [pipeline.title, pipeline.status, pipeline.summary].filter(Boolean).join(" · ");
        const dot = document.createElement("span");
        dot.className = "dispatch-strip-dot";
        const name = document.createElement("span");
        name.className = "dispatch-strip-name";
        name.textContent = pipeline.title;
        const state = document.createElement("span");
        state.className = "dispatch-strip-status";
        state.textContent =
          workers.length > 0 ? `${liveCount}/${workers.length}` : pipeline.status;
        pill.append(dot, name, state);
        pill.addEventListener("click", () => {
          pinnedPipelineId = pinnedPipelineId === pipeline.pipelineId ? null : pipeline.pipelineId;
          renderPipelinePinnedBar();
          renderDispatchActiveStrip();
        });
        pill.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          openDispatchDrawer(pipeline.activeWorkerId || undefined);
        });
        dispatchActiveStrip.appendChild(pill);
      }
      renderPipelinePinnedBar();
      return;
    }

    const activeTasks = dispatchTasks.filter(isActiveDispatchTask);
    const shouldShow = isLongChat && !dispatchDrawerOpen && activeTasks.length > 0;
    dispatchActiveStrip.hidden = !shouldShow;
    if (!shouldShow) {
      dispatchActiveStrip.replaceChildren();
      renderPipelinePinnedBar();
      return;
    }
    dispatchActiveStrip.replaceChildren();
    for (const task of activeTasks) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = `dispatch-strip-pill status-${task.status}`;
      pill.title = [task.name || task.taskId, task.provider, basenameOf(task.projectPath), task.message]
        .filter(Boolean)
        .join(" · ");
      const dot = document.createElement("span");
      dot.className = "dispatch-strip-dot";
      const name = document.createElement("span");
      name.className = "dispatch-strip-name";
      name.textContent = task.name || task.provider || task.taskId;
      const state = document.createElement("span");
      state.className = "dispatch-strip-status";
      state.textContent = dispatchStatusLabel(task.status);
      pill.append(dot, name, state);
      pill.addEventListener("click", () => {
        openDispatchDrawer(task.taskId);
      });
      dispatchActiveStrip.appendChild(pill);
    }
    renderPipelinePinnedBar();
  }

  function openDispatchDrawer(selectTaskId) {
    window.AcpArtifacts?.closeDrawer?.();
    dispatchDrawerOpen = true;
    renderDispatchChrome();
    renderDispatchList();
    if (selectTaskId) {
      selectDispatchTask(selectTaskId);
    }
  }

  function renderDispatchChrome() {
    const isLongChat = Boolean(lastInit?.isLongChat);
    syncDispatchAgents();
    renderLongChatMemoryButton();
    if (dispatchToggleBtn) {
      dispatchToggleBtn.hidden = !isLongChat;
      dispatchToggleBtn.classList.toggle("active", isLongChat && dispatchDrawerOpen);
      const label = uiStrings.dispatchToggle || "Dispatched workers";
      dispatchToggleBtn.title = label;
      dispatchToggleBtn.setAttribute("aria-label", label);
    }
    if (dispatchBadge) {
      const active = dispatchTasks.filter((task) => task.status === "working").length;
      const attention =
        dispatchTasks.filter((task) => task.status === "blocked" || task.status === "error").length +
        dispatchDecisions.length;
      const count = active + attention;
      dispatchBadge.hidden = count === 0;
      dispatchBadge.classList.toggle("has-attention", attention > 0);
      dispatchBadge.textContent = attention > 0 ? `!${attention}` : String(active);
    }
    if (dispatchDrawer) {
      dispatchDrawer.hidden = !isLongChat || !dispatchDrawerOpen;
    }
    if (!dispatchDrawerOpen) {
      clearDispatchStopConfirm();
    }
    renderDispatchDecisions();
    renderDispatchActiveStrip();
  }

  function clearDispatchStopConfirm() {
    dispatchStopConfirmTaskId = null;
    if (dispatchStopConfirmTimer !== null) {
      clearTimeout(dispatchStopConfirmTimer);
      dispatchStopConfirmTimer = null;
    }
  }

  function updateDispatchDetail(task) {
    if (!dispatchDetail) {
      return;
    }
    if (!task) {
      dispatchDetail.hidden = true;
      return;
    }
    dispatchDetail.hidden = false;
    if (dispatchDetailName) {
      const parts = [task.name || task.taskId, task.provider, basenameOf(task.projectPath)].filter(Boolean);
      dispatchDetailName.textContent = `${parts.join(" · ")} — ${dispatchStatusLabel(task.status)}`;
    }
    if (dispatchOutputRow) {
      const hasOutput = Boolean(task.outputFile);
      dispatchOutputRow.hidden = !hasOutput;
      if (hasOutput && dispatchOutputName) {
        dispatchOutputName.textContent = basenameOf(task.outputFile);
        dispatchOutputName.title = task.outputFile;
      }
      if (dispatchOutputOpen) {
        dispatchOutputOpen.textContent = uiStrings.dispatchOutputOpen || "Open file";
      }
      if (dispatchOutputCite) {
        dispatchOutputCite.textContent = uiStrings.dispatchOutputCite || "Cite";
      }
    }
    const isLive = task.terminalState === "live";
    const hasSession = Boolean(task.sessionRef);
    if (dispatchOpen) {
      dispatchOpen.textContent = isLive
        ? uiStrings.dispatchOpen || "Open terminal"
        : uiStrings.dispatchResumeSession || "Resume session";
      dispatchOpen.hidden = !isLive && !hasSession;
      dispatchOpen.disabled = !isLive && !hasSession;
    }
    if (dispatchPreview) {
      dispatchPreview.hidden = !hasSession;
      dispatchPreview.textContent = uiStrings.dispatchPreviewSession || "Preview";
    }
    if (dispatchRefresh) {
      dispatchRefresh.hidden = !isLive;
      dispatchRefresh.textContent = uiStrings.dispatchRefresh || "Refresh screen";
    }
    if (dispatchStop) {
      if (dispatchStopConfirmTaskId === task.taskId && (!isLive || task.status !== "working")) {
        clearDispatchStopConfirm();
      }
      const isConfirming = isLive && task.status === "working" && dispatchStopConfirmTaskId === task.taskId;
      const isStopping = isLive && dispatchStoppingTaskId === task.taskId;
      dispatchStop.hidden = !isLive;
      dispatchStop.disabled = !isLive || isStopping;
      dispatchStop.classList.toggle("confirming", isConfirming);
      dispatchStop.textContent = isConfirming
        ? uiStrings.dispatchStopConfirm || "Confirm stop?"
        : uiStrings.dispatchStop || "Stop";
    }
    if (dispatchInputRow) {
      dispatchInputRow.hidden = !isLive;
    }
    if (dispatchInput) {
      dispatchInput.placeholder = uiStrings.dispatchSendPlaceholder || "Message worker…";
    }
    if (dispatchSend) {
      dispatchSend.textContent = uiStrings.dispatchSend || "Send";
    }
  }

  function selectDispatchTask(taskId) {
    if (dispatchSelectedId !== taskId) {
      clearDispatchStopConfirm();
    }
    dispatchSelectedId = taskId;
    if (dispatchNotice) {
      dispatchNotice.hidden = true;
      dispatchNotice.textContent = "";
    }
    if (dispatchScreen) {
      dispatchScreen.textContent = "";
    }
    const task = dispatchTasks.find((item) => item.taskId === taskId);
    updateDispatchDetail(task);
    renderDispatchList();
    if (task) {
      vscode.postMessage({ type: "dispatchAction", action: "read", taskId });
    }
  }

  function buildDispatchCard(task) {
    const card = document.createElement("div");
    card.setAttribute("role", "button");
    card.tabIndex = 0;
    card.className = `dispatch-card${task.taskId === dispatchSelectedId ? " selected" : ""}`;
    const top = document.createElement("div");
    top.className = "dispatch-card-top";
    const name = document.createElement("span");
    name.className = "dispatch-card-name";
    name.textContent = task.name || task.taskId;
    const right = document.createElement("span");
    right.className = "dispatch-card-right";
    const pill = document.createElement("span");
    pill.className = `dispatch-status status-${task.status}`;
    pill.textContent = dispatchStatusLabel(task.status);
    right.appendChild(pill);

    const isLive = task.terminalState === "live";
    const canJump = isLive || Boolean(task.sessionRef);
    if (canJump) {
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "dispatch-card-jump";
      const jumpLabel = isLive
        ? uiStrings.dispatchOpen || "Open terminal"
        : uiStrings.dispatchResumeSession || "Resume session";
      jumpBtn.title = jumpLabel;
      jumpBtn.setAttribute("aria-label", jumpLabel);
      jumpBtn.textContent = "↗";
      jumpBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        vscode.postMessage({ type: "dispatchAction", action: "open", taskId: task.taskId });
      });
      right.appendChild(jumpBtn);
    }

    top.appendChild(name);
    top.appendChild(right);
    card.appendChild(top);

    const meta = document.createElement("div");
    meta.className = "dispatch-card-meta";
    const dur = formatTaskDuration(task);
    meta.textContent = [task.provider, basenameOf(task.projectPath), dur].filter(Boolean).join(" · ");
    card.appendChild(meta);

    if (task.outputFile) {
      const output = document.createElement("div");
      output.className = "dispatch-card-output";
      output.textContent = basenameOf(task.outputFile);
      output.title = task.outputFile;
      card.appendChild(output);
    }

    if (task.title || task.message) {
      const line = document.createElement("div");
      line.className = "dispatch-card-line";
      line.textContent = task.message || task.title;
      card.appendChild(line);
    }
    card.addEventListener("click", () => selectDispatchTask(task.taskId));
    card.addEventListener("keydown", (event) => {
      if (event.target !== card) {
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectDispatchTask(task.taskId);
      }
    });
    return card;
  }

  function buildPipelineGroup(pipeline, workers) {
    const group = document.createElement("div");
    group.className = "pipeline-group";
    const header = document.createElement("div");
    header.className = "pipeline-group-header";
    const title = document.createElement("span");
    title.className = "pipeline-group-title";
    title.textContent = pipeline.title;
    const statusPill = document.createElement("span");
    statusPill.className = `dispatch-status status-${pipeline.status}`;
    statusPill.textContent = pipeline.status;
    header.append(title, statusPill);
    group.appendChild(header);

    const metaParts = [];
    if (pipeline.projectPath) {
      metaParts.push(basenameOf(pipeline.projectPath));
    }
    if (pipeline.worktreeBranch) {
      metaParts.push(pipeline.worktreeBranch);
    }
    if (pipeline.status === "queued" && pipeline.queuedAction?.waitingOnPipelineIds?.length) {
      const blockerNames = pipeline.queuedAction.waitingOnPipelineIds
        .map((id) => dispatchPipelines.find((p) => p.pipelineId === id)?.title || id)
        .join(", ");
      metaParts.push(`waiting: ${blockerNames}`);
    }
    if (metaParts.length > 0) {
      const meta = document.createElement("div");
      meta.className = "pipeline-group-meta";
      meta.textContent = metaParts.join(" · ");
      group.appendChild(meta);
    }

    const actions = document.createElement("div");
    actions.className = "pipeline-group-actions";
    const makeBtn = (label, onClick) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "artifact-btn";
      btn.textContent = label;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        onClick();
      });
      return btn;
    };

    actions.appendChild(
      makeBtn(uiStrings.pipelinePin || "Pin", () => {
        pinnedPipelineId = pipeline.pipelineId;
        renderPipelinePinnedBar();
        renderDispatchActiveStrip();
      })
    );
    if (pipeline.status === "queued") {
      actions.appendChild(
        makeBtn(uiStrings.pipelineRunWorktree || "Run in worktree", () => {
          vscode.postMessage({
            type: "pipelineAction",
            pipelineId: pipeline.pipelineId,
            pipelineAction: "promoteWorktree"
          });
        })
      );
      actions.appendChild(
        makeBtn(uiStrings.pipelineRunNow || "Run now", () => {
          vscode.postMessage({
            type: "pipelineAction",
            pipelineId: pipeline.pipelineId,
            pipelineAction: "forceRun"
          });
        })
      );
    }
    if (pipeline.status !== "done" && pipeline.status !== "archived") {
      actions.appendChild(
        makeBtn(uiStrings.pipelineDoneRelease || "Done / Release", () => {
          vscode.postMessage({
            type: "pipelineAction",
            pipelineId: pipeline.pipelineId,
            pipelineAction: "done"
          });
        })
      );
    }
    if (pipeline.worktreePath) {
      actions.appendChild(
        makeBtn(uiStrings.pipelineOpenWorktree || "Open worktree", () => {
          vscode.postMessage({
            type: "pipelineAction",
            pipelineId: pipeline.pipelineId,
            pipelineAction: "openWorktree"
          });
        })
      );
      actions.appendChild(
        makeBtn(uiStrings.pipelineCleanWorktree || "Clean worktree", () => {
          vscode.postMessage({
            type: "pipelineAction",
            pipelineId: pipeline.pipelineId,
            pipelineAction: "cleanupWorktree"
          });
        })
      );
    }
    if (pipeline.status !== "archived") {
      actions.appendChild(
        makeBtn(uiStrings.pipelineArchive || "Archive", () => {
          vscode.postMessage({
            type: "pipelineAction",
            pipelineId: pipeline.pipelineId,
            pipelineAction: "archive"
          });
        })
      );
    }
    group.appendChild(actions);

    if (workers.length > 0) {
      const workerWrap = document.createElement("div");
      workerWrap.className = "pipeline-group-workers";
      for (const task of workers) {
        workerWrap.appendChild(buildDispatchCard(task));
      }
      group.appendChild(workerWrap);
    }
    return group;
  }

  function renderDispatchList() {
    if (!dispatchList) {
      return;
    }
    dispatchList.replaceChildren();
    const visiblePipelines = dispatchPipelines.filter((p) => p.status !== "archived");
    if (visiblePipelines.length > 0) {
      const assigned = new Set();
      for (const pipeline of visiblePipelines) {
        const workers = dispatchTasks.filter((t) => t.pipelineId === pipeline.pipelineId);
        for (const w of workers) {
          assigned.add(w.taskId);
        }
        dispatchList.appendChild(buildPipelineGroup(pipeline, workers));
      }
      const ungrouped = dispatchTasks.filter((t) => !assigned.has(t.taskId));
      if (ungrouped.length > 0) {
        const group = document.createElement("details");
        group.className = "dispatch-completed-group";
        const summary = document.createElement("summary");
        summary.className = "dispatch-completed-summary";
        summary.textContent = `${uiStrings.pipelineUngrouped || "Ungrouped / Earlier"} (${ungrouped.length})`;
        group.appendChild(summary);
        const body = document.createElement("div");
        body.className = "dispatch-completed-list";
        for (const task of ungrouped) {
          body.appendChild(buildDispatchCard(task));
        }
        group.appendChild(body);
        dispatchList.appendChild(group);
      }
      if (dispatchSelectedId) {
        updateDispatchDetail(dispatchTasks.find((item) => item.taskId === dispatchSelectedId));
      }
      return;
    }
    if (!dispatchTasks.length) {
      const empty = document.createElement("div");
      empty.className = "dispatch-empty";
      empty.textContent = uiStrings.dispatchEmpty || "No workers dispatched yet.";
      dispatchList.appendChild(empty);
      updateDispatchDetail(null);
      return;
    }
    const activeTasks = dispatchTasks.filter(isActiveDispatchTask);
    const completedTasks = dispatchTasks.filter((task) => !isActiveDispatchTask(task));

    for (const task of activeTasks) {
      dispatchList.appendChild(buildDispatchCard(task));
    }

    if (completedTasks.length) {
      if (activeTasks.length === 0) {
        for (const task of completedTasks) {
          dispatchList.appendChild(buildDispatchCard(task));
        }
      } else {
        const group = document.createElement("details");
        group.className = "dispatch-completed-group";
        group.open =
          dispatchCompletedOpen !== null
            ? dispatchCompletedOpen
            : completedTasks.some((t) => t.taskId === dispatchSelectedId);
        group.addEventListener("toggle", () => {
          dispatchCompletedOpen = group.open;
        });
        const summary = document.createElement("summary");
        summary.className = "dispatch-completed-summary";
        summary.textContent = formatUi(
          uiStrings.dispatchCompletedGroup || "Completed ({0})",
          completedTasks.length
        );
        group.appendChild(summary);
        const body = document.createElement("div");
        body.className = "dispatch-completed-list";
        for (const task of completedTasks) {
          body.appendChild(buildDispatchCard(task));
        }
        group.appendChild(body);
        dispatchList.appendChild(group);
      }
    }
    if (dispatchSelectedId) {
      updateDispatchDetail(dispatchTasks.find((item) => item.taskId === dispatchSelectedId));
    }
  }

  function renderDispatchTasks(tasks) {
    dispatchTasks = Array.isArray(tasks) ? tasks : [];
    rebuildDispatchTaskLookup();
    if (dispatchStoppingTaskId) {
      const stoppingTask = dispatchTaskById.get(dispatchStoppingTaskId);
      if (!stoppingTask || stoppingTask.terminalState !== "live") {
        dispatchStoppingTaskId = null;
      }
    }
    if (dispatchSelectedId && !dispatchTasks.some((task) => task.taskId === dispatchSelectedId)) {
      clearDispatchStopConfirm();
      dispatchSelectedId = null;
      updateDispatchDetail(null);
    }
    renderDispatchChrome();
    renderDispatchList();
    refreshMessageDispatchRefs();
    if (dispatchCounts) {
      const counts = new Map();
      for (const task of dispatchTasks) {
        counts.set(task.status, (counts.get(task.status) || 0) + 1);
      }
      dispatchCounts.textContent = [...counts.entries()]
        .map(([status, count]) => `${count} ${dispatchStatusLabel(status)}`)
        .join(" · ");
    }
  }

  function dispatchHostMessage(message) {
    if (!message || typeof message.type !== "string") {
      return;
    }
    if (viewId) {
      if (message.__acpViewId !== viewId) {
        return;
      }
    } else if (message.__acpViewId) {
      return;
    }
    switch (message.type) {
      case "init":
        if (message.init?.uiStrings) {
          uiStrings = message.init.uiStrings;
          window.AcpArtifacts?.setUiStrings(uiStrings);
        }
        if (Array.isArray(message.init?.commands)) {
          availableCommands = message.init.commands;
        }
        if (message.init?.chatId) {
          restoreDraftIfMatching(message.init.chatId);
          vscode.setState({ chatId: message.init.chatId, draft: input.value });
        }
        renderHeader(message.init);
        renderDispatchChrome();
        renderEmptyState();
        renderConfigControls(message.init);
        applyStaticUi();
        refreshMessageDispatchRefs();
        setComposerState(message.init);
        break;
      case "history": {
        pendingDelta = null;
        if (rafId != null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        teardownHistoryLoader();
        resetStreamView();
        window.AcpArtifacts?.resetSessionArtifacts();
        messagesInner.replaceChildren();
        rowById.clear();
        clearStreamingRow();
        messageTaskIds.clear();
        taskFallbackMeta.clear();
        lastTaskEnhanceSignature = "";

        const entries = (message.messages || []).filter((entry) => entry.role !== "tool");
        const windowStart = Math.max(0, entries.length - HISTORY_WINDOW);
        historyOlder = entries.slice(0, windowStart);
        const fragment = document.createDocumentFragment();
        if (historyOlder.length) {
          historySentinel = document.createElement("div");
          historySentinel.className = "history-sentinel";
          fragment.appendChild(historySentinel);
        }
        for (const entry of entries.slice(windowStart)) {
          fragment.appendChild(buildMessageRow(entry));
        }
        messagesInner.appendChild(fragment);

        if (historySentinel) {
          historyObserver = new IntersectionObserver(
            (observerEntries) => {
              if (observerEntries.some((observed) => observed.isIntersecting)) {
                loadOlderHistoryChunk();
              }
            },
            { root: messagesEl, rootMargin: "240px 0px 0px 0px" }
          );
          historyObserver.observe(historySentinel);
        }
        renderEmptyState();
        scrollToBottom(true);
        break;
      }
      case "message":
        appendMessage(message.message);
        break;
      case "messageUpdate":
        updateMessage(message.message);
        break;
      case "messageRemove": {
        if (message.id) {
          const row = rowById.get(message.id);
          if (row) {
            row.remove();
            rowById.delete(message.id);
          }
          renderEmptyState();
        }
        break;
      }
      case "assistantDelta":
        scheduleDelta(message);
        break;
      case "assistantDone":
        pendingDelta = null;
        if (rafId != null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        resetStreamView();
        updateMessage(message.message, { streaming: false });
        clearStreamingRow();
        break;
      case "commands":
        availableCommands = Array.isArray(message.commands) ? message.commands : [];
        updateComposerChrome(lastInit);
        renderEmptyState();
        break;
      case "insertDraft": {
        const text = typeof message.text === "string" ? message.text : "";
        if (!text) {
          break;
        }
        const start = input.selectionStart ?? input.value.length;
        const end = input.selectionEnd ?? start;
        const before = input.value.slice(0, start);
        const after = input.value.slice(end);
        const prefix = before && !/\s$/.test(before) ? " " : "";
        const suffix = after && !/^\s/.test(after) ? " " : "";
        input.value = `${before}${prefix}${text}${suffix}${after}`;
        const caret = before.length + prefix.length + text.length;
        input.focus();
        input.setSelectionRange(caret, caret);
        if (lastInit?.chatId) {
          vscode.setState({ chatId: lastInit.chatId, draft: input.value });
        }
        break;
      }
      case "usage":
        if (lastInit) {
          lastInit.usage = message.usage;
        }
        renderUsage(message.usage);
        break;
      case "longChat":
        longChatSummary = message.longChat || null;
        if (lastInit) {
          lastInit.longChat = longChatSummary;
        }
        renderLongChatMeta();
        renderLongChatMemoryButton();
        break;
      case "dispatchTasks":
        renderDispatchTasks(message.tasks);
        break;
      case "dispatchPipelines":
        dispatchPipelines = Array.isArray(message.pipelines) ? message.pipelines : [];
        dispatchDecisions = Array.isArray(message.pendingDecisions) ? message.pendingDecisions : [];
        renderDispatchChrome();
        renderDispatchList();
        break;
      case "wakeupFailed":
        failedWakeupAlert = {
          events: Array.isArray(message.events) ? message.events : [],
          message: message.message || "Coordinator wakeup failed"
        };
        renderDispatchDecisions();
        break;
      case "dispatchProjects":
        dispatchProjects = Array.isArray(message.projects) ? message.projects : [];
        if (mentionMenuOpen) {
          updateMentionAutocomplete();
        }
        break;
      case "dispatchScreen":
        if (message.taskId === dispatchSelectedId && dispatchScreen) {
          dispatchScreen.textContent = message.screenTail || "";
          dispatchScreen.scrollTop = dispatchScreen.scrollHeight;
        }
        break;
      case "dispatchNotice":
        if (message.error && message.taskId && message.taskId === dispatchStoppingTaskId) {
          dispatchStoppingTaskId = null;
          const failedTask = dispatchTaskById.get(message.taskId);
          if (failedTask && failedTask.taskId === dispatchSelectedId) {
            updateDispatchDetail(failedTask);
          }
        }
        if (dispatchNotice && (!message.taskId || message.taskId === dispatchSelectedId)) {
          dispatchNotice.hidden = false;
          dispatchNotice.textContent =
            message.key === "dispatchSent" ? uiStrings.dispatchSent || message.text || "" : message.text || "";
          dispatchNotice.classList.toggle("error", Boolean(message.error));
        }
        break;
      case "status":
        setComposerState(message);
        break;
      case "error":
        pendingDelta = null;
        if (rafId != null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        resetStreamView();
        clearStreamingRow();
        appendSystemMessage(message.message, "error", { showReconnect: true });
        break;
    }
  }

  window.addEventListener("message", (event) => {
    dispatchHostMessage(event.data);
  });

  function sendCurrentMessage() {
    if (lastInit?.isRunning || lastInit?.isConnecting) {
      return;
    }
    const text = input.value.trim();
    if (!text && !pendingImages.length) {
      return;
    }
    vscode.postMessage({
      type: "send",
      text,
      images: pendingImages.map(({ mimeType, fileName, data }) => ({ mimeType, fileName, data })),
      ...(pinnedPipelineId ? { pipelineId: pinnedPipelineId } : {})
    });
    input.value = "";
    pendingImages = [];
    slashMenuOpen = false;
    renderSlashMenu();
    closeMentionMenu();
    renderPendingImages();
    resizeInput();
    updateSendStopButton();
    if (lastInit?.chatId) {
      vscode.setState({ chatId: lastInit.chatId, draft: "" });
    }
  }

  sendStopBtn?.addEventListener("click", () => {
    if (lastInit?.isRunning) {
      vscode.postMessage({ type: "stop" });
    } else {
      sendCurrentMessage();
    }
  });

  attachBtn?.addEventListener("click", () => {
    fileInput?.click();
  });

  slashTriggerBtn?.addEventListener("click", () => {
    if (!availableCommands.length) {
      return;
    }
    if (!input.value.startsWith("/")) {
      input.value = `/${input.value}`;
    }
    updateSlashAutocomplete();
    if (!slashMenuOpen) {
      filteredCommands = [...availableCommands];
      slashActiveIndex = 0;
      slashMenuOpen = filteredCommands.length > 0;
      renderSlashMenu();
    }
    resizeInput();
    updateSendStopButton();
    input.focus();
  });

  fileInput?.addEventListener("change", async () => {
    const files = [...(fileInput.files ?? [])];
    fileInput.value = "";
    await stageFiles(files);
  });

  longChatMemoryBtn?.addEventListener("click", () => {
    if (longChatMemoryBtn.disabled) {
      return;
    }
    vscode.postMessage({ type: "compact" });
  });
  reconnectBtn.addEventListener("click", () => {
    vscode.postMessage({ type: "reconnect" });
  });

  window.AcpArtifacts?.setOnOpen?.(() => {
    if (dispatchDrawerOpen) {
      dispatchDrawerOpen = false;
      renderDispatchChrome();
    }
  });

  dispatchToggleBtn?.addEventListener("click", () => {
    if (!dispatchDrawerOpen) {
      openDispatchDrawer();
    } else {
      dispatchDrawerOpen = false;
      renderDispatchChrome();
    }
  });
  dispatchClose?.addEventListener("click", () => {
    dispatchDrawerOpen = false;
    renderDispatchChrome();
  });
  dispatchOutputOpen?.addEventListener("click", () => {
    const task = dispatchTasks.find((item) => item.taskId === dispatchSelectedId);
    if (task?.outputFile) {
      vscode.postMessage({ type: "openFile", path: task.outputFile });
    }
  });
  dispatchOutputCite?.addEventListener("click", () => {
    const task = dispatchTasks.find((item) => item.taskId === dispatchSelectedId);
    if (!task?.outputFile || !input) {
      return;
    }
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const suffix = after && !/^\s/.test(after) ? " " : "";
    input.value = `${before}${prefix}${task.outputFile}${suffix}${after}`;
    const caret = before.length + prefix.length + task.outputFile.length;
    resizeInput();
    updateSendStopButton();
    saveDraft();
    input.focus();
    input.setSelectionRange(caret, caret);
  });
  dispatchRefresh?.addEventListener("click", () => {
    if (dispatchSelectedId) {
      vscode.postMessage({ type: "dispatchAction", action: "read", taskId: dispatchSelectedId });
    }
  });
  dispatchOpen?.addEventListener("click", () => {
    if (dispatchSelectedId) {
      vscode.postMessage({ type: "dispatchAction", action: "open", taskId: dispatchSelectedId });
    }
  });
  dispatchPreview?.addEventListener("click", () => {
    if (dispatchSelectedId) {
      vscode.postMessage({ type: "dispatchAction", action: "preview", taskId: dispatchSelectedId });
    }
  });
  dispatchStop?.addEventListener("click", () => {
    if (!dispatchSelectedId) {
      return;
    }
    const task = dispatchTasks.find((item) => item.taskId === dispatchSelectedId);
    if (!task || task.terminalState !== "live" || dispatchStoppingTaskId === task.taskId) {
      return;
    }
    if (task.status === "working" && dispatchStopConfirmTaskId !== task.taskId) {
      clearDispatchStopConfirm();
      dispatchStopConfirmTaskId = task.taskId;
      dispatchStopConfirmTimer = setTimeout(() => {
        if (dispatchStopConfirmTaskId === task.taskId) {
          clearDispatchStopConfirm();
          const latest = dispatchTaskById.get(task.taskId);
          if (latest && latest.taskId === dispatchSelectedId) {
            updateDispatchDetail(latest);
          }
        }
      }, 4000);
      updateDispatchDetail(task);
      return;
    }
    clearDispatchStopConfirm();
    dispatchStoppingTaskId = task.taskId;
    updateDispatchDetail(task);
    vscode.postMessage({ type: "dispatchAction", action: "stop", taskId: task.taskId });
  });
  const submitDispatchMessage = () => {
    const text = (dispatchInput?.value || "").trim();
    if (!dispatchSelectedId || !text) {
      return;
    }
    vscode.postMessage({ type: "dispatchAction", action: "send", taskId: dispatchSelectedId, text });
    if (dispatchInput) {
      dispatchInput.value = "";
    }
  };
  dispatchSend?.addEventListener("click", submitDispatchMessage);
  dispatchInput?.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitDispatchMessage();
    }
  });

  input.addEventListener("input", () => {
    resizeInput();
    updateSendStopButton();
    updateSlashAutocomplete();
    updateMentionAutocomplete();
    saveDraft();
  });

  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) {
      return;
    }

    if (slashMenuOpen && filteredCommands.length) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        slashActiveIndex = (slashActiveIndex + 1) % filteredCommands.length;
        renderSlashMenu();
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        slashActiveIndex = (slashActiveIndex - 1 + filteredCommands.length) % filteredCommands.length;
        renderSlashMenu();
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        applySlashCommand(filteredCommands[slashActiveIndex]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        slashMenuOpen = false;
        renderSlashMenu();
        return;
      }
    }

    if (mentionMenuOpen && hasMentionResults()) {
      if (event.key === "ArrowLeft") {
        // Only swallow the key when it actually switches sections; otherwise the caret moves normally.
        if (filteredMentionAgents.length > 0 && mentionSection !== "agents") {
          event.preventDefault();
          mentionSection = "agents";
          mentionUserPinnedSection = true;
          renderMentionMenu();
        }
        return;
      }
      if (event.key === "ArrowRight") {
        if (filteredMentionProjects.length > 0 && mentionSection !== "projects") {
          event.preventDefault();
          mentionSection = "projects";
          mentionUserPinnedSection = true;
          renderMentionMenu();
        }
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (mentionSection === "projects" && filteredMentionProjects.length) {
          mentionProjectIndex = (mentionProjectIndex + 1) % filteredMentionProjects.length;
        } else if (filteredMentionAgents.length) {
          mentionAgentIndex = (mentionAgentIndex + 1) % filteredMentionAgents.length;
        }
        renderMentionMenu();
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (mentionSection === "projects" && filteredMentionProjects.length) {
          mentionProjectIndex =
            (mentionProjectIndex - 1 + filteredMentionProjects.length) % filteredMentionProjects.length;
        } else if (filteredMentionAgents.length) {
          mentionAgentIndex =
            (mentionAgentIndex - 1 + filteredMentionAgents.length) % filteredMentionAgents.length;
        }
        renderMentionMenu();
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        applyActiveMentionSelection();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeMentionMenu();
        return;
      }
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      sendCurrentMessage();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (lightboxEl && !lightboxEl.hidden) {
        closeLightbox();
      } else if (slashMenuOpen) {
        slashMenuOpen = false;
        renderSlashMenu();
      } else if (mentionMenuOpen) {
        closeMentionMenu();
      }
    }
  });

  document.addEventListener("paste", async (event) => {
    if (!imageUploadEnabled) {
      return;
    }
    const items = [...(event.clipboardData?.items ?? [])];
    const imageItems = items.filter((item) => item.type.startsWith("image/"));
    if (!imageItems.length) {
      return;
    }
    event.preventDefault();
    const files = imageItems.map((item) => item.getAsFile()).filter(Boolean);
    await stageFiles(files);
  });

  function hasImageFiles(dataTransfer) {
    if (!dataTransfer) {
      return false;
    }
    if (dataTransfer.items && dataTransfer.items.length) {
      return [...dataTransfer.items].some((item) => item.kind === "file");
    }
    return Boolean(dataTransfer.files && dataTransfer.files.length);
  }

  document.addEventListener("dragenter", (event) => {
    if (!imageUploadEnabled || !hasImageFiles(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    dragDepth += 1;
    composerCard?.classList.add("drop-target");
  });

  document.addEventListener("dragover", (event) => {
    if (!imageUploadEnabled || !hasImageFiles(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
  });

  document.addEventListener("dragleave", () => {
    if (dragDepth > 0) {
      dragDepth -= 1;
    }
    if (dragDepth === 0) {
      composerCard?.classList.remove("drop-target");
    }
  });

  document.addEventListener("drop", async (event) => {
    if (!imageUploadEnabled || !hasImageFiles(event.dataTransfer)) {
      return;
    }
    event.preventDefault();
    dragDepth = 0;
    composerCard?.classList.remove("drop-target");
    const files = [...(event.dataTransfer?.files ?? [])].filter((file) =>
      file.type.startsWith("image/")
    );
    await stageFiles(files);
  });

  const themeObserver = new MutationObserver(() => {
    syncRootThemeClass();
    if (lastInit) {
      renderHeader(lastInit);
      renderEmptyState();
      messagesInner.querySelectorAll(".turn-row.incoming .turn-author-icon").forEach((img) => {
        const iconSrc = resolveAgentIcon(lastInit.agentIcon);
        if (iconSrc) {
          img.src = iconSrc;
        }
      });
    }
  });
  syncRootThemeClass();
  themeObserver.observe(realBody || document.body, { attributes: true, attributeFilter: ["class"] });
  disposeFns.push(() => themeObserver.disconnect());

  const api = {
    viewId,
    handleHostMessage(message) {
      dispatchHostMessage(message);
    },
    dispose() {
      for (const cleanup of disposeFns) {
        try {
          cleanup();
        } catch {
          // Ignore cleanup failures.
        }
      }
      disposeFns.length = 0;
      for (const cleanup of listeners) {
        try {
          cleanup();
        } catch {
          // Ignore listener cleanup failures.
        }
      }
      listeners.length = 0;
      if (draftSaveTimer != null) {
        clearTimeout(draftSaveTimer);
        draftSaveTimer = null;
      }
      if (rafId != null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      teardownHistoryLoader();
    }
  };

  resizeInput();
  updateSendStopButton();
  vscode.postMessage({ type: "ready" });
  return api;
  }

  root.AcpChatView = { create: createAcpChatView };
  const autoBootDocument =
    typeof document !== "undefined" ? document : root.document;
  if (
    typeof acquireVsCodeApi === "function" &&
    autoBootDocument &&
    typeof autoBootDocument.getElementById === "function" &&
    autoBootDocument.getElementById("chat-workspace")
  ) {
    createAcpChatView({
      root: autoBootDocument,
      ownerDocument: autoBootDocument,
      vscode: acquireVsCodeApi()
    });
  }
})(typeof window !== "undefined" ? window : globalThis);
