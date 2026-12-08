(function () {
  "use strict";

  const vscode = acquireVsCodeApi();

  const prevMonthBtn = document.getElementById("prev-month");
  const nextMonthBtn = document.getElementById("next-month");
  const yearSelect = document.getElementById("year-select");
  const monthSelect = document.getElementById("month-select");
  const todayBtn = document.getElementById("today-btn");
  const refreshBtn = document.getElementById("refresh-btn");
  const statusEl = document.getElementById("status");
  const weekdaysEl = document.getElementById("weekdays");
  const calGridEl = document.getElementById("cal-grid");
  const monthBtn = document.getElementById("month-btn");
  const legendEl = document.getElementById("legend");
  const sessionsTitleEl = document.getElementById("sessions-title");
  const sessionsMetaEl = document.getElementById("sessions-meta");
  const sessionListEl = document.getElementById("session-list");
  const detailTitleEl = document.getElementById("detail-title");
  const detailBodyEl = document.getElementById("detail-body");
  const generateBtn = document.getElementById("generate-btn");
  const copyBtn = document.getElementById("copy-btn");

  let uiStrings = {};
  let todayKey = "";
  let monthState = null;
  let focusState = null;
  let focusPayload = null;
  let generating = false;
  let emptyCta = null;
  let statusKind = null;

  // The status line shows either the generating hint or an error. hideStatus only clears the kind it
  // is asked for, so an error survives the "generating: false" message the host posts right after it.
  function showStatus(kind, text) {
    statusKind = kind;
    statusEl.hidden = false;
    statusEl.textContent = text;
  }

  function hideStatus(kind) {
    if (statusKind !== kind) return;
    statusKind = null;
    statusEl.hidden = true;
  }

  function applyStaticStrings() {
    if (todayBtn) todayBtn.textContent = uiStrings.today || "Today";
    if (refreshBtn) refreshBtn.textContent = uiStrings.refresh || "Refresh";
    if (sessionsTitleEl) sessionsTitleEl.textContent = uiStrings.sessionsTitle || "Sessions";
    if (legendEl) legendEl.textContent = uiStrings.legend || "● Report  ○ Sessions";
    if (copyBtn) copyBtn.textContent = uiStrings.copy || "Copy";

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
    for (let row = 0; row < 6; row++) {
      const rowCells = cells.slice(row * 7, row * 7 + 7);
      if (!rowCells.length) continue;
      const weekKey = rowCells[0].week;

      const weekBtn = document.createElement("button");
      weekBtn.type = "button";
      weekBtn.className = "cal-week-btn";
      if (focusState?.type === "week" && focusState.key === weekKey) {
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

    monthBtn.textContent = `${uiStrings.monthReport || "Monthly Report"}: ${monthState.monthKey}${monthState.hasMonthDigest ? " ●" : ""}`;
    monthBtn.classList.toggle("active", focusState?.type === "month" && focusState.key === monthState.monthKey);
  }

  function updateGenerateButton() {
    if (!generateBtn) return;
    const hasEntry = Boolean(focusPayload?.entry);
    const isFuture = Boolean(focusPayload?.isFuture);
    const hasSessions = (focusPayload?.sessions?.length || 0) > 0;
    generateBtn.disabled = generating || isFuture || (!hasSessions && !hasEntry);
    if (generating) {
      generateBtn.textContent = uiStrings.generating || "Generating…";
    } else if (hasEntry) {
      generateBtn.textContent = uiStrings.regenerate || "Regenerate";
    } else {
      generateBtn.textContent = uiStrings.generate || "Generate Report";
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
  }

  function renderFocus() {
    if (!focusPayload) return;
    const { focus, isFuture, entry, sessions } = focusPayload;
    focusState = focus;
    renderCalendar();

    const kindLabel =
      focus.type === "day"
        ? uiStrings.dailyReport || "Daily Report"
        : focus.type === "week"
          ? uiStrings.weeklyReport || "Weekly Report"
          : uiStrings.monthlyReport || "Monthly Report";
    detailTitleEl.textContent = `${kindLabel} · ${focus.key}`;
    sessionsMetaEl.textContent = `${sessions.length}`;

    sessionListEl.replaceChildren();
    if (!sessions.length) {
      const empty = document.createElement("div");
      empty.className = "empty-msg muted";
      empty.textContent = uiStrings.noSessions || "No sessions in this period.";
      sessionListEl.appendChild(empty);
    } else {
      for (const s of sessions) {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "session-item";
        const title = document.createElement("div");
        title.className = "session-title";
        title.textContent = s.title || s.id;
        const meta = document.createElement("div");
        meta.className = "session-meta muted";
        meta.textContent = `${s.projectName} · ${s.provider} · ${s.updatedAtLabel}`;
        item.append(title, meta);
        item.addEventListener("click", () => {
          vscode.postMessage({ type: "openSession", provider: s.provider, id: s.id });
        });
        sessionListEl.appendChild(item);
      }
    }

    detailBodyEl.replaceChildren();
    detailBodyEl.classList.remove("markdown-body");
    emptyCta = null;
    if (entry && entry.content) {
      const mdWrap = document.createElement("div");
      if (window.AgentResumePreviewMarkdown) {
        window.AgentResumePreviewMarkdown.applyFormattedText(mdWrap, entry.content, "markdown");
      } else {
        mdWrap.textContent = entry.content;
      }
      detailBodyEl.appendChild(mdWrap);
    } else {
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
          vscode.postMessage({ type: "generateReport" });
        });
        emptyBox.appendChild(cta);
        emptyCta = cta;
      }
      detailBodyEl.appendChild(emptyBox);
    }

    updateGenerateButton();
  }

  function shiftMonth(delta) {
    if (!monthState) return;
    const d = new Date(monthState.year, monthState.month + delta, 1);
    vscode.postMessage({ type: "setView", year: d.getFullYear(), month: d.getMonth() });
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
      generating = Boolean(msg.generating);
      applyStaticStrings();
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
