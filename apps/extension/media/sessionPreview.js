(function () {
  const vscode = acquireVsCodeApi();

  let uiStrings = {};
  let renderMode = "markdown";
  let currentMessages = [];
  let currentSummary = { text: "", isError: false, visible: false };
  const markdownHelper = window.AgentResumePreviewMarkdown;
  const previewFindHelper = window.AgentResumePreviewFind;

  const previewTitle = document.getElementById("preview-title");
  const previewNativeTitleRow = document.getElementById("preview-native-title-row");
  const previewNativeTitle = document.getElementById("preview-native-title");
  const previewResetTitle = document.getElementById("preview-reset-title");
  const previewNotice = document.getElementById("preview-notice");
  const previewSummary = document.getElementById("preview-summary");
  const previewMessages = document.getElementById("preview-messages");
  const previewBody = document.getElementById("preview-body") || previewMessages;
  const previewFindToggle = document.getElementById("preview-find-toggle");
  const previewFindBar = document.getElementById("preview-find-bar");
  const previewFindInput = document.getElementById("preview-find-input");
  const previewFindCount = document.getElementById("preview-find-count");
  const previewFindPrev = document.getElementById("preview-find-prev");
  const previewFindNext = document.getElementById("preview-find-next");
  const previewFindClose = document.getElementById("preview-find-close");
  const previewModeToggle = document.getElementById("preview-mode-toggle");
  const previewModeMarkdown = document.getElementById("preview-mode-markdown");
  const previewModeRaw = document.getElementById("preview-mode-raw");
  const previewResume = document.getElementById("preview-resume");
  const previewResumeWith = document.getElementById("preview-resume-with");
  const previewSummarize = document.getElementById("preview-summarize");
  const previewAutoRename = document.getElementById("preview-auto-rename");
  const previewHandoff = document.getElementById("preview-handoff");
  const previewRename = document.getElementById("preview-rename");
  const previewClose = document.getElementById("preview-close");

  function applyStaticUi() {
    if (previewResume) {
      previewResume.textContent = uiStrings.buttonResume || "Resume";
      previewResume.setAttribute("aria-label", uiStrings.ariaResume || "Resume session");
    }
    if (previewResumeWith) {
      previewResumeWith.textContent = uiStrings.buttonResumeWith || "Resume with…";
      previewResumeWith.setAttribute("aria-label", uiStrings.ariaResumeWith || "Resume session with");
    }
    if (previewSummarize) {
      previewSummarize.textContent = uiStrings.buttonSummarize || "Summarize";
      previewSummarize.setAttribute("aria-label", uiStrings.ariaSummarize || "Summarize session");
    }
    if (previewAutoRename) {
      previewAutoRename.textContent = uiStrings.buttonAutoRename || "Auto Rename";
      previewAutoRename.setAttribute("aria-label", uiStrings.ariaAutoRename || "Auto rename session");
    }
    if (previewHandoff) {
      previewHandoff.textContent = uiStrings.buttonHandoff || "Hand Off to…";
      previewHandoff.setAttribute("aria-label", uiStrings.ariaHandoff || "Hand off to another agent");
    }
    if (previewRename) {
      previewRename.textContent = uiStrings.buttonRename || "Rename";
      previewRename.setAttribute("aria-label", uiStrings.ariaRename || "Rename session");
    }
    if (previewResetTitle) {
      previewResetTitle.textContent = uiStrings.buttonResetTitle || "Restore";
      previewResetTitle.setAttribute("aria-label", uiStrings.ariaResetTitle || "Restore original title");
    }
    if (previewClose) {
      previewClose.textContent = uiStrings.buttonClose || "Close";
      previewClose.setAttribute("aria-label", uiStrings.ariaClose || "Close preview");
    }
    if (previewModeToggle) {
      previewModeToggle.setAttribute("aria-label", uiStrings.ariaRenderMode || "Preview display format");
    }
    if (previewModeMarkdown) {
      previewModeMarkdown.textContent = uiStrings.modeMarkdown || "Markdown";
      previewModeMarkdown.setAttribute("aria-label", uiStrings.ariaModeMarkdown || "Switch to Markdown preview");
    }
    if (previewModeRaw) {
      previewModeRaw.textContent = uiStrings.modeRaw || "Raw";
      previewModeRaw.setAttribute("aria-label", uiStrings.ariaModeRaw || "Switch to raw text");
    }
    if (previewFindToggle) {
      const tip = uiStrings.findToggleTooltip || "Find in preview (Ctrl+F)";
      previewFindToggle.title = tip;
      previewFindToggle.setAttribute("aria-label", tip);
    }
    if (previewFindInput) {
      previewFindInput.placeholder = uiStrings.findPlaceholder || "Find in preview...";
    }
    if (previewFindPrev) {
      const tip = uiStrings.findPrevTooltip || "Previous match (Shift+Enter)";
      previewFindPrev.title = tip;
      previewFindPrev.setAttribute("aria-label", tip);
    }
    if (previewFindNext) {
      const tip = uiStrings.findNextTooltip || "Next match (Enter)";
      previewFindNext.title = tip;
      previewFindNext.setAttribute("aria-label", tip);
    }
    if (previewFindClose) {
      const tip = uiStrings.findCloseTooltip || "Close find bar (Esc)";
      previewFindClose.title = tip;
      previewFindClose.setAttribute("aria-label", tip);
    }
    const loadingEl = document.querySelector(".preview-loading");
    if (loadingEl) {
      loadingEl.textContent = uiStrings.loadingConversation || loadingEl.textContent;
    }
    if (previewTitle && previewTitle.textContent.trim() === "Loading preview...") {
      previewTitle.textContent = uiStrings.loadingTitle || previewTitle.textContent;
    }
  }

  function normalizeMode(mode) {
    return markdownHelper ? markdownHelper.normalizeMode(mode) : mode === "raw" ? "raw" : "markdown";
  }

  function applyFormattedText(el, text) {
    if (markdownHelper) {
      markdownHelper.applyFormattedText(el, text, renderMode);
      return;
    }
    el.classList.remove("markdown-body");
    el.textContent = typeof text === "string" ? text : "";
  }

  function updateRenderModeButtons() {
    const isMarkdown = renderMode === "markdown";
    if (previewModeMarkdown) {
      previewModeMarkdown.classList.toggle("active", isMarkdown);
      previewModeMarkdown.setAttribute("aria-pressed", String(isMarkdown));
    }
    if (previewModeRaw) {
      previewModeRaw.classList.toggle("active", !isMarkdown);
      previewModeRaw.setAttribute("aria-pressed", String(!isMarkdown));
    }
  }

  function setRenderMode(nextMode, persist) {
    const normalized = normalizeMode(nextMode);
    if (normalized === renderMode) {
      updateRenderModeButtons();
      return;
    }

    const maxScroll = Math.max(0, previewBody.scrollHeight - previewBody.clientHeight);
    const scrollRatio = maxScroll > 0 ? previewBody.scrollTop / maxScroll : 0;

    renderMode = normalized;
    updateRenderModeButtons();
    renderMessages();
    if (currentSummary.visible) {
      renderSummary(currentSummary.text, currentSummary.isError);
    }
    previewFind?.refresh(false);

    const nextMaxScroll = Math.max(0, previewBody.scrollHeight - previewBody.clientHeight);
    if (nextMaxScroll > 0 && scrollRatio > 0) {
      previewBody.scrollTop = Math.round(scrollRatio * nextMaxScroll);
    }

    if (persist) {
      vscode.postMessage({ type: "setPreviewRenderMode", mode: renderMode });
    }
  }

  previewModeMarkdown?.addEventListener("click", () => {
    setRenderMode("markdown", true);
  });

  previewModeRaw?.addEventListener("click", () => {
    setRenderMode("raw", true);
  });

  previewResume.addEventListener("click", () => {
    vscode.postMessage({ type: "resume" });
  });

  previewResumeWith.addEventListener("click", () => {
    vscode.postMessage({ type: "resumeWith" });
  });

  previewSummarize.addEventListener("click", () => {
    postLlmAction("summarize");
  });

  previewAutoRename.addEventListener("click", () => {
    postLlmAction("autoRename");
  });

  previewHandoff.addEventListener("click", () => {
    postLlmAction("continueWithAgent");
  });

  function renderNativeTitle(titleOverridden, nativeTitle) {
    if (!previewNativeTitleRow || !previewNativeTitle) {
      return;
    }
    const trimmedNative = typeof nativeTitle === "string" ? nativeTitle.trim() : "";
    if (titleOverridden && trimmedNative) {
      const label = uiStrings.originalTitleLabel || "Original";
      previewNativeTitle.textContent = `${label}: ${trimmedNative}`;
      previewNativeTitle.title = trimmedNative;
      previewNativeTitleRow.classList.remove("hidden");
    } else {
      previewNativeTitle.textContent = "";
      previewNativeTitle.title = "";
      previewNativeTitleRow.classList.add("hidden");
    }
    if (previewResetTitle) {
      previewResetTitle.disabled = false;
    }
  }

  previewRename.addEventListener("click", () => {
    previewRename.disabled = true;
    vscode.postMessage({ type: "rename" });
  });

  previewResetTitle?.addEventListener("click", () => {
    previewResetTitle.disabled = true;
    previewRename.disabled = true;
    vscode.postMessage({ type: "resetTitle" });
  });

  previewClose.addEventListener("click", () => {
    vscode.postMessage({ type: "close" });
  });

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "init") {
      if (message.provider && message.sessionId) {
        vscode.setState({ provider: message.provider, id: message.sessionId });
      }
      uiStrings = message.uiStrings || {};
      applyStaticUi();
      renderPreview(message);
      return;
    }

    if (message.type === "error") {
      previewTitle.textContent = uiStrings.failedTitle || "Preview failed";
      previewNotice.classList.add("hidden");
      previewSummary.classList.add("hidden");
      previewSummary.classList.remove("markdown-body");
      currentSummary = { text: "", isError: false, visible: false };
      currentMessages = [];
      cancelPreviewIdleRender();
      previewMessages.innerHTML = "";
      const error = document.createElement("div");
      error.className = "preview-error";
      error.textContent = message.error || uiStrings.failedLoad || "Failed to load session preview.";
      previewMessages.appendChild(error);
      setAiButtonsDisabled(false);
      previewRename.disabled = false;
      return;
    }

    if (message.type === "titleUpdated") {
      previewTitle.textContent = message.title || uiStrings.defaultTitle || "Session Preview";
      renderNativeTitle(Boolean(message.titleOverridden), message.nativeTitle);
      previewRename.disabled = false;
      setAiButtonsDisabled(false);
      return;
    }

    if (message.type === "renameDone") {
      previewRename.disabled = false;
      if (previewResetTitle) {
        previewResetTitle.disabled = false;
      }
      return;
    }

    if (message.type === "summaryLoading") {
      renderSummary(uiStrings.summarizing || "Summarizing session...");
      return;
    }

    if (message.type === "summaryResult") {
      renderSummary(message.summary || "");
      setAiButtonsDisabled(false);
      return;
    }

    if (message.type === "summaryError") {
      renderSummary(message.error || uiStrings.summarizeFailed || "Summarize failed.", true);
      setAiButtonsDisabled(false);
      return;
    }

    if (message.type === "autoRenameLoading") {
      return;
    }

    if (message.type === "autoRenameDone") {
      setAiButtonsDisabled(false);
    }

    if (message.type === "handoffLoading") {
      return;
    }

    if (message.type === "handoffDone" || message.type === "handoffError") {
      setAiButtonsDisabled(false);
    }
  });

  function renderPreview(message) {
    renderMode = normalizeMode(message.renderMode);
    updateRenderModeButtons();
    previewTitle.textContent = message.title || uiStrings.defaultTitle || "Session Preview";
    renderNativeTitle(Boolean(message.titleOverridden), message.nativeTitle);
    currentMessages = Array.isArray(message.messages) ? message.messages : [];
    applyResumeActions(message.showResumeWith !== false);
    applyLlmActions(message.llmConfigured === true, message.showHandoff === true);
    renderNotices(message);

    if (message.cachedSummary) {
      renderSummary(message.cachedSummary);
    } else {
      currentSummary = { text: "", isError: false, visible: false };
      previewSummary.classList.add("hidden");
      previewSummary.classList.remove("markdown-body");
      previewSummary.textContent = "";
    }

    renderMessages();
  }

  const previewRenderCache = new WeakMap(); // message entry -> { mode, rawText, html }
  const PREVIEW_RENDER_WINDOW = 80;
  const PREVIEW_RENDER_CHUNK = 100;
  let previewIdleTimer = null;

  function cancelPreviewIdleRender() {
    if (previewIdleTimer !== null) {
      clearTimeout(previewIdleTimer);
      previewIdleTimer = null;
    }
  }

  function renderMessageBlock(entry) {
    const block = document.createElement("div");
    block.className = `preview-message ${entry.role}`;

    const role = document.createElement("div");
    role.className = "preview-role";
    role.textContent =
      entry.role === "assistant"
        ? uiStrings.roleAssistant || "Assistant"
        : uiStrings.roleUser || "User";

    const text = document.createElement("div");
    text.className = "preview-text";
    const rawText = typeof entry.text === "string" ? entry.text : "";
    const cached = previewRenderCache.get(entry);
    if (
      renderMode === "markdown" &&
      markdownHelper?.renderMarkdown &&
      cached &&
      cached.mode === "markdown" &&
      cached.rawText === rawText
    ) {
      // (message, mode) cache: reuse the sanitized HTML instead of re-running
      // marked+DOMPurify on every render/mode toggle.
      text.classList.add("markdown-body");
      text.innerHTML = cached.html;
    } else {
      applyFormattedText(text, rawText);
      if (renderMode === "markdown" && text.classList.contains("markdown-body")) {
        previewRenderCache.set(entry, { mode: "markdown", rawText, html: text.innerHTML });
      }
    }

    block.appendChild(role);
    block.appendChild(text);
    return block;
  }

  function renderMessages() {
    cancelPreviewIdleRender();
    previewMessages.replaceChildren();

    const windowEnd = Math.min(currentMessages.length, PREVIEW_RENDER_WINDOW);
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < windowEnd; i++) {
      fragment.appendChild(renderMessageBlock(currentMessages[i]));
    }
    previewMessages.appendChild(fragment);
    if (previewFind?.isOpen()) {
      previewFind.refresh(false);
    }

    let cursor = windowEnd;
    const pumpMore = () => {
      previewIdleTimer = null;
      const end = Math.min(currentMessages.length, cursor + PREVIEW_RENDER_CHUNK);
      const chunkFragment = document.createDocumentFragment();
      for (; cursor < end; cursor++) {
        chunkFragment.appendChild(renderMessageBlock(currentMessages[cursor]));
      }
      previewMessages.appendChild(chunkFragment);
      if (cursor < currentMessages.length) {
        previewIdleTimer = setTimeout(pumpMore, 0);
      } else if (previewFind?.isOpen()) {
        // Refresh find highlights once after all idle chunks finish instead of
        // re-traversing the entire growing DOM on every chunk (avoids O(n²) work).
        previewFind.refresh(false);
      }
    };
    if (cursor < currentMessages.length) {
      previewIdleTimer = setTimeout(pumpMore, 0);
    }
  }

  function renderNotices(message) {
    previewNotice.innerHTML = "";
    const parts = [];

    if (message.truncated) {
      parts.push({ kind: "text", text: uiStrings.noticeTruncated || "Showing the most recent 100 messages." });
    }
    if (message.warning) {
      parts.push({ kind: "text", text: message.warning });
    }
    if (message.llmConfigured !== true) {
      parts.push({ kind: "llm" });
    }

    if (!parts.length) {
      previewNotice.classList.add("hidden");
      return;
    }

    previewNotice.classList.remove("hidden");
    for (const part of parts) {
      if (part.kind === "text") {
        const line = document.createElement("div");
        line.className = "preview-notice-line";
        line.textContent = part.text;
        previewNotice.appendChild(line);
        continue;
      }

      const row = document.createElement("div");
      row.className = "preview-notice-line preview-notice-llm";
      const text = document.createElement("span");
      text.textContent = (uiStrings.noticeLlmSetup || "") + " ";
      row.appendChild(text);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "preview-notice-action";
      button.textContent = uiStrings.noticeOpenLlmSettings || "Open LLM Settings";
      button.addEventListener("click", () => {
        vscode.postMessage({ type: "openLlmSettings" });
      });
      row.appendChild(button);
      previewNotice.appendChild(row);
    }
  }

  function renderSummary(text, isError) {
    currentSummary = { text: typeof text === "string" ? text : "", isError: Boolean(isError), visible: true };
    if (currentSummary.isError) {
      previewSummary.classList.remove("markdown-body");
      previewSummary.textContent = currentSummary.text;
    } else {
      applyFormattedText(previewSummary, currentSummary.text);
    }
    previewSummary.classList.remove("hidden");
    previewSummary.classList.toggle("preview-summary-error", currentSummary.isError);
    if (previewFind?.isOpen()) {
      previewFind.refresh(false);
    }
  }

  function applyResumeActions(showResumeWith) {
    previewResumeWith.classList.toggle("hidden", !showResumeWith);
  }

  function applyLlmActions(llmConfigured, showHandoff) {
    const needsConfig = llmConfigured !== true;
    const llmHint = uiStrings.tooltipLlmRequired || "Configure LLM Assist in Agent Resume Settings";

    previewSummarize.classList.remove("hidden");
    previewAutoRename.classList.remove("hidden");
    previewSummarize.classList.toggle("preview-action-muted", needsConfig);
    previewAutoRename.classList.toggle("preview-action-muted", needsConfig);
    previewSummarize.title = needsConfig ? llmHint : "";
    previewAutoRename.title = needsConfig ? llmHint : "";

    previewHandoff.classList.toggle("hidden", showHandoff !== true);
    if (showHandoff === true) {
      previewHandoff.classList.toggle("preview-action-muted", needsConfig);
      previewHandoff.title = needsConfig ? llmHint : "";
    } else {
      previewHandoff.classList.remove("preview-action-muted");
      previewHandoff.title = "";
    }
  }

  function isLlmActionMuted() {
    return previewSummarize.classList.contains("preview-action-muted");
  }

  function postLlmAction(type) {
    if (isLlmActionMuted()) {
      vscode.postMessage({ type: "openLlmSettings" });
      return;
    }

    setAiButtonsDisabled(true);
    vscode.postMessage({ type });
  }

  function setAiButtonsDisabled(disabled) {
    previewSummarize.disabled = disabled;
    previewAutoRename.disabled = disabled;
    previewHandoff.disabled = disabled;
  }

  const previewFind = previewFindHelper
    ? previewFindHelper.createController({
        containers: [previewSummary, previewMessages],
        barEl: previewFindBar,
        inputEl: previewFindInput,
        countEl: previewFindCount,
        prevBtn: previewFindPrev,
        nextBtn: previewFindNext,
        closeBtn: previewFindClose,
        toggleBtn: previewFindToggle
      })
    : null;

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      previewFind?.open();
    } else if (event.key === "Escape" && previewFind?.isOpen()) {
      event.preventDefault();
      previewFind.close();
    }
  });

  vscode.postMessage({ type: "ready" });
})();