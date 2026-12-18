(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  const prevMonthBtn = document.getElementById("prev-month");
  const nextMonthBtn = document.getElementById("next-month");
  const yearSelect = document.getElementById("year-select");
  const monthSelect = document.getElementById("month-select");
  const todayBtn = document.getElementById("today-btn");
  const formatBtn = document.getElementById("format-btn");
  const formatBtnLabel = document.getElementById("format-btn-label");
  const formatActiveDot = document.getElementById("format-active-dot");
  const settingsBtn = document.getElementById("settings-btn");
  const refreshBtn = document.getElementById("refresh-btn");
  const statusEl = document.getElementById("status");
  const llmBannerEl = document.getElementById("llm-banner");
  const llmBannerTextEl = document.getElementById("llm-banner-text");
  const llmBannerBtn = document.getElementById("llm-banner-btn");
  const monthStatsEl = document.getElementById("month-stats");
  const weekdaysEl = document.getElementById("weekdays");
  const calGridEl = document.getElementById("cal-grid");
  const monthBtn = document.getElementById("month-btn");
  const legendReportLabel = document.getElementById("legend-report-label");
  const legendSessionsLabel = document.getElementById("legend-sessions-label");
  const sessionsTitleEl = document.getElementById("sessions-title");
  const sessionsMetaEl = document.getElementById("sessions-meta");
  const sessionFilterWrap = document.getElementById("session-filter-wrap");
  const sessionFilterInput = document.getElementById("session-filter");
  const sessionListEl = document.getElementById("session-list");
  const detailBadgeEl = document.getElementById("detail-badge");
  const detailTitleEl = document.getElementById("detail-title");
  const modeToggleEl = document.getElementById("mode-toggle");
  const modePreviewBtn = document.getElementById("mode-preview-btn");
  const modeRawBtn = document.getElementById("mode-raw-btn");
  const detailBodyEl = document.getElementById("detail-body");
  const generateBtn = document.getElementById("generate-btn");
  const copyBtn = document.getElementById("copy-btn");

  const formatPanelEl = document.getElementById("format-panel");
  const formatTitleEl = document.getElementById("format-title");
  const formatHintEl = document.getElementById("format-hint");
  const formatCloseBtn = document.getElementById("format-close-btn");
  const formatPresetsEl = document.getElementById("format-presets");
  const formatTextarea = document.getElementById("format-textarea");
  const formatResetBtn = document.getElementById("format-reset-btn");
  const formatSaveBtn = document.getElementById("format-save-btn");
  const formatSaveRegenBtn = document.getElementById("format-save-regen-btn");
  const formatSavedMsgEl = document.getElementById("format-saved-msg");

  let uiStrings = {};
  let todayKey = "";
  let llmConfigured = true;
  let monthState = null;
  let focusState = null;
  let focusPayload = null;
  let generating = false;
  let emptyCta = null;
  let statusKind = null;
  let viewMode = "markdown";
  let sessionFilterQuery = "";

  let reportFormat = { preset: "default", customFormat: "" };
  let formatTemplates = {};
  let draftPreset = "default";
  let formatSavedTimer = null;

  function fmt(template, ...args) {
    let out = String(template || "");
    args.forEach((arg, idx) => {
      out = out.replaceAll(`{${idx}}`, String(arg));
    });
    return out;
  }

  function presetLabel(preset) {
    switch (preset) {
      case "concise":
        return uiStrings.presetConcise || "Concise";
      case "detailed":
        return uiStrings.presetDetailed || "Detailed";
      case "executive":
        return uiStrings.presetExecutive || "Executive";
      case "custom":
        return uiStrings.presetCustom || "Custom";
      default:
        return uiStrings.presetDefault || "Standard";
    }
  }

  // The status line shows either the generating hint or an error. hideStatus only clears the kind it
  // is asked for, so an error survives the "generating: false" message the host posts right after it.
  function showStatus(kind, text) {
    statusKind = kind;
    statusEl.hidden = false;
    statusEl.classList.toggle("is-generating", kind === "generating");
    statusEl.classList.toggle("is-error", kind === "error");
    statusEl.textContent = text;
  }

  function hideStatus(kind) {
    if (statusKind !== kind) return;
    statusKind = null;
    statusEl.hidden = true;
    statusEl.classList.remove("is-generating", "is-error");
  }

  function updateLlmBanner() {
    if (!llmBannerEl) return;
    llmBannerEl.hidden = llmConfigured;
  }

  function updateFormatIndicator() {
    const isCustomized =
      reportFormat.preset !== "default" || Boolean((reportFormat.customFormat || "").trim());
    if (formatActiveDot) {
      formatActiveDot.hidden = !isCustomized;
    }
    if (formatBtn) {
      formatBtn.classList.toggle("active", Boolean(formatPanelEl && !formatPanelEl.hidden));
    }
  }

  function syncFormatEditorFromState() {
    draftPreset = reportFormat.preset || "default";
    updatePresetPills();
    if (formatTextarea) {
      if (draftPreset === "custom") {
        formatTextarea.value = reportFormat.customFormat || "";
      } else {
        formatTextarea.value = formatTemplates[draftPreset] || "";
      }
    }
    updateFormatIndicator();
  }

  function updatePresetPills() {
    if (!formatPresetsEl) return;
    const buttons = formatPresetsEl.querySelectorAll(".preset-pill");
    for (const btn of buttons) {
      const preset = btn.getAttribute("data-preset") || "default";
      btn.textContent = presetLabel(preset);
      btn.classList.toggle("active", preset === draftPreset);
    }
  }

  function toggleFormatPanel(forceOpen) {
    if (!formatPanelEl) return;
    const nextHidden = typeof forceOpen === "boolean" ? !forceOpen : !formatPanelEl.hidden;
    formatPanelEl.hidden = nextHidden;
    if (!nextHidden) {
      syncFormatEditorFromState();
      formatTextarea?.focus();
    }
    updateFormatIndicator();
  }

  function applyStaticStrings() {
    if (todayBtn) todayBtn.textContent = uiStrings.today || "Today";
    if (refreshBtn) refreshBtn.textContent = uiStrings.refresh || "Refresh";
    if (formatBtnLabel) formatBtnLabel.textContent = uiStrings.format || "Format";
    if (settingsBtn) settingsBtn.textContent = uiStrings.openSettings || "LLM Settings";
    if (llmBannerTextEl) {
      llmBannerTextEl.textContent =
        uiStrings.llmNotConfiguredHint ||
        "LLM is not configured yet. Configure an endpoint and API key to generate reports.";
    }
    if (llmBannerBtn) llmBannerBtn.textContent = uiStrings.openSettings || "LLM Settings";
    if (sessionsTitleEl) sessionsTitleEl.textContent = uiStrings.sessionsTitle || "Sessions";
    if (legendReportLabel) legendReportLabel.textContent = uiStrings.legendReport || "Report";
    if (legendSessionsLabel) legendSessionsLabel.textContent = uiStrings.legendSessions || "Sessions";
    if (copyBtn) copyBtn.textContent = uiStrings.copy || "Copy";
    if (modePreviewBtn) modePreviewBtn.textContent = uiStrings.previewMode || "Preview";
    if (modeRawBtn) modeRawBtn.textContent = uiStrings.rawMode || "Raw";
    if (sessionFilterInput) {
      sessionFilterInput.placeholder =
        uiStrings.filterSessionsPlaceholder || "Filter sessions or projects…";
    }
    if (formatTitleEl) formatTitleEl.textContent = uiStrings.formatTitle || "Report Output Format";
    if (formatHintEl) {
      formatHintEl.textContent =
        uiStrings.formatHint ||
        "Choose a preset or write custom Markdown structure / instructions for LLM report generation.";
    }
    if (formatTextarea) {
      formatTextarea.placeholder =
        uiStrings.formatPlaceholder ||
        "e.g. Use sections: ## Highlights, ## By Project, ## Blockers & Next Steps.";
    }
    if (formatResetBtn) formatResetBtn.textContent = uiStrings.resetFormat || "Reset";
    if (formatSaveBtn) formatSaveBtn.textContent = uiStrings.saveFormat || "Save Format";
    if (formatSaveRegenBtn) {
      formatSaveRegenBtn.textContent = uiStrings.saveAndRegenerate || "Save & Regenerate";
    }
    updatePresetPills();

    const weekdays = (uiStrings.weekdays || "Mon,Tue,Wed,Thu,Fri,Sat,Sun").split(",");
    weekdaysEl.replaceChildren();
    const weekHead = document.createElement("span");
    weekHead.className = "weekday-cell week-col";
    weekHead.textContent = uiStrings.weekShort || "W";
    weekdaysEl.appendChild(weekHead);
    for (const day of weekdays) {
      const cell = document.createElement("span");
      cell.className = "weekday-cell";
      cell.textContent = day.trim();
      weekdaysEl.appendChild(cell);
    }

    updateLlmBanner();
    updateGenerateButton();
  }

  function populateDateSelects(year, month) {
    const currentYear = new Date().getFullYear();
    const minYear = Math.min(year - 2, currentYear - 3);
    const maxYear = Math.max(year + 1, currentYear + 1);
    yearSelect.replaceChildren();
    for (let y = minYear; y <= maxYear; y++) {
      const opt = document.createElement("option");
      opt.value = String(y);
      opt.textContent = String(y);
      yearSelect.appendChild(opt);
    }
    yearSelect.value = String(year);

    monthSelect.replaceChildren();
    for (let m = 0; m < 12; m++) {
      const opt = document.createElement("option");
      opt.value = String(m);
      opt.textContent = String(m + 1).padStart(2, "0");
      monthSelect.appendChild(opt);
    }
    monthSelect.value = String(month);
  }

  function renderCalendar() {
    if (!monthState) return;
    populateDateSelects(monthState.year, monthState.month);

    const digestSet = new Set(monthState.digestKeys || []);
    const sessionDaySet = new Set(monthState.sessionDays || []);
    calGridEl.replaceChildren();

    const cells = monthState.cells || [];
    const inMonthKeys = new Set(cells.filter((c) => !c.outside).map((c) => c.key));
    let activeDaysCount = 0;
    let reportCount = monthState.hasMonthDigest ? 1 : 0;
    const countedWeeks = new Set();
    for (const key of inMonthKeys) {
      if (sessionDaySet.has(key)) activeDaysCount++;
      if (digestSet.has(`daily:${key}`)) reportCount++;
    }
    for (const c of cells) {
      if (!c.outside && !countedWeeks.has(c.week)) {
        countedWeeks.add(c.week);
        if (digestSet.has(`weekly:${c.week}`)) reportCount++;
      }
    }
    if (monthStatsEl) {
      monthStatsEl.textContent = fmt(
        uiStrings.monthStats || "{0} reports · {1} active days",
        reportCount,
        activeDaysCount
      );
    }

    for (let row = 0; row < 6; row++) {
      const rowCells = cells.slice(row * 7, row * 7 + 7);
      if (!rowCells.length) continue;
      const weekKey = rowCells[0].week;
      const isWeekActive = focusState?.type === "week" && focusState.key === weekKey;

      const weekBtn = document.createElement("button");
      weekBtn.type = "button";
      weekBtn.className = "cal-week-btn";
      if (isWeekActive) {
        weekBtn.classList.add("active");
      }
      if (digestSet.has(`weekly:${weekKey}`)) {
        weekBtn.classList.add("has-digest");
      }
      weekBtn.textContent = weekKey.split("-")[1] || weekKey;
      weekBtn.title = weekKey;
      weekBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "selectFocus", focusType: "week", focusKey: weekKey });
      });
      calGridEl.appendChild(weekBtn);

      for (const cell of rowCells) {
        const dayBtn = document.createElement("button");
        dayBtn.type = "button";
        dayBtn.className = "cal-day-btn";
        if (cell.outside) dayBtn.classList.add("outside");
        if (cell.key === todayKey) dayBtn.classList.add("today");
        if (isWeekActive) dayBtn.classList.add("in-active-week");
        if (focusState?.type === "day" && focusState.key === cell.key) {
          dayBtn.classList.add("active");
        }

        const num = document.createElement("span");
        num.className = "cal-day-num";
        num.textContent = String(cell.day);
        dayBtn.appendChild(num);

        const dots = document.createElement("span");
        dots.className = "cal-dots";
        if (digestSet.has(`daily:${cell.key}`)) {
          const d = document.createElement("span");
          d.className = "dot digest";
          dots.appendChild(d);
        } else if (sessionDaySet.has(cell.key)) {
          const d = document.createElement("span");
          d.className = "dot session";
          dots.appendChild(d);
        }
        dayBtn.appendChild(dots);

        dayBtn.addEventListener("click", () => {
          vscode.postMessage({ type: "selectFocus", focusType: "day", focusKey: cell.key });
        });
        calGridEl.appendChild(dayBtn);
      }
    }

    monthBtn.replaceChildren();
    const monthLabel = document.createElement("span");
    monthLabel.textContent = `${uiStrings.monthReport || "Monthly Report"} · ${monthState.monthKey}`;
    monthBtn.appendChild(monthLabel);
    if (monthState.hasMonthDigest) {
      const dot = document.createElement("span");
      dot.className = "dot digest";
      monthBtn.appendChild(dot);
    }
    monthBtn.classList.toggle(
      "active",
      focusState?.type === "month" && focusState.key === monthState.monthKey
    );
  }

  function updateGenerateButton() {
    if (!generateBtn) return;
    const hasEntry = Boolean(focusPayload?.entry);
    const isFuture = Boolean(focusPayload?.isFuture);
    const hasSessions = (focusPayload?.sessions?.length || 0) > 0;
    const disabled = generating || isFuture || (!hasSessions && !hasEntry);
    generateBtn.disabled = disabled;
    if (generating) {
      generateBtn.textContent = uiStrings.generating || "Generating…";
    } else if (hasEntry) {
      generateBtn.textContent = uiStrings.regenerate || "Regenerate";
    } else {
      generateBtn.textContent = uiStrings.generate || "Generate Report";
    }
    if (formatSaveRegenBtn) {
      formatSaveRegenBtn.disabled = disabled;
    }
    if (emptyCta) {
      emptyCta.disabled = generating;
      emptyCta.textContent = generating
        ? uiStrings.generating || "Generating…"
        : uiStrings.generate || "Generate Report";
    }
    if (copyBtn) {
      copyBtn.hidden = !hasEntry;
    }
    if (modeToggleEl) {
      modeToggleEl.hidden = !hasEntry;
    }
  }

  function renderSessionList() {
    if (!focusPayload) return;
    const allSessions = focusPayload.sessions || [];
    const q = sessionFilterQuery.trim().toLowerCase();
    const filtered = q
      ? allSessions.filter(
          (s) =>
            (s.title || "").toLowerCase().includes(q) ||
            (s.projectName || "").toLowerCase().includes(q) ||
            (s.provider || "").toLowerCase().includes(q) ||
            (s.archived && (uiStrings.archivedBadge || "Archived").toLowerCase().includes(q))
        )
      : allSessions;

    if (sessionFilterWrap) {
      sessionFilterWrap.hidden = allSessions.length === 0;
    }
    sessionsMetaEl.textContent = q
      ? `${filtered.length}/${allSessions.length}`
      : `${allSessions.length}`;

    sessionListEl.replaceChildren();
    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty-msg muted";
      empty.textContent = uiStrings.noSessions || "No sessions in this period.";
      sessionListEl.appendChild(empty);
      return;
    }

    for (const s of filtered) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = s.archived ? "session-item is-archived" : "session-item";

      const title = document.createElement("div");
      title.className = "session-title";
      title.textContent = s.title || s.id;

      const meta = document.createElement("div");
      meta.className = "session-meta muted";

      const providerPill = document.createElement("span");
      providerPill.className = "session-provider-pill";
      providerPill.textContent = s.provider;

      const metaChildren = [providerPill];
      if (s.archived) {
        const archivedPill = document.createElement("span");
        archivedPill.className = "session-archived-pill";
        archivedPill.textContent = uiStrings.archivedBadge || "Archived";
        metaChildren.push(archivedPill);
      }

      const projectSpan = document.createElement("span");
      projectSpan.className = "session-project";
      projectSpan.textContent = s.projectName;

      const timeSpan = document.createElement("span");
      timeSpan.className = "session-time";
      timeSpan.textContent = s.updatedAtLabel;

      metaChildren.push(projectSpan, timeSpan);
      meta.append(...metaChildren);
      item.append(title, meta);
      item.addEventListener("click", () => {
        vscode.postMessage({ type: "openSession", provider: s.provider, id: s.id });
      });
      sessionListEl.appendChild(item);
    }
  }

  function updateModeButtons() {
    modePreviewBtn?.classList.toggle("active", viewMode === "markdown");
    modeRawBtn?.classList.toggle("active", viewMode === "raw");
  }

  function renderDetailBody() {
    if (!focusPayload) return;
    const { isFuture, entry, entryUpdatedAtLabel, sessions } = focusPayload;

    detailBodyEl.replaceChildren();
    emptyCta = null;

    if (entry && entry.content) {
      const article = document.createElement("article");
      article.className = "report-article";

      const metaStrip = document.createElement("div");
      metaStrip.className = "report-meta-strip";

      if (entryUpdatedAtLabel) {
        const updatedPill = document.createElement("span");
        updatedPill.className = "meta-pill";
        updatedPill.textContent = fmt(uiStrings.updatedAt || "Generated {0}", entryUpdatedAtLabel);
        metaStrip.appendChild(updatedPill);
      }

      const sessionsPill = document.createElement("span");
      sessionsPill.className = "meta-pill";
      sessionsPill.textContent = fmt(uiStrings.sessionsCount || "{0} sessions", sessions.length);
      metaStrip.appendChild(sessionsPill);

      const distinctProjects = new Set(sessions.map((s) => s.projectPath || s.projectName)).size;
      if (distinctProjects > 0) {
        const projectsPill = document.createElement("span");
        projectsPill.className = "meta-pill";
        projectsPill.textContent = fmt(uiStrings.projectsCount || "{0} projects", distinctProjects);
        metaStrip.appendChild(projectsPill);
      }

      const formatPill = document.createElement("span");
      formatPill.className = "meta-pill";
      formatPill.textContent = `${uiStrings.format || "Format"}: ${presetLabel(reportFormat.preset)}`;
      metaStrip.appendChild(formatPill);

      article.appendChild(metaStrip);

      const mdWrap = document.createElement("div");
      mdWrap.className = viewMode === "raw" ? "report-markdown report-raw" : "report-markdown";
      if (window.AgentResumePreviewMarkdown) {
        window.AgentResumePreviewMarkdown.applyFormattedText(mdWrap, entry.content, viewMode);
      } else {
        mdWrap.textContent = entry.content;
      }
      article.appendChild(mdWrap);
      detailBodyEl.appendChild(article);
      return;
    }

    const emptyBox = document.createElement("div");
    emptyBox.className = "report-empty";
    const p = document.createElement("p");
    p.className = "muted";
    p.textContent = isFuture
      ? uiStrings.futurePeriod || "This period is in the future."
      : sessions.length === 0
        ? uiStrings.noSessionsForReport || "No sessions recorded in this period."
        : uiStrings.noReportYet || "No report generated for this period yet.";
    emptyBox.appendChild(p);

    if (!isFuture && sessions.length > 0) {
      const cta = document.createElement("button");
      cta.type = "button";
      cta.className = "btn primary";
      cta.addEventListener("click", () => {
        if (!llmConfigured) {
          vscode.postMessage({ type: "openSettings" });
          return;
        }
        vscode.postMessage({ type: "generateReport" });
      });
      emptyBox.appendChild(cta);
      emptyCta = cta;
    }
    detailBodyEl.appendChild(emptyBox);
  }

  function renderFocus() {
    if (!focusPayload) return;
    const { focus } = focusPayload;
    focusState = focus;
    renderCalendar();

    const kindLabel =
      focus.type === "day"
        ? uiStrings.dailyReport || "Daily Report"
        : focus.type === "week"
          ? uiStrings.weeklyReport || "Weekly Report"
          : uiStrings.monthlyReport || "Monthly Report";
    if (detailBadgeEl) {
      detailBadgeEl.textContent = kindLabel;
    }
    detailTitleEl.textContent = focus.key;

    renderSessionList();
    renderDetailBody();
    updateModeButtons();
    updateGenerateButton();
  }

  function shiftMonth(delta) {
    if (!monthState) return;
    const d = new Date(monthState.year, monthState.month + delta, 1);
    vscode.postMessage({ type: "setView", year: d.getFullYear(), month: d.getMonth() });
  }

  function saveFormat(regenerate) {
    const text = formatTextarea ? formatTextarea.value.trim() : "";
    const preset = draftPreset;
    const customFormat = preset === "custom" ? text : reportFormat.customFormat || "";
    vscode.postMessage({
      type: "saveReportFormat",
      preset,
      customFormat,
      regenerate: Boolean(regenerate)
    });
  }

  prevMonthBtn?.addEventListener("click", () => shiftMonth(-1));
  nextMonthBtn?.addEventListener("click", () => shiftMonth(1));
  yearSelect?.addEventListener("change", () => {
    if (!monthState) return;
    vscode.postMessage({ type: "setView", year: Number(yearSelect.value), month: monthState.month });
  });
  monthSelect?.addEventListener("change", () => {
    if (!monthState) return;
    vscode.postMessage({ type: "setView", year: monthState.year, month: Number(monthSelect.value) });
  });
  todayBtn?.addEventListener("click", () => {
    const now = new Date();
    vscode.postMessage({ type: "setView", year: now.getFullYear(), month: now.getMonth() });
    vscode.postMessage({ type: "selectFocus", focusType: "day", focusKey: todayKey });
  });
  refreshBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });
  settingsBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "openSettings" });
  });
  llmBannerBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "openSettings" });
  });
  formatBtn?.addEventListener("click", () => {
    toggleFormatPanel();
  });
  formatCloseBtn?.addEventListener("click", () => {
    toggleFormatPanel(false);
  });
  formatPresetsEl?.addEventListener("click", (event) => {
    const btn = event.target?.closest?.(".preset-pill");
    if (!btn) return;
    const preset = btn.getAttribute("data-preset") || "default";
    draftPreset = preset;
    updatePresetPills();
    if (formatTextarea) {
      if (preset === "custom") {
        formatTextarea.value = reportFormat.customFormat || formatTextarea.value || "";
      } else {
        formatTextarea.value = formatTemplates[preset] || "";
      }
    }
  });
  formatTextarea?.addEventListener("input", () => {
    if (draftPreset !== "custom") {
      draftPreset = "custom";
      updatePresetPills();
    }
  });
  formatResetBtn?.addEventListener("click", () => {
    draftPreset = "default";
    updatePresetPills();
    if (formatTextarea) {
      formatTextarea.value = formatTemplates.default || "";
    }
    vscode.postMessage({
      type: "saveReportFormat",
      preset: "default",
      customFormat: "",
      regenerate: false
    });
  });
  formatSaveBtn?.addEventListener("click", () => saveFormat(false));
  formatSaveRegenBtn?.addEventListener("click", () => saveFormat(true));

  sessionFilterInput?.addEventListener("input", () => {
    sessionFilterQuery = sessionFilterInput.value || "";
    renderSessionList();
  });

  modePreviewBtn?.addEventListener("click", () => {
    if (viewMode === "markdown") return;
    viewMode = "markdown";
    updateModeButtons();
    renderDetailBody();
  });
  modeRawBtn?.addEventListener("click", () => {
    if (viewMode === "raw") return;
    viewMode = "raw";
    updateModeButtons();
    renderDetailBody();
  });

  monthBtn?.addEventListener("click", () => {
    if (!monthState) return;
    vscode.postMessage({ type: "selectFocus", focusType: "month", focusKey: monthState.monthKey });
  });
  generateBtn?.addEventListener("click", () => {
    vscode.postMessage({ type: "generateReport" });
  });
  copyBtn?.addEventListener("click", () => {
    if (!focusPayload?.entry?.content) return;
    vscode.postMessage({ type: "copyText", text: focusPayload.entry.content });
    const orig = copyBtn.textContent;
    copyBtn.textContent = uiStrings.copied || "Copied";
    setTimeout(() => {
      copyBtn.textContent = uiStrings.copy || orig || "Copy";
    }, 1500);
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "init") {
      uiStrings = msg.uiStrings || {};
      todayKey = msg.todayKey || "";
      llmConfigured = Boolean(msg.llmConfigured);
      generating = Boolean(msg.generating);
      if (msg.formatTemplates && typeof msg.formatTemplates === "object") {
        formatTemplates = msg.formatTemplates;
      }
      if (msg.reportFormat && typeof msg.reportFormat === "object") {
        reportFormat = msg.reportFormat;
      }
      applyStaticStrings();
      syncFormatEditorFromState();
      return;
    }
    if (msg.type === "reportFormatUpdated") {
      if (msg.reportFormat && typeof msg.reportFormat === "object") {
        reportFormat = msg.reportFormat;
      }
      syncFormatEditorFromState();
      if (focusPayload) {
        renderDetailBody();
      }
      if (formatSavedMsgEl) {
        formatSavedMsgEl.textContent = uiStrings.formatSaved || "Format saved";
        formatSavedMsgEl.hidden = false;
        if (formatSavedTimer) clearTimeout(formatSavedTimer);
        formatSavedTimer = setTimeout(() => {
          formatSavedMsgEl.hidden = true;
        }, 2000);
      }
      return;
    }
    if (msg.type === "monthData") {
      monthState = msg.month;
      focusState = msg.focus;
      renderCalendar();
      return;
    }
    if (msg.type === "focusData") {
      focusPayload = msg;
      sessionFilterQuery = "";
      if (sessionFilterInput) sessionFilterInput.value = "";
      hideStatus("error");
      renderFocus();
      return;
    }
    if (msg.type === "generating") {
      generating = Boolean(msg.active);
      if (generating) {
        showStatus("generating", uiStrings.generatingHint || "Generating report with LLM…");
      } else {
        hideStatus("generating");
      }
      updateGenerateButton();
      return;
    }
    if (msg.type === "error") {
      showStatus("error", msg.message || "Error");
    }
  });

  vscode.postMessage({ type: "ready" });
})();
