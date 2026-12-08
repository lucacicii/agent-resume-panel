(function (root) {
  "use strict";

  const SAFE_URI_REGEXP =
    /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i;

  const LANG_ALIASES = {
    sh: "bash",
    shell: "bash",
    zsh: "bash",
    yml: "yaml",
    tsx: "typescript",
    jsx: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    py: "python",
    rb: "ruby",
    rs: "rust",
    cs: "csharp",
    "c++": "cpp",
    "c#": "csharp",
    md: "markdown",
    html: "xml"
  };

  let markedConfigured = false;
  let purifyHookRegistered = false;

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function createMathExtensions() {
    const blockMathExt = {
      name: "acpBlockMath",
      level: "block",
      start(src) {
        const idxDollar = src.indexOf("$$");
        const idxBracket = src.indexOf("\\[");
        if (idxDollar === -1) return idxBracket;
        if (idxBracket === -1) return idxDollar;
        return Math.min(idxDollar, idxBracket);
      },
      tokenizer(src) {
        const matchDollar = /^\$\$([\s\S]+?)\$\$(?:[ \t]*(?:\n|$))/.exec(src);
        if (matchDollar) {
          const tex = matchDollar[1].trim();
          if (!tex) return undefined;
          return {
            type: "acpBlockMath",
            raw: matchDollar[0],
            tex
          };
        }
        const matchBracket = /^\\\[([\s\S]+?)\\\](?:[ \t]*(?:\n|$))/.exec(src);
        if (matchBracket) {
          const tex = matchBracket[1].trim();
          if (!tex) return undefined;
          return {
            type: "acpBlockMath",
            raw: matchBracket[0],
            tex
          };
        }
        return undefined;
      },
      renderer(token) {
        const escaped = escapeHtml(token.tex);
        return `<div class="acp-math-block" data-tex="${escaped}">${escaped}</div>\n`;
      }
    };

    const inlineMathExt = {
      name: "acpInlineMath",
      level: "inline",
      start(src) {
        const idxDollar = src.indexOf("$");
        const idxParen = src.indexOf("\\(");
        if (idxDollar === -1) return idxParen;
        if (idxParen === -1) return idxDollar;
        return Math.min(idxDollar, idxParen);
      },
      tokenizer(src) {
        const matchParen = /^\\\((.+?)\\\)/.exec(src);
        if (matchParen) {
          const tex = matchParen[1].trim();
          if (!tex) return undefined;
          return {
            type: "acpInlineMath",
            raw: matchParen[0],
            tex
          };
        }
        if (src.startsWith("$$")) {
          return undefined;
        }
        const matchDollar = /^\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)\$(?!\d)/.exec(src);
        if (matchDollar) {
          const tex = matchDollar[1].trim();
          if (!tex) return undefined;
          return {
            type: "acpInlineMath",
            raw: matchDollar[0],
            tex
          };
        }
        return undefined;
      },
      renderer(token) {
        const escaped = escapeHtml(token.tex);
        return `<span class="acp-math-inline" data-tex="${escaped}">${escaped}</span>`;
      }
    };

    return [blockMathExt, inlineMathExt];
  }

  function ensureMarkedConfigured() {
    if (markedConfigured || typeof marked === "undefined") {
      return;
    }
    markedConfigured = true;
    marked.setOptions({ breaks: true, gfm: true });
    if (typeof marked.use === "function") {
      marked.use({ extensions: createMathExtensions() });
    }
  }

  function ensurePurifyHook() {
    if (purifyHookRegistered || typeof DOMPurify === "undefined" || typeof DOMPurify.addHook !== "function") {
      return;
    }
    purifyHookRegistered = true;
    DOMPurify.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A" && node.hasAttribute("href")) {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
      if (node.tagName === "INPUT") {
        const inputType = String(node.getAttribute("type") || "").toLowerCase();
        if (inputType === "checkbox") {
          node.setAttribute("disabled", "");
        } else {
          node.remove();
        }
      }
    });
  }

  function renderMarkdown(text) {
    if (typeof marked === "undefined" || typeof DOMPurify === "undefined") {
      return null;
    }
    ensureMarkedConfigured();
    ensurePurifyHook();
    const html = marked.parse(String(text || ""));
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      ALLOWED_URI_REGEXP: SAFE_URI_REGEXP
    });
  }

  function renderMathInElement(container) {
    if (typeof katex === "undefined" || !container || typeof container.querySelectorAll !== "function") {
      return;
    }
    const nodes = container.querySelectorAll(".acp-math-block[data-tex], .acp-math-inline[data-tex]");
    for (const node of nodes) {
      if (node.dataset?.mathRendered === "1") {
        continue;
      }
      const tex = node.getAttribute("data-tex") || "";
      const displayMode = node.classList.contains("acp-math-block");
      try {
        katex.render(tex, node, {
          displayMode,
          throwOnError: false,
          strict: false,
          trust: false
        });
      } catch {
        node.textContent = tex;
      }
      if (node.dataset) {
        node.dataset.mathRendered = "1";
      }
    }
  }

  function normalizeLanguage(rawLang) {
    const cleaned = String(rawLang || "")
      .replace(/^language-/i, "")
      .trim()
      .toLowerCase();
    if (!cleaned) {
      return "";
    }
    return LANG_ALIASES[cleaned] || cleaned;
  }

  function highlightCodeBlock(codeEl, rawLang) {
    if (typeof hljs === "undefined" || !codeEl || codeEl.dataset?.highlighted === "1") {
      return false;
    }
    const lang = normalizeLanguage(rawLang);
    if (!lang || typeof hljs.getLanguage !== "function" || !hljs.getLanguage(lang)) {
      return false;
    }
    try {
      const langClass = `language-${lang}`;
      if (!codeEl.classList.contains(langClass)) {
        codeEl.classList.add(langClass);
      }
      if (typeof hljs.highlightElement === "function") {
        hljs.highlightElement(codeEl);
      } else {
        return false;
      }
      if (codeEl.dataset) {
        codeEl.dataset.highlighted = "1";
      }
      return true;
    } catch {
      return false;
    }
  }

  root.AcpMarkdown = {
    SAFE_URI_REGEXP,
    renderMarkdown,
    renderMathInElement,
    highlightCodeBlock
  };
})(typeof window !== "undefined" ? window : globalThis);
