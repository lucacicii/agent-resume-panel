export const CJK_STOP_CHARS = new Set([
  "的", "了", "吗", "呢", "吧", "啊", "在", "是", "有", "和", "与",
  "着", "过", "就", "都", "也", "很", "被", "把", "从", "到", "对",
  "为", "以", "之", "而", "及", "或", "但", "个", "中", "上", "下"
]);

let zhWordSegmenter: Intl.Segmenter | null | undefined;

function getZhWordSegmenter(): Intl.Segmenter | null {
  if (zhWordSegmenter !== undefined) {
    return zhWordSegmenter;
  }
  try {
    zhWordSegmenter =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter("zh", { granularity: "word" })
        : null;
  } catch {
    zhWordSegmenter = null;
  }
  return zhWordSegmenter;
}

export function isCjkCharCode(code: number): boolean {
  return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf);
}

export function isPureCjkTerm(term: string): boolean {
  if (!term) return false;
  for (let i = 0; i < term.length; i++) {
    if (!isCjkCharCode(term.charCodeAt(i))) {
      return false;
    }
  }
  return true;
}

function deduplicateCaseInsensitive(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const t = raw.trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

const ASCII_IDENTIFIER_JOINERS = new Set(["-", "_", ".", "/"]);

function isWordOrJoinerChar(ch: string): boolean {
  if (ASCII_IDENTIFIER_JOINERS.has(ch)) return true;
  return /[\p{L}\p{N}]/u.test(ch);
}

/**
 * Split a search query on whitespace, Unicode punctuation, and CJK/non-CJK
 * script boundaries while preserving ASCII identifiers with internal `-`, `_`,
 * `.`, or `/` (e.g. "修复 bug，然后：测试" -> ["修复", "bug", "然后", "测试"],
 * "项目：foo" -> ["项目", "foo"], "agent-resume-panel配置" -> ["agent-resume-panel", "配置"]).
 */
export function splitQueryIntoTerms(rawQuery: string): string[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return [];
  }
  const pieces: string[] = [];
  let buf = "";
  const flushBuf = () => {
    if (!buf) return;
    // Strip leading/trailing identifier joiners (e.g. "foo." or "-bar") while keeping internal ones.
    const cleaned = buf.replace(/^[-_./]+|[-_./]+$/g, "");
    if (cleaned) pieces.push(cleaned);
    buf = "";
  };

  for (const ch of trimmed) {
    if (isWordOrJoinerChar(ch)) {
      buf += ch;
    } else {
      flushBuf();
    }
  }
  flushBuf();

  // If the user explicitly queried pure symbols/punctuation, keep whitespace-split tokens
  // rather than silently degrading into an empty browse query.
  const sourcePieces = pieces.length > 0 ? pieces : trimmed.split(/\s+/).filter(Boolean);

  const tokens: string[] = [];
  for (const piece of sourcePieces) {
    if (!piece) continue;
    let start = 0;
    let prevIsCjk = isCjkCharCode(piece.charCodeAt(0));
    for (let i = 1; i < piece.length; i++) {
      const currIsCjk = isCjkCharCode(piece.charCodeAt(i));
      if (currIsCjk !== prevIsCjk) {
        const part = piece.slice(start, i).replace(/^[-_./]+|[-_./]+$/g, "");
        if (part) tokens.push(part);
        start = i;
        prevIsCjk = currIsCjk;
      }
    }
    const tail = piece.slice(start).replace(/^[-_./]+|[-_./]+$/g, "");
    if (tail) tokens.push(tail);
  }
  return deduplicateCaseInsensitive(tokens);
}

export interface ExpandedCjkTerms {
  trigramTerms: string[];
  cjkBigramTerms: string[];
  snippetTerms: string[];
}

/**
 * Segment a pure CJK term of length >= 3 using Intl.Segmenter("zh") for
 * Pass-2 recall fallback when exact contiguous trigram search is sparse.
 * - Multi-char words (len == 2) -> cjkBigramTerms
 * - Multi-char words (len >= 3) -> trigramTerms (plus sliding bigrams in cjkBigramTerms)
 * - Contiguous runs of 1-char CJK segments (len >= 2, e.g. "性能优化" -> ['性能','优','化']) -> sliding 2-grams
 * - Isolated non-stopword 1-char CJK adjacent to a multi-char word -> boundary 2-gram with neighbor
 */
export function segmentCjkTermForFallback(term: string): ExpandedCjkTerms {
  const trigramTerms: string[] = [];
  const cjkBigramTerms: string[] = [];
  const snippetTerms: string[] = [];

  if (!isPureCjkTerm(term) || term.length < 3) {
    return { trigramTerms, cjkBigramTerms, snippetTerms };
  }

  const segmenter = getZhWordSegmenter();
  if (!segmenter) {
    for (let i = 0; i < term.length - 1; i++) {
      const bg = term.slice(i, i + 2);
      cjkBigramTerms.push(bg);
      snippetTerms.push(bg);
    }
    return {
      trigramTerms,
      cjkBigramTerms: deduplicateCaseInsensitive(cjkBigramTerms),
      snippetTerms: deduplicateCaseInsensitive(snippetTerms)
    };
  }

  const rawSegments: Array<{ text: string; start: number; end: number }> = [];
  for (const seg of segmenter.segment(term)) {
    if (!seg.isWordLike || !seg.segment) continue;
    rawSegments.push({
      text: seg.segment,
      start: seg.index,
      end: seg.index + seg.segment.length
    });
  }

  if (rawSegments.length === 0) {
    return { trigramTerms, cjkBigramTerms, snippetTerms };
  }

  let i = 0;
  while (i < rawSegments.length) {
    const seg = rawSegments[i];
    if (seg.text.length >= 2) {
      snippetTerms.push(seg.text);
      if (seg.text.length === 2) {
        cjkBigramTerms.push(seg.text);
      } else {
        trigramTerms.push(seg.text);
        for (let k = 0; k < seg.text.length - 1; k++) {
          cjkBigramTerms.push(seg.text.slice(k, k + 2));
        }
      }
      i++;
      continue;
    }

    // Collect contiguous run of 1-char segments
    let runEnd = i;
    while (runEnd < rawSegments.length && rawSegments[runEnd].text.length === 1) {
      runEnd++;
    }
    const runLen = runEnd - i;
    if (runLen >= 2) {
      const joined = rawSegments
        .slice(i, runEnd)
        .map((s) => s.text)
        .join("");
      for (let k = 0; k < joined.length - 1; k++) {
        const bg = joined.slice(k, k + 2);
        cjkBigramTerms.push(bg);
        snippetTerms.push(bg);
      }
    } else {
      // Isolated single CJK char
      const ch = seg.text;
      if (!CJK_STOP_CHARS.has(ch)) {
        const nextSeg = rawSegments[i + 1];
        const prevSeg = i > 0 ? rawSegments[i - 1] : undefined;
        if (nextSeg && nextSeg.text.length >= 2 && nextSeg.start === seg.end) {
          const bg = ch + nextSeg.text[0];
          cjkBigramTerms.push(bg);
          snippetTerms.push(bg);
        } else if (prevSeg && prevSeg.text.length >= 2 && prevSeg.end === seg.start) {
          const bg = prevSeg.text[prevSeg.text.length - 1] + ch;
          cjkBigramTerms.push(bg);
          snippetTerms.push(bg);
        }
      }
    }
    i = runEnd;
  }

  return {
    trigramTerms: deduplicateCaseInsensitive(trigramTerms),
    cjkBigramTerms: deduplicateCaseInsensitive(cjkBigramTerms),
    snippetTerms: deduplicateCaseInsensitive(snippetTerms)
  };
}

/**
 * Terms used for body snippet extraction and get_session(view='around').
 * Includes boundary-split terms plus segmented multi-char CJK words for long
 * CJK phrases so "分红奶牛榜单" still highlights/matches "分红奶牛的榜单".
 */
export function extractMatchTermsForSnippet(rawQuery: string): string[] {
  const base = splitQueryIntoTerms(rawQuery);
  const expanded: string[] = [...base];
  for (const term of base) {
    if (isPureCjkTerm(term) && term.length >= 3) {
      const seg = segmentCjkTermForFallback(term);
      expanded.push(...seg.snippetTerms);
    }
  }
  return deduplicateCaseInsensitive(expanded);
}
