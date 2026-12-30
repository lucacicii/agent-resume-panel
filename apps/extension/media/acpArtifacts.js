(function (root) {
  "use strict";

  function createScopedDocument(rawDocument, scopeRoot, classTarget) {
    if (!scopeRoot || scopeRoot === rawDocument) {
      return rawDocument;
    }
    const eventTarget = scopeRoot;
    return new Proxy(rawDocument, {
      get(target, prop) {
        if (prop === "getElementById") {
          return (id) =>
            typeof scopeRoot.getElementById === "function"
              ? scopeRoot.getElementById(id)
              : scopeRoot.querySelector?.(`#${id}`) || null;
        }
        if (prop === "body") {
          return classTarget || target.body;
        }
        if (prop === "addEventListener") {
          return (type, fn, opts) => eventTarget.addEventListener(type, fn, opts);
        }
        if (prop === "removeEventListener") {
          return (type, fn, opts) => eventTarget.removeEventListener(type, fn, opts);
        }
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
  }

  function createAcpArtifactsView(options) {
  const rawDocument =
    options?.ownerDocument ||
    (options?.root && typeof options.root.createElement === "function" ? options.root : undefined) ||
    root.document ||
    (typeof document !== "undefined" ? document : undefined);
  const scopeRoot = options?.root || rawDocument;
  const classTarget = options?.classTarget || scopeRoot?.body || null;
  const document =
    scopeRoot && rawDocument
      ? createScopedDocument(rawDocument, scopeRoot, classTarget)
      : undefined;

  const ALLOWED_CHART_TYPES = new Set([
    "bar",
    "bubble",
    "doughnut",
    "line",
    "pie",
    "polarArea",
    "radar",
    "scatter"
  ]);
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  let uiStrings = {};
  let mermaidInitializedTheme = null;
  let renderSeq = 0;
  let artifactSeq = 0;
  let sessionArtifacts = [];
  let activeDrawerArtifactId = null;
  let onDrawerOpenHook = null;
  let drawerMode = "preview";
  let drawerPanzoom = null;
  let drawerWheelHandler = null;
  let drawerChartInstance = null;
  let drawerBound = false;
  let themeObserverStarted = false;
  let currentCopyHelper = null;
  let currentPostMessage = null;

  const inlineChartInstances = new WeakMap();
  const SVG_CACHE_MAX = 100;
  const svgRenderCache = new Map();

  function svgCacheKey(type, code) {
    return `${isLightTheme() ? "light" : "dark"}:${type}:${code}`;
  }

  function setSvgCache(key, serialized) {
    if (svgRenderCache.size >= SVG_CACHE_MAX && !svgRenderCache.has(key)) {
      const oldestKey = svgRenderCache.keys().next().value;
      if (oldestKey !== undefined) {
        svgRenderCache.delete(oldestKey);
      }
    }
    svgRenderCache.set(key, serialized);
  }

  function detectArtifactType(lang, code) {
    const normalizedLang = String(lang || "").trim().toLowerCase();
    const trimmed = String(code || "").trim();
    if (!trimmed) {
      return null;
    }
    if (normalizedLang === "mermaid") {
      return "mermaid";
    }
    if (normalizedLang === "svg") {
      return "svg";
    }
    if (
      (normalizedLang === "xml" || normalizedLang === "html") &&
      /^<svg\b[\s\S]*<\/svg>\s*$/i.test(trimmed)
    ) {
      return "svg";
    }
    if (normalizedLang === "chart" || normalizedLang === "chartjs") {
      return "chart";
    }
    if (normalizedLang === "markdown" || normalizedLang === "md") {
      return "markdown";
    }
    if (normalizedLang === "csv" || normalizedLang === "tsv") {
      return "table";
    }
    return null;
  }

  function parseDelimitedTable(rawText, delimiter) {
    const delim = delimiter === "\t" ? "\t" : ",";
    const text = String(rawText || "");
    if (!text.trim()) {
      return { headers: [], rows: [], alignments: [] };
    }
    const parsedRows = [];
    let row = [];
    let field = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
        continue;
      }
      if (ch === '"' && field.length === 0) {
        inQuotes = true;
      } else if (ch === delim) {
        row.push(field.trim());
        field = "";
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && text[i + 1] === "\n") {
          i += 1;
        }
        row.push(field.trim());
        if (row.some((cell) => cell.length > 0)) {
          parsedRows.push(row);
        }
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) {
      parsedRows.push(row);
    }

    if (parsedRows.length === 0) {
      return { headers: [], rows: [], alignments: [] };
    }
    const headers = parsedRows[0];
    const colCount = headers.length;
    const rows = parsedRows.slice(1).map((r) => {
      const normalized = r.slice(0, colCount);
      while (normalized.length < colCount) {
        normalized.push("");
      }
      return normalized;
    });
    return { headers, rows, alignments: [] };
  }

  function extractCellAlignment(cellEl) {
    if (!cellEl) return "";
    const alignAttr = String(cellEl.getAttribute?.("align") || cellEl.style?.textAlign || "")
      .trim()
      .toLowerCase();
    if (alignAttr === "left" || alignAttr === "center" || alignAttr === "right") {
      return alignAttr;
    }
    return "";
  }

  function extractTableFromElement(tableEl) {
    if (!tableEl || typeof tableEl.querySelectorAll !== "function") {
      return { headers: [], rows: [], alignments: [] };
    }
    const theadRows = [...tableEl.querySelectorAll("thead tr")];
    const tbodyRows = [...tableEl.querySelectorAll("tbody tr")];
    let headerRowEl = theadRows[0] || null;
    let bodyRowEls = tbodyRows;

    if (!headerRowEl) {
      const allRows = [...tableEl.querySelectorAll("tr")];
      headerRowEl = allRows[0] || null;
      bodyRowEls = allRows.slice(1);
    }
    if (!headerRowEl) {
      return { headers: [], rows: [], alignments: [] };
    }
    const headerCells = [...headerRowEl.querySelectorAll("th, td")];
    if (headerCells.length === 0) {
      return { headers: [], rows: [], alignments: [] };
    }
    const headers = headerCells.map((c) => (c.textContent || "").trim());
    const alignments = headerCells.map((c) => extractCellAlignment(c));
    const colCount = headers.length;
    const rows = bodyRowEls.map((tr) => {
      const cells = [...tr.querySelectorAll("td, th")].map((c) => (c.textContent || "").trim());
      while (cells.length < colCount) {
        cells.push("");
      }
      return cells.slice(0, colCount);
    });
    return { headers, rows, alignments };
  }

  function escapeCsvCell(value) {
    const str = String(value ?? "");
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  function serializeTableToCsv(headers, rows) {
    const all = [headers || [], ...(rows || [])];
    return all.map((r) => r.map(escapeCsvCell).join(",")).join("\n");
  }

  function escapeMarkdownCell(value) {
    return String(value ?? "")
      .replace(/\|/g, "\\|")
      .replace(/\r?\n/g, "<br>");
  }

  function serializeTableToMarkdown(headers, rows, alignments) {
    const hdrs = Array.isArray(headers) ? headers : [];
    if (hdrs.length === 0) {
      return "";
    }
    const aligns = Array.isArray(alignments) ? alignments : [];
    const headerLine = `| ${hdrs.map(escapeMarkdownCell).join(" | ")} |`;
    const sepLine = `| ${hdrs
      .map((_, i) => {
        const a = aligns[i] || "";
        if (a === "center") return ":---:";
        if (a === "right") return "---:";
        if (a === "left") return ":---";
        return "---";
      })
      .join(" | ")} |`;
    const bodyLines = (rows || []).map((r) => {
      const padded = hdrs.map((_, i) => escapeMarkdownCell(r[i] ?? ""));
      return `| ${padded.join(" | ")} |`;
    });
    return [headerLine, sepLine, ...bodyLines].join("\n");
  }

  function buildTableElement(tableData) {
    const wrap = document.createElement("div");
    wrap.className = "artifact-table-wrap";
    const table = document.createElement("table");
    table.className = "artifact-table";

    const thead = document.createElement("thead");
    const headTr = document.createElement("tr");
    const aligns = tableData.alignments || [];
    tableData.headers.forEach((h, i) => {
      const th = document.createElement("th");
      th.textContent = h;
      if (aligns[i]) {
        th.setAttribute("align", aligns[i]);
      }
      headTr.appendChild(th);
    });
    thead.appendChild(headTr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const r of tableData.rows) {
      const tr = document.createElement("tr");
      tableData.headers.forEach((_, i) => {
        const td = document.createElement("td");
        td.textContent = r[i] ?? "";
        if (aligns[i]) {
          td.setAttribute("align", aligns[i]);
        }
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function extractArtifactTitle(type, code, strings, meta) {
    const text = String(code || "");
    if (type === "svg") {
      const m = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (m && m[1].trim()) {
        return m[1].trim().slice(0, 60);
      }
      return strings?.artifactSvg || uiStrings.artifactSvg || "SVG Graphic";
    }
    if (type === "mermaid") {
      const titleMatch =
        text.match(/^\s*accTitle\s*:\s*(.+)$/m) ||
        text.match(/^\s*title\s+(.+)$/m);
      if (titleMatch && titleMatch[1].trim()) {
        return titleMatch[1].trim().slice(0, 60);
      }
      const firstLine = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("%%"));
      if (firstLine) {
        const keyword = firstLine.split(/[\s(]/)[0];
        if (keyword && keyword.length <= 24) {
          return `${strings?.artifactMermaid || uiStrings.artifactMermaid || "Mermaid"} · ${keyword}`;
        }
      }
      return strings?.artifactMermaid || uiStrings.artifactMermaid || "Mermaid Diagram";
    }
    if (type === "chart") {
      const parsed = parseAndSanitizeChartConfig(text);
      const chartTitle = parsed?.ok ? parsed.config?.options?.plugins?.title?.text : undefined;
      if (typeof chartTitle === "string" && chartTitle.trim()) {
        return chartTitle.trim().slice(0, 60);
      }
      if (Array.isArray(chartTitle) && chartTitle.length) {
        return String(chartTitle[0]).trim().slice(0, 60);
      }
      return strings?.artifactChart || uiStrings.artifactChart || "Chart";
    }
    if (type === "markdown") {
      const headingMatch = text.match(/^\s*#{1,6}\s+(.+?)\s*#*$/m);
      if (headingMatch && headingMatch[1].trim()) {
        return headingMatch[1].trim().slice(0, 60);
      }
      return strings?.artifactMarkdown || uiStrings.artifactMarkdown || "Markdown";
    }
    if (type === "table") {
      const headers = meta?.headers || [];
      const nonEmptyHeaders = headers.filter((h) => String(h || "").trim().length > 0);
      if (nonEmptyHeaders.length > 0) {
        return nonEmptyHeaders.slice(0, 3).join(" · ").slice(0, 52);
      }
      return strings?.artifactTable || uiStrings.artifactTable || "Table";
    }
    return "Artifact";
  }

  function sanitizePlainValue(value, depth) {
    if (depth > 12) {
      return undefined;
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return value;
    }
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        const clean = sanitizePlainValue(item, depth + 1);
        if (clean !== undefined) {
          out.push(clean);
        }
      }
      return out;
    }
    if (typeof value === "object") {
      const out = Object.create(null);
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) {
          continue;
        }
        const clean = sanitizePlainValue(value[key], depth + 1);
        if (clean !== undefined) {
          out[key] = clean;
        }
      }
      return Object.assign({}, out);
    }
    return undefined;
  }

  function parseAndSanitizeChartConfig(rawCode) {
    let parsed;
    try {
      parsed = JSON.parse(String(rawCode || ""));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Invalid JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Chart config must be a JSON object" };
    }
    const clean = sanitizePlainValue(parsed, 0);
    if (!clean || typeof clean.type !== "string" || !ALLOWED_CHART_TYPES.has(clean.type)) {
      return {
        ok: false,
        error: `Unsupported or missing chart type (${String(clean?.type || "none")})`
      };
    }
    if (!clean.data || typeof clean.data !== "object") {
      return { ok: false, error: "Chart config is missing 'data' object" };
    }
    return { ok: true, config: clean };
  }

  function isLightTheme() {
    if (typeof document === "undefined" || !document.body) {
      return false;
    }
    return (
      document.body.classList.contains("vscode-light") ||
      document.body.classList.contains("vscode-high-contrast-light")
    );
  }

  function badgeLabel(type, lang) {
    if (type === "mermaid") return "MERMAID";
    if (type === "svg") return "SVG";
    if (type === "chart") return "CHART";
    if (type === "markdown") return "MARKDOWN";
    if (type === "table") {
      const normalized = String(lang || "").trim().toLowerCase();
      if (normalized === "tsv") return "TSV";
      if (normalized === "csv") return "CSV";
      return "TABLE";
    }
    return "ARTIFACT";
  }

  function ensureMermaidInitialized() {
    if (typeof mermaid === "undefined") {
      return false;
    }
    const desiredTheme = isLightTheme() ? "default" : "dark";
    if (mermaidInitializedTheme !== desiredTheme) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: desiredTheme,
        flowchart: { htmlLabels: false }
      });
      mermaidInitializedTheme = desiredTheme;
    }
    return true;
  }

  function cleanupStrayMermaidNode(id) {
    if (typeof document === "undefined") {
      return;
    }
    const stray = document.getElementById(`d${id}`) || document.getElementById(id);
    if (stray && stray.parentElement === document.body) {
      stray.remove();
    }
  }

  function parseCleanSvgElement(rawSvg) {
    if (typeof DOMPurify === "undefined" || typeof DOMParser === "undefined") {
      return null;
    }
    const cleanSvg = DOMPurify.sanitize(String(rawSvg || ""), {
      USE_PROFILES: { svg: true, svgFilters: true }
    });
    if (!cleanSvg || !cleanSvg.trim()) {
      return null;
    }
    const doc = new DOMParser().parseFromString(cleanSvg, "image/svg+xml");
    if (doc.querySelector("parsererror")) {
      return null;
    }
    const svgEl = doc.documentElement;
    if (!svgEl || svgEl.tagName.toLowerCase() !== "svg") {
      return null;
    }
    if (!svgEl.getAttribute("viewBox")) {
      const w = parseFloat(svgEl.getAttribute("width") || "");
      const h = parseFloat(svgEl.getAttribute("height") || "");
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        svgEl.setAttribute("viewBox", `0 0 ${w} ${h}`);
      }
    }
    return {
      element: document.importNode(svgEl, true),
      serialized: cleanSvg
    };
  }

  function applyChartThemeDefaults(config) {
    const style =
      typeof getComputedStyle === "function" && document.body
        ? getComputedStyle(document.body)
        : null;
    const fg = style?.getPropertyValue("--vscode-foreground")?.trim() || "#cccccc";
    const border = style?.getPropertyValue("--vscode-panel-border")?.trim() || "rgba(128,128,128,0.25)";

    const next = Object.assign({}, config);
    const options = Object.assign({}, next.options);
    options.responsive = true;
    options.maintainAspectRatio = false;

    const plugins = Object.assign({}, options.plugins);
    const legend = Object.assign({}, plugins.legend);
    legend.labels = Object.assign({ color: fg }, legend.labels);
    plugins.legend = legend;

    if (plugins.title) {
      plugins.title = Object.assign({ color: fg }, plugins.title);
    }
    options.plugins = plugins;

    if (next.type !== "pie" && next.type !== "doughnut" && next.type !== "polarArea" && next.type !== "radar") {
      const scales = Object.assign({}, options.scales);
      scales.x = Object.assign({}, scales.x, {
        ticks: Object.assign({ color: fg }, scales.x?.ticks),
        grid: Object.assign({ color: border }, scales.x?.grid)
      });
      scales.y = Object.assign({}, scales.y, {
        ticks: Object.assign({ color: fg }, scales.y?.ticks),
        grid: Object.assign({ color: border }, scales.y?.grid)
      });
      options.scales = scales;
    }
    next.options = options;
    return next;
  }

  function renderErrorState(targetEl, message) {
    targetEl.replaceChildren();
    const errBox = document.createElement("div");
    errBox.className = "artifact-error";
    errBox.textContent = `${uiStrings.artifactRenderError || "Render failed"}: ${message}`;
    targetEl.appendChild(errBox);
  }

  async function renderArtifactInto(artifact, targetEl, options) {
    const isDrawer = Boolean(options?.isDrawer);
    if (!targetEl) {
      return;
    }

    if (artifact.type === "svg") {
      const cacheKey = svgCacheKey("svg", artifact.code);
      const cached = svgRenderCache.get(cacheKey);
      const parsed = parseCleanSvgElement(cached || artifact.code);
      if (!parsed) {
        renderErrorState(targetEl, "Invalid SVG markup");
        return { ok: false };
      }
      if (!cached) {
        setSvgCache(cacheKey, parsed.serialized);
      }
      artifact.lastSvg = parsed.serialized;
      targetEl.replaceChildren(parsed.element);
      return { ok: true, svgEl: parsed.element };
    }

    if (artifact.type === "mermaid") {
      const cacheKey = svgCacheKey("mermaid", artifact.code);
      const cached = svgRenderCache.get(cacheKey);
      if (cached) {
        const parsed = parseCleanSvgElement(cached);
        if (parsed) {
          artifact.lastSvg = parsed.serialized;
          targetEl.replaceChildren(parsed.element);
          return { ok: true, svgEl: parsed.element };
        }
      }
      if (!ensureMermaidInitialized()) {
        renderErrorState(targetEl, "Mermaid runtime unavailable");
        return { ok: false };
      }
      const id = `acp-mmd-${++renderSeq}`;
      try {
        const result = await mermaid.render(id, artifact.code);
        cleanupStrayMermaidNode(id);
        const parsed = parseCleanSvgElement(result?.svg || "");
        if (!parsed) {
          renderErrorState(targetEl, "Empty Mermaid output");
          return { ok: false };
        }
        setSvgCache(cacheKey, parsed.serialized);
        artifact.lastSvg = parsed.serialized;
        targetEl.replaceChildren(parsed.element);
        return { ok: true, svgEl: parsed.element };
      } catch (err) {
        cleanupStrayMermaidNode(id);
        renderErrorState(targetEl, err instanceof Error ? err.message : String(err));
        return { ok: false };
      }
    }

    if (artifact.type === "chart") {
      if (typeof Chart === "undefined") {
        renderErrorState(targetEl, "Chart.js runtime unavailable");
        return { ok: false };
      }
      const parsed = parseAndSanitizeChartConfig(artifact.code);
      if (!parsed.ok) {
        renderErrorState(targetEl, parsed.error);
        return { ok: false };
      }
      const prevChart = isDrawer ? drawerChartInstance : inlineChartInstances.get(targetEl);
      if (prevChart && typeof prevChart.destroy === "function") {
        prevChart.destroy();
      }
      const canvasWrap = document.createElement("div");
      canvasWrap.className = isDrawer ? "artifact-chart-canvas-wrap drawer" : "artifact-chart-canvas-wrap";
      const canvas = document.createElement("canvas");
      canvasWrap.appendChild(canvas);
      targetEl.replaceChildren(canvasWrap);

      try {
        const themed = applyChartThemeDefaults(parsed.config);
        const instance = new Chart(canvas.getContext("2d"), themed);
        if (isDrawer) {
          drawerChartInstance = instance;
        } else {
          inlineChartInstances.set(targetEl, instance);
        }
        return { ok: true, canvas };
      } catch (err) {
        renderErrorState(targetEl, err instanceof Error ? err.message : String(err));
        return { ok: false };
      }
    }

    if (artifact.type === "markdown") {
      const mdApi = root.AcpMarkdown;
      if (!mdApi || typeof mdApi.renderMarkdown !== "function") {
        renderErrorState(targetEl, "Markdown runtime unavailable");
        return { ok: false };
      }
      const html = mdApi.renderMarkdown(artifact.code);
      if (html === null) {
        renderErrorState(targetEl, "Markdown render failed");
        return { ok: false };
      }
      const docEl = document.createElement("div");
      docEl.className = "artifact-markdown markdown-body";
      if (typeof DOMParser !== "undefined") {
        const parsedDoc = new DOMParser().parseFromString(html, "text/html");
        for (const child of [...parsedDoc.body.childNodes]) {
          docEl.appendChild(document.importNode(child, true));
        }
      } else {
        docEl.textContent = artifact.code;
      }
      targetEl.replaceChildren(docEl);
      mdApi.renderMathInElement?.(docEl);

      const nestedPres = [...docEl.querySelectorAll("pre")];
      for (const nestedPre of nestedPres) {
        const codeEl = nestedPre.querySelector("code");
        const langClass = [...(codeEl?.classList ?? [])].find((c) => c.startsWith("language-"));
        const nestedLang = langClass ? langClass.slice("language-".length) : "";
        const nestedCode = codeEl ? codeEl.textContent || "" : nestedPre.textContent || "";
        const nestedType = detectArtifactType(nestedLang, nestedCode);
        if (nestedType && nestedType !== "markdown") {
          const nestedBox = document.createElement("div");
          nestedBox.className = "artifact-nested-block";
          nestedPre.replaceWith(nestedBox);
          const nestedArtifact = {
            id: `nested-${++renderSeq}`,
            type: nestedType,
            lang: nestedLang,
            code: nestedCode,
            title: extractArtifactTitle(nestedType, nestedCode, uiStrings),
            lastSvg: null
          };
          await renderArtifactInto(nestedArtifact, nestedBox, { isDrawer: false });
        } else if (codeEl) {
          mdApi.highlightCodeBlock?.(codeEl, nestedLang);
        }
      }
      return { ok: true };
    }

    if (artifact.type === "table") {
      const tableData =
        artifact.tableData ||
        parseDelimitedTable(artifact.code, String(artifact.lang || "").toLowerCase() === "tsv" ? "\t" : ",");
      if (!tableData || !tableData.headers.length) {
        renderErrorState(targetEl, "Empty or invalid table");
        return { ok: false };
      }
      artifact.tableData = tableData;
      targetEl.replaceChildren(buildTableElement(tableData));
      return { ok: true };
    }

    return { ok: false };
  }

  function slugFilename(title, ext) {
    const base = String(title || "artifact")
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "artifact";
    return `${base}.${ext}`;
  }

  function exportSvg(artifact) {
    if (!currentPostMessage || !artifact.lastSvg) {
      return;
    }
    currentPostMessage({
      type: "saveArtifact",
      filename: slugFilename(artifact.title, "svg"),
      encoding: "utf8",
      data: artifact.lastSvg
    });
  }

  function exportCsv(artifact) {
    if (!currentPostMessage || artifact.type !== "table") {
      return;
    }
    const tableData =
      artifact.tableData ||
      parseDelimitedTable(artifact.code, String(artifact.lang || "").toLowerCase() === "tsv" ? "\t" : ",");
    if (!tableData || !tableData.headers.length) {
      return;
    }
    currentPostMessage({
      type: "saveArtifact",
      filename: slugFilename(artifact.title, "csv"),
      encoding: "utf8",
      data: serializeTableToCsv(tableData.headers, tableData.rows)
    });
  }

  function exportMarkdown(artifact) {
    if (!currentPostMessage) {
      return;
    }
    let data = "";
    if (artifact.type === "markdown") {
      data = artifact.code || "";
    } else if (artifact.type === "table") {
      const tableData =
        artifact.tableData ||
        parseDelimitedTable(artifact.code, String(artifact.lang || "").toLowerCase() === "tsv" ? "\t" : ",");
      if (!tableData || !tableData.headers.length) {
        return;
      }
      data = serializeTableToMarkdown(tableData.headers, tableData.rows, tableData.alignments);
    }
    if (!data) {
      return;
    }
    currentPostMessage({
      type: "saveArtifact",
      filename: slugFilename(artifact.title, "md"),
      encoding: "utf8",
      data
    });
  }

  function exportPng(artifact, containerEl) {
    if (!currentPostMessage) {
      return;
    }
    if (artifact.type === "chart") {
      const canvas = containerEl?.querySelector("canvas");
      if (!canvas) {
        return;
      }
      const dataUrl = canvas.toDataURL("image/png");
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      currentPostMessage({
        type: "saveArtifact",
        filename: slugFilename(artifact.title, "png"),
        encoding: "base64",
        data: base64
      });
      return;
    }

    const svgEl = containerEl?.querySelector("svg");
    if (!svgEl && !artifact.lastSvg) {
      return;
    }
    const serialized = artifact.lastSvg || new XMLSerializer().serializeToString(svgEl);
    const rect = svgEl ? svgEl.getBoundingClientRect() : { width: 800, height: 600 };
    const width = Math.max(1, Math.round(rect.width || 800));
    const height = Math.max(1, Math.round(rect.height || 600));
    const scale = 2;

    const svgBase64 = btoa(unescape(encodeURIComponent(serialized)));
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        return;
      }
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/png");
      const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
      currentPostMessage({
        type: "saveArtifact",
        filename: slugFilename(artifact.title, "png"),
        encoding: "base64",
        data: base64
      });
    };
    img.src = `data:image/svg+xml;base64,${svgBase64}`;
  }

  function destroyDrawerPanzoom() {
    const stage = document.getElementById("artifact-stage");
    if (stage && drawerWheelHandler) {
      stage.removeEventListener("wheel", drawerWheelHandler);
      drawerWheelHandler = null;
    }
    if (drawerPanzoom && typeof drawerPanzoom.destroy === "function") {
      drawerPanzoom.destroy();
    }
    drawerPanzoom = null;
  }

  function destroyDrawerChart() {
    if (drawerChartInstance && typeof drawerChartInstance.destroy === "function") {
      drawerChartInstance.destroy();
    }
    drawerChartInstance = null;
  }

  function updateDrawerSelect() {
    const select = document.getElementById("artifact-select");
    if (!select) {
      return;
    }
    select.replaceChildren();
    for (const item of sessionArtifacts) {
      const opt = document.createElement("option");
      opt.value = item.id;
      opt.textContent = item.title;
      select.appendChild(opt);
    }
    if (activeDrawerArtifactId) {
      select.value = activeDrawerArtifactId;
    }
  }

  function updateDrawerZoomLabel() {
    const resetBtn = document.getElementById("artifact-zoom-reset");
    if (!resetBtn) {
      return;
    }
    const scale = drawerPanzoom && typeof drawerPanzoom.getScale === "function" ? drawerPanzoom.getScale() : 1;
    resetBtn.textContent = `${Math.round(scale * 100)}%`;
  }

  function setDrawerMode(mode) {
    drawerMode = mode === "source" ? "source" : "preview";
    const stage = document.getElementById("artifact-stage");
    const sourcePre = document.getElementById("artifact-source");
    const previewBtn = document.getElementById("artifact-mode-preview");
    const sourceBtn = document.getElementById("artifact-mode-source");
    if (stage) stage.hidden = drawerMode !== "preview";
    if (sourcePre) sourcePre.hidden = drawerMode !== "source";
    if (previewBtn) previewBtn.classList.toggle("active", drawerMode === "preview");
    if (sourceBtn) sourceBtn.classList.toggle("active", drawerMode === "source");
  }

  async function openDrawer(artifactId) {
    ensureDrawerBound();
    const artifact = sessionArtifacts.find((a) => a.id === artifactId);
    if (!artifact) {
      return;
    }
    activeDrawerArtifactId = artifact.id;
    updateDrawerSelect();

    const drawer = document.getElementById("artifact-drawer");
    const resizer = document.getElementById("artifact-resizer");
    const badge = document.getElementById("artifact-drawer-badge");
    const zoomGroup = document.getElementById("artifact-zoom-group");
    const exportSvgBtn = document.getElementById("artifact-export-svg");
    const exportPngBtn = document.getElementById("artifact-export-png");
    const exportCsvBtn = document.getElementById("artifact-export-csv");
    const exportMdBtn = document.getElementById("artifact-export-md");
    const sourceCode = document.getElementById("artifact-source-code");
    const stage = document.getElementById("artifact-stage");
    if (!drawer || !stage) {
      return;
    }

    const isDocType = artifact.type === "markdown" || artifact.type === "table";
    const isGraphicType = artifact.type === "mermaid" || artifact.type === "svg";

    if (typeof onDrawerOpenHook === "function") {
      try {
        onDrawerOpenHook();
      } catch {
        // Ignore host drawer hook errors.
      }
    }
    drawer.hidden = false;
    if (resizer) resizer.hidden = false;
    if (badge) badge.textContent = badgeLabel(artifact.type, artifact.lang);
    if (zoomGroup) zoomGroup.hidden = !isGraphicType;
    if (exportSvgBtn) exportSvgBtn.hidden = !isGraphicType;
    if (exportPngBtn) exportPngBtn.hidden = isDocType;
    if (exportCsvBtn) exportCsvBtn.hidden = artifact.type !== "table";
    if (exportMdBtn) exportMdBtn.hidden = !isDocType;
    if (sourceCode) {
      sourceCode.textContent = artifact.code;
      sourceCode.className = "";
      if (sourceCode.dataset) {
        delete sourceCode.dataset.highlighted;
      }
      const sourceLang = artifact.lang || (artifact.type === "table" ? "markdown" : "");
      root.AcpMarkdown?.highlightCodeBlock?.(sourceCode, sourceLang);
    }

    stage.classList.toggle("artifact-stage-doc", isDocType);
    setDrawerMode("preview");
    destroyDrawerPanzoom();
    destroyDrawerChart();

    const inner = document.createElement("div");
    inner.className = "artifact-stage-inner";
    stage.replaceChildren(inner);

    const res = await renderArtifactInto(artifact, inner, { isDrawer: true });
    if (res?.ok && isGraphicType && typeof Panzoom !== "undefined") {
      drawerPanzoom = Panzoom(inner, {
        maxScale: 6,
        minScale: 0.25,
        step: 0.2
      });
      inner.addEventListener("panzoomchange", updateDrawerZoomLabel);
      drawerWheelHandler = (e) => {
        if (drawerPanzoom) {
          drawerPanzoom.zoomWithWheel(e);
        }
      };
      stage.addEventListener("wheel", drawerWheelHandler, { passive: false });
      updateDrawerZoomLabel();
    }
  }

  function closeDrawer() {
    const drawer = document.getElementById("artifact-drawer");
    const resizer = document.getElementById("artifact-resizer");
    if (drawer) drawer.hidden = true;
    if (resizer) resizer.hidden = true;
    activeDrawerArtifactId = null;
    destroyDrawerPanzoom();
    destroyDrawerChart();
  }

  function applyDrawerUiStrings() {
    const previewBtn = document.getElementById("artifact-mode-preview");
    const sourceBtn = document.getElementById("artifact-mode-source");
    const copyBtn = document.getElementById("artifact-copy");
    const closeBtn = document.getElementById("artifact-close");
    const zoomIn = document.getElementById("artifact-zoom-in");
    const zoomOut = document.getElementById("artifact-zoom-out");
    const zoomReset = document.getElementById("artifact-zoom-reset");
    const exportSvgBtn = document.getElementById("artifact-export-svg");
    const exportPngBtn = document.getElementById("artifact-export-png");
    const exportCsvBtn = document.getElementById("artifact-export-csv");
    const exportMdBtn = document.getElementById("artifact-export-md");
    if (previewBtn) previewBtn.textContent = uiStrings.artifactPreview || "Preview";
    if (sourceBtn) sourceBtn.textContent = uiStrings.artifactSource || "Source";
    if (copyBtn) copyBtn.textContent = uiStrings.copy || "Copy";
    if (closeBtn) {
      closeBtn.title = uiStrings.artifactClose || "Close";
      closeBtn.setAttribute("aria-label", uiStrings.artifactClose || "Close");
    }
    if (zoomIn) zoomIn.title = uiStrings.artifactZoomIn || "Zoom in";
    if (zoomOut) zoomOut.title = uiStrings.artifactZoomOut || "Zoom out";
    if (zoomReset) zoomReset.title = uiStrings.artifactZoomReset || "Reset zoom";
    if (exportSvgBtn) exportSvgBtn.title = uiStrings.artifactExportSvg || "Export SVG";
    if (exportPngBtn) exportPngBtn.title = uiStrings.artifactExportPng || "Export PNG";
    if (exportCsvBtn) exportCsvBtn.title = uiStrings.artifactExportCsv || "Export CSV";
    if (exportMdBtn) exportMdBtn.title = uiStrings.artifactExportMd || "Export Markdown";
  }

  function ensureDrawerBound() {
    if (drawerBound || typeof document === "undefined") {
      return;
    }
    drawerBound = true;

    const select = document.getElementById("artifact-select");
    select?.addEventListener("change", () => {
      if (select.value) {
        void openDrawer(select.value);
      }
    });

    document.getElementById("artifact-mode-preview")?.addEventListener("click", () => setDrawerMode("preview"));
    document.getElementById("artifact-mode-source")?.addEventListener("click", () => setDrawerMode("source"));
    document.getElementById("artifact-close")?.addEventListener("click", closeDrawer);

    document.getElementById("artifact-zoom-in")?.addEventListener("click", () => {
      drawerPanzoom?.zoomIn();
      updateDrawerZoomLabel();
    });
    document.getElementById("artifact-zoom-out")?.addEventListener("click", () => {
      drawerPanzoom?.zoomOut();
      updateDrawerZoomLabel();
    });
    document.getElementById("artifact-zoom-reset")?.addEventListener("click", () => {
      drawerPanzoom?.reset();
      updateDrawerZoomLabel();
    });

    const copyBtn = document.getElementById("artifact-copy");
    copyBtn?.addEventListener("click", () => {
      const artifact = sessionArtifacts.find((a) => a.id === activeDrawerArtifactId);
      if (artifact && currentCopyHelper) {
        currentCopyHelper(artifact.code, copyBtn);
      }
    });

    document.getElementById("artifact-export-svg")?.addEventListener("click", () => {
      const artifact = sessionArtifacts.find((a) => a.id === activeDrawerArtifactId);
      if (artifact) {
        exportSvg(artifact);
      }
    });

    document.getElementById("artifact-export-png")?.addEventListener("click", () => {
      const artifact = sessionArtifacts.find((a) => a.id === activeDrawerArtifactId);
      const stage = document.getElementById("artifact-stage");
      if (artifact && stage) {
        exportPng(artifact, stage);
      }
    });

    document.getElementById("artifact-export-csv")?.addEventListener("click", () => {
      const artifact = sessionArtifacts.find((a) => a.id === activeDrawerArtifactId);
      if (artifact) {
        exportCsv(artifact);
      }
    });

    document.getElementById("artifact-export-md")?.addEventListener("click", () => {
      const artifact = sessionArtifacts.find((a) => a.id === activeDrawerArtifactId);
      if (artifact) {
        exportMarkdown(artifact);
      }
    });

    const resizer = document.getElementById("artifact-resizer");
    const drawer = document.getElementById("artifact-drawer");
    if (resizer && drawer) {
      let dragging = false;
      resizer.addEventListener("pointerdown", (e) => {
        dragging = true;
        resizer.setPointerCapture?.(e.pointerId);
        document.body.classList.add("artifact-resizing");
      });
      resizer.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        const total = window.innerWidth;
        const nextWidth = Math.max(280, Math.min(total - 280, total - e.clientX));
        drawer.style.width = `${nextWidth}px`;
      });
      const stopDrag = () => {
        if (!dragging) return;
        dragging = false;
        document.body.classList.remove("artifact-resizing");
      };
      resizer.addEventListener("pointerup", stopDrag);
      resizer.addEventListener("pointercancel", stopDrag);
    }

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      const lightbox = document.getElementById("image-lightbox");
      if (lightbox && !lightbox.hidden) return;
      const d = document.getElementById("artifact-drawer");
      if (d && !d.hidden) {
        closeDrawer();
      }
    });

    applyDrawerUiStrings();
  }

  function ensureThemeObserver() {
    if (themeObserverStarted || typeof MutationObserver === "undefined" || !document.body) {
      return;
    }
    themeObserverStarted = true;
    let lastLight = isLightTheme();
    const observer = new MutationObserver(() => {
      const nextLight = isLightTheme();
      if (nextLight === lastLight) {
        return;
      }
      lastLight = nextLight;
      mermaidInitializedTheme = null;
      for (const item of sessionArtifacts) {
        if (
          item.inlinePreviewEl &&
          item.inlinePreviewEl.isConnected &&
          (item.type === "mermaid" || item.type === "chart" || item.type === "markdown")
        ) {
          void renderArtifactInto(item, item.inlinePreviewEl, { isDrawer: false });
        }
      }
      if (activeDrawerArtifactId) {
        void openDrawer(activeDrawerArtifactId);
      }
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }

  function tryEnhancePre(pre, options) {
    if (!pre || pre.parentElement?.classList.contains("artifact-card") || pre.parentElement?.classList.contains("code-block-wrap")) {
      return false;
    }
    if (options?.uiStrings) {
      uiStrings = options.uiStrings;
    }
    if (options?.copyWithFeedback) {
      currentCopyHelper = options.copyWithFeedback;
    }
    if (options?.postMessage) {
      currentPostMessage = options.postMessage;
    }

    const codeEl = pre.querySelector("code");
    const langClass = [...(codeEl?.classList ?? [])].find((c) => c.startsWith("language-"));
    const lang = langClass ? langClass.slice("language-".length) : "";
    const code = codeEl ? codeEl.textContent || "" : pre.textContent || "";
    const type = detectArtifactType(lang, code);
    if (!type) {
      return false;
    }

    ensureDrawerBound();
    ensureThemeObserver();

    const tableData =
      type === "table"
        ? parseDelimitedTable(code, lang.toLowerCase() === "tsv" ? "\t" : ",")
        : null;

    const artifact = {
      id: `artifact-${++artifactSeq}`,
      messageId: options?.messageId || null,
      type,
      lang,
      code,
      tableData,
      title: extractArtifactTitle(type, code, uiStrings, tableData),
      lastSvg: null,
      inlinePreviewEl: null
    };
    sessionArtifacts.push(artifact);
    updateDrawerSelect();

    const card = document.createElement("div");
    card.className = "artifact-card";
    card.dataset.artifactId = artifact.id;
    card.dataset.artifactType = type;

    const header = document.createElement("div");
    header.className = "artifact-card-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "artifact-card-title-wrap";
    const badge = document.createElement("span");
    badge.className = "artifact-type-badge";
    badge.textContent = badgeLabel(type, lang);
    const titleEl = document.createElement("span");
    titleEl.className = "artifact-card-title";
    titleEl.textContent = artifact.title;
    titleWrap.append(badge, titleEl);

    const actions = document.createElement("div");
    actions.className = "artifact-card-actions";

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "artifact-btn";
    toggleBtn.textContent = uiStrings.artifactSource || "Source";

    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "artifact-btn";
    expandBtn.textContent = uiStrings.artifactExpand || "Expand";
    expandBtn.addEventListener("click", () => {
      void openDrawer(artifact.id);
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "artifact-btn";
    copyBtn.textContent = uiStrings.copy || "Copy";
    copyBtn.addEventListener("click", () => {
      if (currentCopyHelper) {
        currentCopyHelper(artifact.code, copyBtn);
      }
    });

    const exportBtn = document.createElement("button");
    exportBtn.type = "button";
    exportBtn.className = "artifact-btn";
    if (type === "chart") {
      exportBtn.textContent = "PNG";
      exportBtn.title = uiStrings.artifactExportPng || "Export PNG";
    } else if (type === "markdown") {
      exportBtn.textContent = "MD";
      exportBtn.title = uiStrings.artifactExportMd || "Export Markdown";
    } else if (type === "table") {
      exportBtn.textContent = "CSV";
      exportBtn.title = uiStrings.artifactExportCsv || "Export CSV";
    } else {
      exportBtn.textContent = "SVG";
      exportBtn.title = uiStrings.artifactExportSvg || "Export SVG";
    }
    exportBtn.addEventListener("click", () => {
      if (type === "chart") {
        exportPng(artifact, previewEl);
      } else if (type === "markdown") {
        exportMarkdown(artifact);
      } else if (type === "table") {
        exportCsv(artifact);
      } else {
        exportSvg(artifact);
      }
    });

    actions.append(toggleBtn, expandBtn, copyBtn, exportBtn);
    header.append(titleWrap, actions);

    const previewEl = document.createElement("div");
    previewEl.className =
      type === "markdown" || type === "table" ? "artifact-preview artifact-preview-doc" : "artifact-preview";
    artifact.inlinePreviewEl = previewEl;

    pre.classList.add("artifact-source-inline");
    pre.hidden = true;

    let showingSource = false;
    toggleBtn.addEventListener("click", () => {
      showingSource = !showingSource;
      previewEl.hidden = showingSource;
      pre.hidden = !showingSource;
      toggleBtn.textContent = showingSource
        ? uiStrings.artifactPreview || "Preview"
        : uiStrings.artifactSource || "Source";
    });

    pre.parentNode?.insertBefore(card, pre);
    card.append(header, previewEl, pre);

    void renderArtifactInto(artifact, previewEl, { isDrawer: false }).then((res) => {
      if (res && !res.ok) {
        pre.hidden = false;
      }
    });

    return true;
  }

  function tryEnhanceTable(tableEl, options) {
    if (
      !tableEl ||
      tableEl.closest?.(".table-artifact-wrap") ||
      tableEl.closest?.(".artifact-card")
    ) {
      return false;
    }
    if (options?.uiStrings) {
      uiStrings = options.uiStrings;
    }
    if (options?.copyWithFeedback) {
      currentCopyHelper = options.copyWithFeedback;
    }
    if (options?.postMessage) {
      currentPostMessage = options.postMessage;
    }

    const tableData = extractTableFromElement(tableEl);
    if (!tableData.headers.length) {
      return false;
    }

    ensureDrawerBound();
    ensureThemeObserver();

    const mdCode = serializeTableToMarkdown(tableData.headers, tableData.rows, tableData.alignments);
    const artifact = {
      id: `artifact-${++artifactSeq}`,
      messageId: options?.messageId || null,
      type: "table",
      lang: "markdown",
      code: mdCode,
      tableData,
      title: extractArtifactTitle("table", mdCode, uiStrings, tableData),
      lastSvg: null,
      inlinePreviewEl: null
    };
    sessionArtifacts.push(artifact);
    updateDrawerSelect();

    const wrap = document.createElement("div");
    wrap.className = "table-artifact-wrap";
    wrap.dataset.artifactId = artifact.id;

    const toolbar = document.createElement("div");
    toolbar.className = "table-artifact-toolbar";

    const meta = document.createElement("span");
    meta.className = "table-artifact-meta";
    meta.textContent = `${uiStrings.artifactTable || "Table"} · ${tableData.rows.length}×${tableData.headers.length}`;

    const actions = document.createElement("div");
    actions.className = "artifact-card-actions";

    const expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "artifact-btn";
    expandBtn.textContent = uiStrings.artifactExpand || "Expand";
    expandBtn.addEventListener("click", () => {
      void openDrawer(artifact.id);
    });

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "artifact-btn";
    copyBtn.textContent = uiStrings.copy || "Copy";
    copyBtn.addEventListener("click", () => {
      if (currentCopyHelper) {
        currentCopyHelper(artifact.code, copyBtn);
      }
    });

    const csvBtn = document.createElement("button");
    csvBtn.type = "button";
    csvBtn.className = "artifact-btn";
    csvBtn.textContent = "CSV";
    csvBtn.title = uiStrings.artifactExportCsv || "Export CSV";
    csvBtn.addEventListener("click", () => {
      exportCsv(artifact);
    });

    actions.append(expandBtn, copyBtn, csvBtn);
    toolbar.append(meta, actions);

    const scroll = document.createElement("div");
    scroll.className = "table-artifact-scroll";

    tableEl.parentNode?.insertBefore(wrap, tableEl);
    scroll.appendChild(tableEl);
    wrap.append(toolbar, scroll);

    return true;
  }

  function clearMessageArtifacts(messageId) {
    if (!messageId) {
      return;
    }
    const next = [];
    let removed = false;
    for (const item of sessionArtifacts) {
      if (item.messageId === messageId) {
        removed = true;
        if (item.inlinePreviewEl) {
          const inst = inlineChartInstances.get(item.inlinePreviewEl);
          if (inst && typeof inst.destroy === "function") {
            inst.destroy();
          }
        }
      } else {
        next.push(item);
      }
    }
    if (removed) {
      sessionArtifacts = next;
      updateDrawerSelect();
    }
  }

  function resetSessionArtifacts() {
    for (const item of sessionArtifacts) {
      if (item.inlinePreviewEl) {
        const inst = inlineChartInstances.get(item.inlinePreviewEl);
        if (inst && typeof inst.destroy === "function") {
          inst.destroy();
        }
      }
    }
    sessionArtifacts = [];
    svgRenderCache.clear();
    closeDrawer();
    updateDrawerSelect();
  }

  function setUiStrings(next) {
    uiStrings = next || {};
    applyDrawerUiStrings();
  }

  function setOnOpen(callback) {
    onDrawerOpenHook = typeof callback === "function" ? callback : null;
  }

  return {
    detectArtifactType,
    extractArtifactTitle,
    parseAndSanitizeChartConfig,
    parseDelimitedTable,
    extractTableFromElement,
    serializeTableToCsv,
    serializeTableToMarkdown,
    tryEnhancePre,
    tryEnhanceTable,
    openDrawer,
    closeDrawer,
    setOnOpen,
    clearMessageArtifacts,
    resetSessionArtifacts,
    setUiStrings
  };
  }

  const standaloneDocument =
    root.document || (typeof document !== "undefined" ? document : undefined);
  root.AcpArtifacts = createAcpArtifactsView({
    root: standaloneDocument,
    ownerDocument: standaloneDocument
  });
  root.AcpArtifacts.create = createAcpArtifactsView;
})(typeof window !== "undefined" ? window : globalThis);
