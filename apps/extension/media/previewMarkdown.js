(function () {
  let hookRegistered = false;

  function ensureSanitizeHook() {
    if (hookRegistered || typeof DOMPurify === "undefined" || typeof DOMPurify.addHook !== "function") {
      return;
    }
    hookRegistered = true;
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A" && node.hasAttribute("href")) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    });
  }

  function normalizeMode(mode) {
    return mode === "raw" ? "raw" : "markdown";
  }

  function renderMarkdown(text) {
    if (typeof marked === "undefined" || typeof DOMPurify === "undefined") {
      return null;
    }

    try {
      ensureSanitizeHook();
      const html = marked.parse(text || "", { gfm: true, breaks: true });
      return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
    } catch {
      return null;
    }
  }

  function applyFormattedText(el, text, mode) {
    if (!el) {
      return;
    }

    const content = typeof text === "string" ? text : "";
    if (normalizeMode(mode) === "markdown") {
      const html = renderMarkdown(content);
      if (html !== null) {
        el.innerHTML = html;
        el.classList.add("markdown-body");
        return;
      }
    }

    el.classList.remove("markdown-body");
    el.textContent = content;
  }

  window.AgentResumePreviewMarkdown = {
    normalizeMode,
    renderMarkdown,
    applyFormattedText
  };

  function clearFindHighlights(containers) {
    if (typeof CSS !== "undefined" && CSS.highlights && typeof CSS.highlights.delete === "function") {
      CSS.highlights.delete("ar-preview-find-hit");
      CSS.highlights.delete("ar-preview-find-active");
    }
    for (const root of containers) {
      if (!root) continue;
      const marks = root.querySelectorAll("mark.preview-find-hit");
      if (!marks.length) continue;
      for (const mark of marks) {
        const parent = mark.parentNode;
        if (!parent) continue;
        parent.replaceChild(document.createTextNode(mark.textContent || ""), mark);
      }
      root.normalize();
    }
  }

  const FIND_MAX_HIGHLIGHT_RANGES = 5000;
  const FIND_MAX_FALLBACK_MARKS = 2000;
  const FIND_INPUT_DEBOUNCE_MS = 150;
  const FIND_HIGHLIGHT_API_SUPPORTED =
    typeof CSS !== "undefined" &&
    typeof Highlight !== "undefined" &&
    typeof CSS.highlights !== "undefined" &&
    typeof CSS.highlights.set === "function";

  function collectFindTextNodes(root, textNodes) {
    if (!root || root.classList.contains("hidden")) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let current;
    while ((current = walker.nextNode())) {
      if (!current.nodeValue || !current.parentElement) continue;
      if (current.parentElement.closest("mark.preview-find-hit")) continue;
      textNodes.push(current);
    }
  }

  function highlightContainerText(root, lowerQuery, queryLen, hits) {
    const textNodes = [];
    collectFindTextNodes(root, textNodes);

    for (const node of textNodes) {
      const value = node.nodeValue || "";
      const lower = value.toLowerCase();
      const stepLen = Math.max(1, lowerQuery.length);
      let index = lower.indexOf(lowerQuery);

      if (FIND_HIGHLIGHT_API_SUPPORTED) {
        const maxOffset = value.length;
        while (index >= 0 && hits.length < FIND_MAX_HIGHLIGHT_RANGES) {
          const start = Math.min(index, maxOffset);
          const end = Math.min(index + stepLen, maxOffset);
          if (end > start) {
            const range = document.createRange();
            range.setStart(node, start);
            range.setEnd(node, end);
            hits.push(range);
          }
          index = lower.indexOf(lowerQuery, index + stepLen);
        }
        if (hits.length >= FIND_MAX_HIGHLIGHT_RANGES) return;
        continue;
      }

      let fragment = null;
      let cursor = 0;
      while (index >= 0 && hits.length < FIND_MAX_FALLBACK_MARKS) {
        if (fragment === null) {
          fragment = document.createDocumentFragment();
        }
        if (index > cursor) {
          fragment.appendChild(document.createTextNode(value.slice(cursor, index)));
        }
        const mark = document.createElement("mark");
        mark.className = "preview-find-hit";
        mark.textContent = value.slice(index, index + stepLen);
        fragment.appendChild(mark);
        hits.push(mark);
        cursor = index + stepLen;
        index = lower.indexOf(lowerQuery, cursor);
      }
      if (fragment !== null) {
        if (cursor < value.length) {
          fragment.appendChild(document.createTextNode(value.slice(cursor)));
        }
        node.parentNode?.replaceChild(fragment, node);
      }
      if (hits.length >= FIND_MAX_FALLBACK_MARKS) return;
    }
  }

  function createPreviewFindController(options) {
    const {
      containers,
      barEl,
      inputEl,
      countEl,
      prevBtn,
      nextBtn,
      closeBtn,
      toggleBtn
    } = options;

    let hits = [];
    let activeIndex = -1;
    let findDebounceTimer = null;

    function updateToggleState() {
      const open = Boolean(barEl && !barEl.classList.contains("hidden"));
      if (toggleBtn) {
        toggleBtn.classList.toggle("active", open);
        toggleBtn.setAttribute("aria-pressed", String(open));
      }
    }

    function updateActiveHit(scroll) {
      if (FIND_HIGHLIGHT_API_SUPPORTED) {
        if (activeIndex >= 0 && hits[activeIndex]) {
          CSS.highlights.set("ar-preview-find-active", new Highlight(hits[activeIndex]));
        } else {
          CSS.highlights.delete("ar-preview-find-active");
        }
        if (scroll && activeIndex >= 0 && hits[activeIndex]) {
          scrollRangeIntoView(hits[activeIndex]);
        }
      } else {
        for (let i = 0; i < hits.length; i++) {
          hits[i].classList.toggle("active", i === activeIndex);
        }
        if (scroll && activeIndex >= 0 && hits[activeIndex]) {
          hits[activeIndex].scrollIntoView({ block: "center", behavior: "smooth" });
        }
      }
      const query = inputEl ? inputEl.value.trim() : "";
      if (countEl) {
        if (!query) {
          countEl.textContent = "";
          countEl.classList.remove("no-match");
        } else {
          const totalLabel = hits.length >= (FIND_HIGHLIGHT_API_SUPPORTED ? FIND_MAX_HIGHLIGHT_RANGES : FIND_MAX_FALLBACK_MARKS)
            ? `${hits.length}+`
            : `${hits.length}`;
          countEl.textContent = hits.length > 0 ? `${activeIndex + 1} / ${totalLabel}` : "0 / 0";
          countEl.classList.toggle("no-match", hits.length === 0);
        }
      }
      if (prevBtn) prevBtn.disabled = hits.length === 0;
      if (nextBtn) nextBtn.disabled = hits.length === 0;
    }

    function scrollRangeIntoView(range) {
      const anchor = range.startContainer.parentElement;
      const rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
      if (rect && (rect.height > 0 || rect.width > 0) && anchor) {
        let scroller = anchor;
        while (scroller && scroller !== document.body && scroller !== document.documentElement) {
          const style = typeof getComputedStyle === "function" ? getComputedStyle(scroller) : null;
          const overflowY = style ? style.overflowY : "";
          if ((overflowY === "auto" || overflowY === "scroll") && scroller.scrollHeight > scroller.clientHeight) {
            const scrollerRect = scroller.getBoundingClientRect();
            const targetTop =
              scroller.scrollTop + (rect.top - scrollerRect.top) - (scroller.clientHeight - rect.height) / 2;
            if (typeof scroller.scrollTo === "function") {
              scroller.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
            } else {
              scroller.scrollTop = Math.max(0, targetTop);
            }
            return;
          }
          scroller = scroller.parentElement;
        }
        const targetY = window.scrollY + rect.top - (window.innerHeight - rect.height) / 2;
        if (typeof window.scrollTo === "function") {
          window.scrollTo({ top: Math.max(0, targetY), behavior: "smooth" });
          return;
        }
      }
      if (anchor) {
        anchor.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }

    function cancelPendingFindDebounce() {
      if (findDebounceTimer !== null) {
        clearTimeout(findDebounceTimer);
        findDebounceTimer = null;
      }
    }

    function refresh(scrollToFirst) {
      cancelPendingFindDebounce();
      clearFindHighlights(containers);
      hits = [];
      activeIndex = -1;

      const query = inputEl ? inputEl.value.trim() : "";
      if (query) {
        const lower = query.toLowerCase();
        for (const root of containers) {
          highlightContainerText(root, lower, query.length, hits);
        }
        if (hits.length > 0) {
          activeIndex = 0;
        }
        if (FIND_HIGHLIGHT_API_SUPPORTED && hits.length > 0) {
          CSS.highlights.set("ar-preview-find-hit", new Highlight(...hits));
        }
      }
      updateActiveHit(Boolean(scrollToFirst));
    }

    function step(delta) {
      if (!hits.length) return;
      activeIndex = (activeIndex + delta + hits.length) % hits.length;
      updateActiveHit(true);
    }

    function open() {
      if (!barEl) return;
      barEl.classList.remove("hidden");
      updateToggleState();
      if (inputEl) {
        inputEl.focus();
        inputEl.select();
        if (inputEl.value.trim()) {
          refresh(true);
        } else {
          updateActiveHit(false);
        }
      }
    }

    function close() {
      cancelPendingFindDebounce();
      if (!barEl) return;
      barEl.classList.add("hidden");
      updateToggleState();
      clearFindHighlights(containers);
      hits = [];
      activeIndex = -1;
      if (countEl) {
        countEl.textContent = "";
        countEl.classList.remove("no-match");
      }
      if (prevBtn) prevBtn.disabled = true;
      if (nextBtn) nextBtn.disabled = true;
    }

    function toggle() {
      if (barEl && barEl.classList.contains("hidden")) {
        open();
      } else {
        close();
      }
    }

    function isOpen() {
      return Boolean(barEl && !barEl.classList.contains("hidden"));
    }

    toggleBtn?.addEventListener("click", toggle);
    closeBtn?.addEventListener("click", close);
    prevBtn?.addEventListener("click", () => step(-1));
    nextBtn?.addEventListener("click", () => step(1));

    inputEl?.addEventListener("input", () => {
      cancelPendingFindDebounce();
      findDebounceTimer = setTimeout(() => {
        findDebounceTimer = null;
        refresh(true);
      }, FIND_INPUT_DEBOUNCE_MS);
    });
    inputEl?.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (findDebounceTimer !== null) {
          refresh(true);
        } else {
          step(event.shiftKey ? -1 : 1);
        }
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });

    updateToggleState();

    return {
      open,
      close,
      toggle,
      refresh,
      step,
      isOpen
    };
  }

  window.AgentResumePreviewFind = {
    createController: createPreviewFindController
  };
})();
