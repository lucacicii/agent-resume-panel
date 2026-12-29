import {
  CJK_STOP_CHARS,
  isCjkCharCode,
  isPureCjkTerm
} from "./tokenize";

const MAX_PROMPT_CHARS = 4_000;
const MAX_TERM_CHARS = 80;
const MAX_TERMS = 8;

export interface RecallTerm {
  term: string;
  isEntity: boolean;
}

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "have", "has", "you", "your",
  "are", "was", "were", "how", "what", "when", "where", "which", "who", "why",
  "can", "could", "would", "should", "please", "thanks", "thank", "hello", "hey",
  "help", "about", "into", "from", "not", "but", "all", "any", "does", "did",
  "done", "just", "like", "look", "see", "check", "fix", "fixed", "fixing",
  "bug", "bugs", "is", "it", "we", "me", "my", "our", "to", "of", "in", "on",
  "at", "by", "or", "if", "then", "than", "so", "do", "an", "a", "these",
  "those", "there", "here", "and", "but", "also", "only", "very", "more", "most",
  "some", "such", "will", "may", "might", "must", "remember", "recall", "earlier",
  "previous", "previously", "last", "time", "today", "session", "past",
  "帮我", "请问", "一下", "看看", "报错", "问题", "错误", "代码", "文件",
  "这个", "那个", "怎么", "如何", "没有", "不是", "可以", "需要", "现在",
  "然后", "我们", "你们", "他们", "之前", "以前", "上次", "上一回", "记得",
  "回忆", "做过", "改过", "哪次", "聊过", "过的", "关于"
]);

const CODE_KEYWORDS = new Set([
  "const", "let", "var", "function", "return", "import", "export", "async",
  "await", "true", "false", "null", "undefined", "class", "extends", "new",
  "if", "else", "for", "while", "switch", "case", "break", "continue", "try",
  "catch", "finally", "throw", "typeof", "interface", "type", "enum", "public",
  "private", "protected", "static", "readonly", "void", "string", "number",
  "boolean", "any", "unknown", "never", "from", "default", "module", "require"
]);

const RECALL_PHRASES_ZH = [
  "之前聊过的", "之前聊过", "之前说过", "之前说", "上次说的", "上次说",
  "后来怎么处理的", "后来怎么处理", "当时怎么处理的", "当时怎么处理",
  "帮我看看", "帮我看一下", "帮我看", "有没有问题", "后来", "之前", "上次"
].sort((a, b) => b.length - a.length);

export const RECALL_CUE_RE =
  /(之前聊过|之前|以前|上次|上一回|前几天|那次|那个方案|当时怎么|后来怎么|记得|回忆|做过|改过|哪次|in the past|previously|last time|what did we decide|did we already|earlier today|last session|earlier|previous|remember|recall)/i;

const RECALL_CUE_EN_RE =
  /\b(?:what did we decide|did we already|earlier today|last session|in the past|previously|last time|remember|recall|earlier|previous|ask)\b/gi;

const WORD_RE = /[A-Za-z0-9]+(?:[-_./+][A-Za-z0-9]+)*|[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const FENCE_LINE_RE = /^[ \t]{0,3}(?:`{3,}|~{3,})[^\n]*$/gm;
const URL_RE = /https?:\/\/\S+/gi;
const ASCII_ONLY_RE = /^[A-Za-z0-9._/+-]+$/;
const SEPARATOR_ENTITY_RE = /[A-Za-z0-9][-_./+][A-Za-z0-9]/;
const DOTTED_METHOD_RE = /^[a-z][A-Za-z0-9]*\.([a-z][A-Za-z0-9]*)$/;
const COMMON_DOT_METHODS = new Set([
  "map", "filter", "reduce", "forEach", "find", "findIndex", "some", "every",
  "includes", "indexOf", "lastIndexOf", "join", "split", "slice", "splice",
  "push", "pop", "shift", "unshift", "sort", "reverse", "flat", "flatMap",
  "concat", "trim", "trimStart", "trimEnd", "replace", "replaceAll", "match",
  "matchAll", "test", "exec", "startsWith", "endsWith", "toLowerCase",
  "toUpperCase", "toString", "valueOf", "length", "size", "keys", "values",
  "entries", "get", "set", "has", "add", "delete", "clear", "log", "warn",
  "error", "info", "debug", "then", "catch", "finally", "resolve", "reject",
  "parse", "stringify", "assign", "create", "freeze", "now", "floor", "ceil",
  "round", "abs", "min", "max"
]);
const ALL_CAPS_RE = /^[A-Z][A-Z0-9]+$/;
const PASCAL_CASE_RE = /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+$/;
const CAMEL_CASE_RE = /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/;
const HAS_DIGIT_RE = /\d/;
const HAS_LETTER_RE = /[A-Za-z]/;
const DIGITS_ONLY_5_RE = /^\d{5,}$/;

let zhSegmenter: Intl.Segmenter | null | undefined;

function getZhSegmenter(): Intl.Segmenter | null {
  if (zhSegmenter !== undefined) {
    return zhSegmenter;
  }
  try {
    zhSegmenter =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter("zh", { granularity: "word" })
        : null;
  } catch {
    zhSegmenter = null;
  }
  return zhSegmenter;
}

export function isRecallStopword(term: string): boolean {
  return STOPWORDS.has(term.toLowerCase());
}

function isCommonDotMethodCall(term: string): boolean {
  const methodMatch = DOTTED_METHOD_RE.exec(term);
  return Boolean(methodMatch && COMMON_DOT_METHODS.has(methodMatch[1]));
}

export function isRecallEntityTerm(term: string): boolean {
  if (!term || term.length > MAX_TERM_CHARS || !ASCII_ONLY_RE.test(term)) {
    return false;
  }
  const lower = term.toLowerCase();
  if (STOPWORDS.has(lower) || CODE_KEYWORDS.has(lower)) {
    return false;
  }
  if (isCommonDotMethodCall(term)) {
    return false;
  }
  if (SEPARATOR_ENTITY_RE.test(term)) {
    return true;
  }
  if (term.length >= 4) {
    if (ALL_CAPS_RE.test(term)) {
      return true;
    }
    if (PASCAL_CASE_RE.test(term) || CAMEL_CASE_RE.test(term)) {
      return true;
    }
  }
  if (HAS_LETTER_RE.test(term) && HAS_DIGIT_RE.test(term)) {
    return true;
  }
  if (DIGITS_ONLY_5_RE.test(term)) {
    return true;
  }
  return false;
}

function normalizePrompt(raw: string): string {
  let text = raw.slice(0, MAX_PROMPT_CHARS);
  text = text.replace(URL_RE, " ");
  text = text.replace(FENCE_LINE_RE, "");
  for (const phrase of RECALL_PHRASES_ZH) {
    text = text.split(phrase).join(" ");
  }
  text = text.replace(RECALL_CUE_EN_RE, " ");
  return text;
}

function isChineseStopSegment(text: string): boolean {
  if (text.length === 1) {
    return CJK_STOP_CHARS.has(text);
  }
  return STOPWORDS.has(text);
}

interface ZhSegment {
  text: string;
  start: number;
  end: number;
}

function segmentChinese(run: string): ZhSegment[] {
  const segmenter = getZhSegmenter();
  if (!segmenter) {
    const segments: ZhSegment[] = [];
    for (let i = 0; i < run.length; i += 2) {
      segments.push({ text: run.slice(i, i + 2), start: i, end: Math.min(run.length, i + 2) });
    }
    return segments;
  }
  const segments: ZhSegment[] = [];
  for (const part of segmenter.segment(run)) {
    if (!part.isWordLike || !part.segment) {
      continue;
    }
    segments.push({
      text: part.segment,
      start: part.index,
      end: part.index + part.segment.length
    });
  }
  return segments;
}

/**
 * Recover technical Chinese compounds from word-segmenter output:
 * single-run length 1 next to a 2-char word merges into a 3-char compound;
 * runs of 2/3 chars stay whole; longer runs split into non-overlapping pairs.
 */
function extractChineseTerms(run: string): string[] {
  const segments = segmentChinese(run);
  const outputs: Array<{ text: string; segmentIndex: number }> = [];
  let i = 0;
  while (i < segments.length) {
    const seg = segments[i];
    if (seg.text.length >= 2) {
      if (!isChineseStopSegment(seg.text)) {
        outputs.push({ text: seg.text, segmentIndex: i });
      }
      i++;
      continue;
    }
    if (CJK_STOP_CHARS.has(seg.text)) {
      i++;
      continue;
    }

    let j = i;
    while (j < segments.length) {
      const next = segments[j];
      if (next.text.length !== 1) break;
      if (CJK_STOP_CHARS.has(next.text)) break;
      if (j > i && next.start !== segments[j - 1].end) break;
      j++;
    }
    const runLen = j - i;
    const prev = i > 0 ? segments[i - 1] : undefined;
    const next = j < segments.length ? segments[j] : undefined;
    const prevContiguous =
      prev &&
      prev.end === seg.start &&
      prev.text.length === 2 &&
      !isChineseStopSegment(prev.text);

    if (runLen >= 3 && prevContiguous && prev) {
      let updated = false;
      for (let k = outputs.length - 1; k >= 0; k--) {
        if (outputs[k].segmentIndex === i - 1 && outputs[k].text.length === 2) {
          outputs[k].text = `${outputs[k].text}${seg.text}`;
          updated = true;
          break;
        }
      }
      if (updated) {
        i++;
        continue;
      }
    }

    if (runLen === 1) {
      const nextContiguous =
        next &&
        seg.end === next.start &&
        next.text.length === 2 &&
        !isChineseStopSegment(next.text);

      if (prevContiguous && prev) {
        const merged = `${prev.text}${seg.text}`;
        let updated = false;
        for (let k = outputs.length - 1; k >= 0; k--) {
          if (outputs[k].segmentIndex === i - 1) {
            outputs[k].text = merged;
            updated = true;
            break;
          }
        }
        if (!updated) {
          outputs.push({ text: merged, segmentIndex: i });
        }
        i = j;
        continue;
      }
      if (nextContiguous && next) {
        outputs.push({ text: `${seg.text}${next.text}`, segmentIndex: i });
        i = j + 1;
        continue;
      }
      i = j;
      continue;
    }

    const chars = segments
      .slice(i, j)
      .map((part) => part.text)
      .join("");
    if (runLen === 2 || runLen === 3) {
      outputs.push({ text: chars, segmentIndex: i });
    } else {
      for (let k = 0; k + 1 < chars.length; k += 2) {
        outputs.push({ text: chars.slice(k, k + 2), segmentIndex: i });
      }
    }
    i = j;
  }
  return outputs.map((output) => output.text);
}

function termPriority(term: RecallTerm): number {
  if (term.isEntity) {
    return 5;
  }
  const hasAscii = /[A-Za-z0-9]/.test(term.term);
  const hasCjk = [...term.term].some((ch) => isCjkCharCode(ch.charCodeAt(0)));
  if (hasAscii && hasCjk) {
    return 3;
  }
  if (hasAscii) {
    return 4;
  }
  const len = [...term.term].length;
  if (len >= 3 && len <= 6) {
    return 2;
  }
  if (len === 2) {
    return 1;
  }
  return 0;
}

export function extractRecallTerms(rawPrompt: string): RecallTerm[] {
  if (!rawPrompt) {
    return [];
  }
  const text = normalizePrompt(rawPrompt);
  const rawMatches: Array<{ text: string; start: number; end: number; cjk: boolean }> = [];
  for (const match of text.matchAll(WORD_RE)) {
    const token = match[0];
    if (!token) continue;
    const index = match.index ?? 0;
    rawMatches.push({
      text: token,
      start: index,
      end: index + token.length,
      cjk: isCjkCharCode(token.charCodeAt(0))
    });
  }

  const terms: RecallTerm[] = [];
  const addTerm = (rawTerm: string, isEntity?: boolean): void => {
    const term = rawTerm.trim();
    if (!term || term.length > MAX_TERM_CHARS) {
      return;
    }
    const lower = term.toLowerCase();
    if (STOPWORDS.has(lower) || CODE_KEYWORDS.has(lower) || isCommonDotMethodCall(term)) {
      return;
    }
    if (isPureCjkTerm(term)) {
      const length = [...term].length;
      if (length < 2) {
        return;
      }
      terms.push({ term, isEntity: false });
      return;
    }
    const mixed = /[A-Za-z0-9]/.test(term) && /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(term);
    if (mixed) {
      const length = [...term].length;
      if (length < 2) {
        return;
      }
      // Mixed terms (A股, C端) are extracted to avoid silent loss; indexing
      // mixed CJK bigrams remains a P2 search-index concern.
      terms.push({ term, isEntity: false });
      return;
    }
    const entity = isEntity ?? isRecallEntityTerm(term);
    if (!entity && term.length < 3) {
      return;
    }
    terms.push({ term, isEntity: entity });
  };

  let i = 0;
  while (i < rawMatches.length) {
    const current = rawMatches[i];
    if (!current.cjk) {
      if (current.text.length > MAX_TERM_CHARS && /[-_./+]/.test(current.text)) {
        const parts = current.text.split(/[-_./+]+/).filter(Boolean);
        for (const part of parts) {
          addTerm(part);
        }
      } else if (current.text.length === 1 && i + 1 < rawMatches.length) {
        const next = rawMatches[i + 1];
        const isSingleCjk =
          next.cjk &&
          [...next.text].length === 1 &&
          next.start === current.end;
        if (isSingleCjk) {
          addTerm(`${current.text}${next.text}`, false);
          i += 2;
          continue;
        }
        addTerm(current.text);
      } else {
        addTerm(current.text);
      }
      i++;
      continue;
    }
    for (const term of extractChineseTerms(current.text)) {
      addTerm(term, false);
    }
    i++;
  }

  const ranked = [...terms].sort(
    (a, b) =>
      termPriority(b) - termPriority(a) ||
      b.term.length - a.term.length
  );
  const seen = new Set<string>();
  const result: RecallTerm[] = [];
  for (const term of ranked) {
    const key = term.term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(term);
    if (result.length >= MAX_TERMS) break;
  }
  return result;
}
