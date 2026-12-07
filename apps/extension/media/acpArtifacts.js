(function (root) {
  "use strict";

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
    return null;
  }

  function extractArtifactTitle(type, code, strings) {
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

  function badgeLabel(type) {
    if (type === "mermaid") return "MERMAID";
    if (type === "svg") return "SVG";
    if (type === "chart") return "CHART";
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
    const sourceCode = document.getElementById("artifact-source-code");
    const stage = document.getElementById("artifact-stage");
    if (!drawer || !stage) {
      return;
    }

    drawer.hidden = false;
    if (resizer) resizer.hidden = false;
    if (badge) badge.textContent = badgeLabel(artifact.type);
    if (zoomGroup) zoomGroup.hidden = artifact.type === "chart";
    if (exportSvgBtn) exportSvgBtn.hidden = artifact.type === "chart";
    if (sourceCode) sourceCode.textContent = artifact.code;

    setDrawerMode("preview");
    destroyDrawerPanzoom();
    destroyDrawerChart();

    const inner = document.createElement("div");
    inner.className = "artifact-stage-inner";
    stage.replaceChildren(inner);

    const res = await renderArtifactInto(artifact, inner, { isDrawer: true });
    if (res?.ok && artifact.type !== "chart" && typeof Panzoom !== "undefined") {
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
        if (item.inlinePreviewEl && item.inlinePreviewEl.isConnected && (item.type === "mermaid" || item.type === "chart")) {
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

    const artifact = {
      id: `artifact-${++artifactSeq}`,
      messageId: options?.messageId || null,
      type,
      lang,
      code,
      title: extractArtifactTitle(type, code, uiStrings),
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
    badge.textContent = badgeLabel(type);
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
    exportBtn.textContent = type === "chart" ? "PNG" : "SVG";
    exportBtn.title = type === "chart" ? uiStrings.artifactExportPng || "Export PNG" : uiStrings.artifactExportSvg || "Export SVG";
    exportBtn.addEventListener("click", () => {
      if (type === "chart") {
        exportPng(artifact, previewEl);
      } else {
        exportSvg(artifact);
      }
    });

    actions.append(toggleBtn, expandBtn, copyBtn, exportBtn);
    header.append(titleWrap, actions);

    const previewEl = document.createElement("div");
    previewEl.className = "artifact-preview";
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

  root.AcpArtifacts = {
    detectArtifactType,
    extractArtifactTitle,
    parseAndSanitizeChartConfig,
    tryEnhancePre,
    openDrawer,
    closeDrawer,
    clearMessageArtifacts,
    resetSessionArtifacts,
    setUiStrings
  };
})(typeof window !== "undefined" ? window : globalThis);
