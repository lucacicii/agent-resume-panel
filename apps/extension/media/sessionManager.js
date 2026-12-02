(function () {
  const vscode = acquireVsCodeApi();

  const ROW_HEIGHT = 64;
  const DEFAULT_PAGE_SIZE = 50;
  let uiStrings = {};
  /** @type {Record<string, string | { light: string, dark: string }>} */
  let providerIcons = {};
  /** @type {{ sessions: Array<{provider:string,id:string,title:string,projectPath:string,projectName:string,updatedAtMs:number,updatedAtLabel:string,subtitle:string,gtdStatus?:string,gtdStatusLabel?:string,archived?:boolean}>, stats: {total:number, withSummary:number, byProvider: Record<string, number>}, gtdStatuses: Array<{status:string,label:string,count?:number}>, untaggedCount: number, filteredTotal: number, hasMore: boolean }} */
  let state = { sessions: [], stats: { total: 0, withSummary: 0, byProvider: {} }, gtdStatuses: [], untaggedCount: 0, filteredTotal: 0, hasMore: false };

  /** @type {Map<string, {provider:string,id:string,archived?:boolean}>} */
  const selected = new Map();
  const enabledProviders = new Set();
  const disabledProviders = new Set();
  let hasInitialized = false;
  let query = "";
  let ageDays = "all";
  let archiveScope = "active";
  /** @type {null | "untagged" | string} */
  let selectedGtdFilter = null;
  let searchDebounceTimer = null;
  let currentPage = 1;
  let pageSize = DEFAULT_PAGE_SIZE;
  let loadingPage = false;
  const searchInput = document.getElementById("search");
  const archiveFilter = document.getElementById("archive-filter");
  const ageFilter = document.getElementById("age-filter");
  const statsEl = document.getElementById("stats");
  const providerFiltersEl = document.getElementById("provider-filters");
  const gtdFiltersEl = document.getElementById("gtd-filters");
  const viewport = document.getElementById("list-viewport");
  const spacer = document.getElementById("list-spacer");
  const rowsEl = document.getElementById("list-rows");
  const paginationInfoEl = document.getElementById("pagination-info");
  const pageSizeLabelEl = document.getElementById("page-size-label");
  const pageSizeSelect = document.getElementById("page-size");
  const pageFirstBtn = document.getElementById("page-first");
  const pagePrevBtn = document.getElementById("page-prev");
  const pageNumbersEl = document.getElementById("page-numbers");
  const pageNextBtn = document.getElementById("page-next");
  const pageLastBtn = document.getElementById("page-last");
  const selectAllEl = document.getElementById("select-all");
  const refreshBtn = document.getElementById("refresh");
  const exportBtn = document.getElementById("export-selected");
  const archiveBtn = document.getElementById("archive-selected");
  const unarchiveBtn = document.getElementById("unarchive-selected");
  const selectFilteredLabel = document.querySelector(".select-all span");
  const colProvider = document.querySelector(".list-header .col-provider");
  const colTitle = document.querySelector(".list-header .col-title");
  const colProject = document.querySelector(".list-header .col-project");
  const colTime = document.querySelector(".list-header .col-time");

  function formatUi(template, ...args) {
    let text = template || "";
    args.forEach((arg, index) => {
      text = text.replaceAll(`{${index}}`, String(arg));
    });
    return text;
  }

  function applyStaticUi() {
    if (searchInput) {
      searchInput.placeholder = uiStrings.searchPlaceholder || searchInput.placeholder;
    }
    if (ageFilter) {
      ageFilter.setAttribute("aria-label", uiStrings.ageFilterLabel || "Age filter");
      const options = {
        all: uiStrings.ageFilterAll || "All ages",
        7: uiStrings.ageFilter7days || "Older than 7 days",
        30: uiStrings.ageFilter30days || "Older than 30 days",
        90: uiStrings.ageFilter90days || "Older than 90 days"
      };
      for (const option of ageFilter.options) {
        if (options[option.value]) {
          option.textContent = options[option.value];
        }
      }
    }
    if (archiveFilter) {
      archiveFilter.setAttribute("aria-label", uiStrings.archiveFilterLabel || "Archive filter");
      const scopeOptions = {
        active: uiStrings.archiveFilterActive || "Active",
        archived: uiStrings.archiveFilterArchived || "Archived",
        all: uiStrings.archiveFilterAll || "All"
      };
      for (const option of archiveFilter.options) {
        if (scopeOptions[option.value]) {
          option.textContent = scopeOptions[option.value];
        }
      }
      archiveFilter.value = archiveScope;
    }
    if (refreshBtn) {
      refreshBtn.textContent = uiStrings.buttonResync || "Resync";
    }
    if (exportBtn) {
      exportBtn.textContent = uiStrings.buttonExport || "Export";
    }
    if (archiveBtn) {
      archiveBtn.textContent = uiStrings.buttonArchive || "Archive";
      archiveBtn.title = uiStrings.archiveAction || archiveBtn.title;
    }
    if (unarchiveBtn) {
      unarchiveBtn.textContent = uiStrings.buttonUnarchive || "Unarchive";
      unarchiveBtn.title = uiStrings.unarchiveAction || unarchiveBtn.title;
    }
    if (selectFilteredLabel) {
      selectFilteredLabel.textContent = uiStrings.selectFiltered || "Select filtered";
    }
    if (colProvider) {
      colProvider.textContent = uiStrings.columnProvider || "Provider";
    }
    if (colTitle) {
      colTitle.textContent = uiStrings.columnTitleSummary || "Title / Summary";
    }
    if (colProject) {
      colProject.textContent = uiStrings.columnProject || "Project";
    }
    if (colTime) {
      colTime.textContent = uiStrings.columnUpdated || "Updated";
    }
    if (pageSizeLabelEl) {
      pageSizeLabelEl.textContent = uiStrings.pageSizeLabel || "Per page";
    }
    if (pageSizeSelect) {
      pageSizeSelect.setAttribute("aria-label", uiStrings.pageSizeLabel || "Per page");
    }
    if (pageFirstBtn) {
      const tip = uiStrings.pageFirst || "First page";
      pageFirstBtn.title = tip;
      pageFirstBtn.setAttribute("aria-label", tip);
    }
    if (pagePrevBtn) {
      const tip = uiStrings.pagePrev || "Previous page";
      pagePrevBtn.title = tip;
      pagePrevBtn.setAttribute("aria-label", tip);
    }
    if (pageNextBtn) {
      const tip = uiStrings.pageNext || "Next page";
      pageNextBtn.title = tip;
      pageNextBtn.setAttribute("aria-label", tip);
    }
    if (pageLastBtn) {
      const tip = uiStrings.pageLast || "Last page";
      pageLastBtn.title = tip;
      pageLastBtn.setAttribute("aria-label", tip);
    }
  }

  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      requestPage(1);
    }, 150);
  });

  if (archiveFilter) {
    archiveFilter.addEventListener("change", () => {
      archiveScope = archiveFilter.value || "active";
      vscode.postMessage({ type: "setArchiveScope", archiveScope });
    });
  }

  ageFilter.addEventListener("change", () => {
    ageDays = ageFilter.value;
    requestPage(1);
  });

  if (pageSizeSelect) {
    pageSizeSelect.addEventListener("change", () => {
      const parsed = Number(pageSizeSelect.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        pageSize = parsed;
        requestPage(1);
      }
    });
  }

  if (pageFirstBtn) {
    pageFirstBtn.addEventListener("click", () => {
      if (currentPage > 1 && !loadingPage) {
        requestPage(1);
      }
    });
  }

  if (pagePrevBtn) {
    pagePrevBtn.addEventListener("click", () => {
      if (currentPage > 1 && !loadingPage) {
        requestPage(currentPage - 1);
      }
    });
  }

  if (pageNextBtn) {
    pageNextBtn.addEventListener("click", () => {
      const totalPages = getTotalPages();
      if (currentPage < totalPages && !loadingPage) {
        requestPage(currentPage + 1);
      }
    });
  }

  if (pageLastBtn) {
    pageLastBtn.addEventListener("click", () => {
      const totalPages = getTotalPages();
      if (currentPage < totalPages && !loadingPage) {
        requestPage(totalPages);
      }
    });
  }

  document.getElementById("refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "resync" });
  });

  if (archiveBtn) {
    archiveBtn.addEventListener("click", () => {
      postArchive();
    });
  }

  if (unarchiveBtn) {
    unarchiveBtn.addEventListener("click", () => {
      postUnarchive();
    });
  }

  document.getElementById("export-selected").addEventListener("click", () => {
    postExport();
  });

  selectAllEl.addEventListener("change", () => {
    const filtered = state.sessions;
    if (selectAllEl.checked) {
      for (const session of filtered) {
        selected.set(sessionKey(session), {
          provider: session.provider,
          id: session.id,
          archived: Boolean(session.archived)
        });
      }
    } else {
      for (const session of filtered) {
        selected.delete(sessionKey(session));
      }
    }
    updateBulkActionState();
    renderRows();
  });

  viewport.addEventListener("scroll", () => {
    renderRows();
  });

  function getTotalPages() {
    return Math.max(1, Math.ceil((state.filteredTotal || 0) / pageSize));
  }

  function requestPage(page) {
    const targetPage = Math.max(1, Math.floor(page || 1));
    currentPage = targetPage;
    loadingPage = true;
    renderPagination();
    vscode.postMessage({
      type: "queryPage",
      offset: (targetPage - 1) * pageSize,
      limit: pageSize,
      search: query,
      ageDays,
      archiveScope,
      providers: Array.from(enabledProviders),
      gtdFilter: selectedGtdFilter
    });
  }

  window.addEventListener("message", (event) => {
    const message = event.data;
    if (message.type === "init") {
      const prevPage = hasInitialized ? currentPage : 1;
      uiStrings = message.uiStrings || {};
      providerIcons = message.providerIcons || {};
      if (message.archiveScope) {
        archiveScope = message.archiveScope;
      }
      if (typeof message.pageSize === "number" && message.pageSize > 0) {
        pageSize = message.pageSize;
        if (pageSizeSelect) {
          pageSizeSelect.value = String(pageSize);
        }
      }
      currentPage = typeof message.page === "number" && message.page > 0 ? message.page : 1;
      applyStaticUi();
      const incoming = message.sessions || [];
      const stats = message.stats || { total: 0, withSummary: 0, byProvider: {} };
      state.sessions = incoming;
      state.stats = stats;
      state.gtdStatuses = message.gtdStatuses || [];
      state.untaggedCount =
        typeof message.untaggedCount === "number"
          ? message.untaggedCount
          : incoming.filter((session) => !session.gtdStatus).length;
      state.filteredTotal = typeof message.filteredTotal === "number" ? message.filteredTotal : incoming.length;
      state.hasMore = Boolean(message.hasMore);
      loadingPage = false;

      const availableProviders = Object.keys(state.stats.byProvider || {});
      enabledProviders.clear();
      if (!hasInitialized) {
        disabledProviders.clear();
        for (const provider of availableProviders) {
          enabledProviders.add(provider);
        }
        selectedGtdFilter = null;
      } else {
        for (const provider of availableProviders) {
          if (!disabledProviders.has(provider)) {
            enabledProviders.add(provider);
          }
        }
      }

      const hasActiveFilter =
        hasInitialized &&
        (Boolean(query.trim()) ||
          ageDays !== "all" ||
          selectedGtdFilter !== null ||
          availableProviders.some((provider) => !enabledProviders.has(provider)));

      hasInitialized = true;
      selected.clear();
      selectAllEl.checked = false;
      viewport.scrollTop = 0;
      updateBulkActionState();
      renderProviderFilters();
      renderGtdFilters();
      if (hasActiveFilter || prevPage > 1) {
        requestPage(prevPage);
      } else {
        render();
      }
      return;
    }

    if (message.type === "pageResult") {
      loadingPage = false;
      const next = message.sessions || [];
      state.sessions = next;
      state.filteredTotal = typeof message.total === "number" ? message.total : state.sessions.length;
      state.hasMore = Boolean(message.hasMore);
      if (typeof message.pageSize === "number" && message.pageSize > 0) {
        pageSize = message.pageSize;
        if (pageSizeSelect) {
          pageSizeSelect.value = String(pageSize);
        }
      }
      if (typeof message.page === "number" && message.page > 0) {
        currentPage = message.page;
      } else {
        currentPage = Math.min(currentPage, getTotalPages());
      }
      viewport.scrollTop = 0;
      updateBulkActionState();
      render();
      return;
    }

    if (message.type === "archiveDone" || message.type === "removeDone") {
      if (message.sessions) {
        state.sessions = message.sessions;
        state.stats = message.stats || state.stats;
      }
      selected.clear();
      selectAllEl.checked = false;
      updateBulkActionState();
      render();
    }
  });

  vscode.postMessage({ type: "ready" });

  function postArchive() {
    const items = getSelectedSessions().filter((session) => !session.archived);
    if (!items.length) {
      return;
    }
    vscode.postMessage({
      type: "archive",
      items: items.map((session) => ({ provider: session.provider, id: session.id }))
    });
  }

  function postUnarchive() {
    const items = getSelectedSessions().filter((session) => Boolean(session.archived));
    if (!items.length) {
      return;
    }
    vscode.postMessage({
      type: "unarchive",
      items: items.map((session) => ({ provider: session.provider, id: session.id }))
    });
  }

  function postExport() {
    const selectedItems = getSelectedSessions();
    const items =
      selectedItems.length > 0
        ? selectedItems
        : state.sessions;
    vscode.postMessage({
      type: "export",
      items: items.map((session) => ({ provider: session.provider, id: session.id }))
    });
  }

  function getSelectedSessions() {
    return Array.from(selected.values());
  }

  function sessionKey(session) {
    return `${session.provider}:${session.id}`;
  }

  function updateBulkActionState() {
    const selectedItems = getSelectedSessions();
    const hasActiveSelected = selectedItems.some((session) => !session.archived);
    const hasArchivedSelected = selectedItems.some((session) => Boolean(session.archived));

    if (archiveBtn) {
      archiveBtn.classList.toggle("hidden", archiveScope === "archived");
      archiveBtn.disabled = !hasActiveSelected;
    }
    if (unarchiveBtn) {
      unarchiveBtn.classList.toggle("hidden", archiveScope === "active");
      unarchiveBtn.disabled = !hasArchivedSelected;
    }
    if (selectAllEl) {
      selectAllEl.checked =
        state.sessions.length > 0 && state.sessions.every((session) => selected.has(sessionKey(session)));
    }
  }

  function appendProviderIcon(container, provider) {
    const entry = providerIcons[provider];
    if (!entry) {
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


  function renderGtdFilters() {
    if (!gtdFiltersEl) {
      return;
    }

    gtdFiltersEl.innerHTML = "";
    gtdFiltersEl.setAttribute("aria-label", uiStrings.gtdFilterLabel || "GTD filter");

    gtdFiltersEl.appendChild(
      createGtdFilterButton(
        uiStrings.gtdFilterAll || "All GTD",
        state.stats.total || state.sessions.length,
        null,
        selectedGtdFilter === null
      )
    );
    gtdFiltersEl.appendChild(
      createGtdFilterButton(
        uiStrings.gtdFilterUntagged || "Untagged",
        state.untaggedCount,
        "untagged",
        selectedGtdFilter === "untagged"
      )
    );

    for (const entry of state.gtdStatuses) {
      const count =
        typeof entry.count === "number"
          ? entry.count
          : state.sessions.filter((session) => session.gtdStatus === entry.status).length;
      gtdFiltersEl.appendChild(
        createGtdFilterButton(entry.label, count, entry.status, selectedGtdFilter === entry.status)
      );
    }
  }

  function createGtdFilterButton(label, count, filterValue, active) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "gtd-filter" + (active ? " active" : "");
    button.textContent = `${label} (${count})`;
    button.addEventListener("click", () => {
      selectedGtdFilter = filterValue;
      renderGtdFilters();
      requestPage(1);
    });
    return button;
  }

  function renderProviderFilters() {
    providerFiltersEl.innerHTML = "";
    const providers = Object.keys(state.stats.byProvider || {}).sort();
    for (const provider of providers) {
      const checked = enabledProviders.has(provider);
      const label = document.createElement("label");
      label.className = "provider-pill" + (checked ? " active" : "");

      const input = document.createElement("input");
      input.type = "checkbox";
      input.className = "sr-only";
      input.checked = checked;
      input.addEventListener("change", () => {
        if (input.checked) {
          enabledProviders.add(provider);
          disabledProviders.delete(provider);
        } else {
          enabledProviders.delete(provider);
          disabledProviders.add(provider);
        }
        label.classList.toggle("active", input.checked);
        requestPage(1);
      });

      label.appendChild(input);
      appendProviderIcon(label, provider);

      const name = document.createElement("span");
      name.textContent = provider;
      label.appendChild(name);

      const count = document.createElement("span");
      count.className = "pill-count";
      count.textContent = String(state.stats.byProvider[provider]);
      label.appendChild(count);

      providerFiltersEl.appendChild(label);
    }
  }

  function buildPageNumbers(current, total) {
    if (total <= 7) {
      return Array.from({ length: total }, (_, idx) => idx + 1);
    }
    const pages = [1];
    const start = Math.max(2, current - 1);
    const end = Math.min(total - 1, current + 1);
    if (start > 2) {
      pages.push("...");
    }
    for (let p = start; p <= end; p++) {
      pages.push(p);
    }
    if (end < total - 1) {
      pages.push("...");
    }
    pages.push(total);
    return pages;
  }

  function renderPagination() {
    const total = state.filteredTotal || 0;
    const totalPages = getTotalPages();
    const safePage = Math.min(Math.max(1, currentPage), totalPages);
    currentPage = safePage;

    if (paginationInfoEl) {
      paginationInfoEl.textContent = formatUi(
        uiStrings.pageInfo || "Page {0} of {1} · {2} items",
        safePage,
        totalPages,
        total
      );
    }
    if (pageFirstBtn) {
      pageFirstBtn.disabled = loadingPage || safePage <= 1;
    }
    if (pagePrevBtn) {
      pagePrevBtn.disabled = loadingPage || safePage <= 1;
    }
    if (pageNextBtn) {
      pageNextBtn.disabled = loadingPage || safePage >= totalPages;
    }
    if (pageLastBtn) {
      pageLastBtn.disabled = loadingPage || safePage >= totalPages;
    }
    if (pageNumbersEl) {
      pageNumbersEl.innerHTML = "";
      for (const token of buildPageNumbers(safePage, totalPages)) {
        if (token === "...") {
          const ellipsis = document.createElement("span");
          ellipsis.className = "page-ellipsis";
          ellipsis.textContent = "…";
          pageNumbersEl.appendChild(ellipsis);
          continue;
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "page-btn" + (token === safePage ? " active" : "");
        btn.textContent = String(token);
        btn.disabled = loadingPage;
        if (token === safePage) {
          btn.setAttribute("aria-current", "page");
        } else {
          btn.addEventListener("click", () => {
            requestPage(token);
          });
        }
        pageNumbersEl.appendChild(btn);
      }
    }
  }

  function render() {
    const filtered = state.sessions;
    const summaryCount = state.stats.withSummary ?? 0;
    const shownCount = state.filteredTotal;
    statsEl.textContent = formatUi(
      uiStrings.stats || "Showing {0} of {1} catalog sessions · {2} with LLM summary",
      shownCount,
      state.stats.total,
      summaryCount
    );
    spacer.style.height = `${Math.max(filtered.length, 1) * ROW_HEIGHT}px`;
    renderRows();
    renderPagination();
  }

  function renderRows() {
    const filtered = state.sessions;
    rowsEl.innerHTML = "";

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = uiStrings.emptyNoMatch || "No sessions match the current filters.";
      rowsEl.appendChild(empty);
      return;
    }

    const scrollTop = viewport.scrollTop;
    const viewHeight = viewport.clientHeight;
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 5);
    const visibleCount = Math.ceil(viewHeight / ROW_HEIGHT) + 10;
    const end = Math.min(filtered.length, start + visibleCount);

    rowsEl.style.transform = `translateY(${start * ROW_HEIGHT}px)`;

    for (let index = start; index < end; index++) {
      const session = filtered[index];
      const key = sessionKey(session);
      const isSelected = selected.has(key);

      const row = document.createElement("div");
      row.className = "row" + (isSelected ? " selected" : "");

      const top = document.createElement("div");
      top.className = "row-top";

      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = isSelected;
      check.addEventListener("change", () => {
        if (check.checked) {
          selected.set(key, {
            provider: session.provider,
            id: session.id,
            archived: Boolean(session.archived)
          });
        } else {
          selected.delete(key);
        }
        row.classList.toggle("selected", check.checked);
        updateBulkActionState();
      });

      const badgeCol = document.createElement("div");
      badgeCol.className = "badge-col";

      const badge = document.createElement("span");
      badge.className = "badge";
      appendProviderIcon(badge, session.provider);
      const badgeText = document.createElement("span");
      badgeText.className = "badge-text";
      badgeText.textContent = session.provider;
      badge.appendChild(badgeText);
      badgeCol.appendChild(badge);

      if (session.gtdStatusLabel) {
        const gtdBadge = document.createElement("span");
        gtdBadge.className = "gtd-badge";
        gtdBadge.textContent = session.gtdStatusLabel;
        gtdBadge.title = session.gtdStatusLabel;
        badgeCol.appendChild(gtdBadge);
      }

      if (session.archived) {
        const archivedBadge = document.createElement("span");
        archivedBadge.className = "gtd-badge archived-badge";
        archivedBadge.textContent = uiStrings.archivedBadge || "Archived";
        archivedBadge.title = uiStrings.archivedBadge || "Archived";
        badgeCol.appendChild(archivedBadge);
      }

      const titleCol = document.createElement("div");
      titleCol.className = "title-col";

      const title = document.createElement("div");
      title.className = "title";
      title.textContent = session.title;
      title.title = session.title;
      titleCol.appendChild(title);

      const subtitle = document.createElement("div");
      subtitle.className = "subtitle";
      subtitle.textContent = session.subtitle;
      subtitle.title = session.subtitle;
      titleCol.appendChild(subtitle);

      const project = document.createElement("span");
      project.className = "project";
      project.textContent = session.projectName;
      project.title = session.projectPath;

      const time = document.createElement("span");
      time.className = "time";
      time.textContent = session.updatedAtLabel;

      top.appendChild(check);
      top.appendChild(badgeCol);
      top.appendChild(titleCol);
      top.appendChild(project);
      top.appendChild(time);
      row.appendChild(top);

      rowsEl.appendChild(row);
    }
  }
})();