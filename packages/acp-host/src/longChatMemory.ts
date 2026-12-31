import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  RECALL_CUE_RE,
  extractRecallTerms,
  isRecallEntityTerm,
  isRecallStopword,
  type RecallTerm
} from "@agent-resume/core";
import type { AcpChatMessage } from "./types.js";

/** Approximate chars per token used to express text budgets in token units. */
export const LONG_CHAT_APPROX_CHARS_PER_TOKEN = 4;
/** Fixed session growth budget (tokens) before triggering in-place `/compact`. */
export const LONG_CHAT_SESSION_TOKEN_BUDGET = 48_000;
/** Same budget expressed as chars for the text counter. */
export const LONG_CHAT_SESSION_CHAR_LIMIT =
  LONG_CHAT_SESSION_TOKEN_BUDGET * LONG_CHAT_APPROX_CHARS_PER_TOKEN;
/** Adapter-reported usage growth budget (tokens), including tool traffic. */
export const LONG_CHAT_SESSION_USAGE_GROWTH_LIMIT = LONG_CHAT_SESSION_TOKEN_BUDGET;
/** Structured memory is refreshed at this cadence even without compaction. */
export const LONG_CHAT_MEMORY_UPDATE_MESSAGES = 20;
export const LONG_CHAT_MEMORY_UPDATE_CHARS = 8_000;
/** Bounded context assembled for a new session or a retrieval block. */
export const LONG_CHAT_WORKING_SET_MAX_CHARS = 8_000;
export const LONG_CHAT_AUTO_RETRIEVAL_MAX_CHARS = 2_000;
export const LONG_CHAT_SUMMARY_FANOUT = 6;
export const LONG_CHAT_RECENT_MESSAGES = 6;
export const LONG_CHAT_FACT_MAX_COUNT = 60;
const LONG_CHAT_SUMMARY_MAX_CHARS = 3_000;
const LONG_CHAT_NODE_MAX_CHARS = 4_000;
const LONG_CHAT_EXCERPT_CHARS = 300;
const LONG_CHAT_FACT_MAX_CHARS = 240;
const LONG_CHAT_SUMMARY_INDEX_MAX_NODES = 4;

export interface LongChatSummaryNode {
  id: string;
  level: number;
  count: number;
  text: string;
  createdAt: number;
}

export type LongChatFactKind = "decision" | "preference" | "todo" | "project" | "fact";

export interface LongChatMemoryFact {
  id: string;
  kind: LongChatFactKind;
  text: string;
  sourceMessageId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface LongChatMemory {
  version: 2;
  chatId: string;
  summaryNodes: LongChatSummaryNode[];
  facts: LongChatMemoryFact[];
  compactCount: number;
  lastSummarizedMessageId?: string;
  currentSessionStartMessageId?: string;
  sessionUsageBaseline?: number;
  updatedAt: number;
}

function safeChatFileStem(chatId: string): string {
  return chatId.replace(/[^a-zA-Z0-9._-]/g, "_") || "chat";
}

export function longChatMemoryPath(panelHome: string, chatId: string): string {
  return path.join(panelHome, "acp", "long-chat", `${safeChatFileStem(chatId)}.json`);
}

export function longChatMemoryMarkdownPath(panelHome: string, chatId: string): string {
  return path.join(panelHome, "acp", "long-chat", `${safeChatFileStem(chatId)}.md`);
}

export function createEmptyLongChatMemory(chatId: string): LongChatMemory {
  return {
    version: 2,
    chatId,
    summaryNodes: [],
    facts: [],
    compactCount: 0,
    updatedAt: Date.now()
  };
}

function isFactKind(value: unknown): value is LongChatFactKind {
  return (
    value === "decision" ||
    value === "preference" ||
    value === "todo" ||
    value === "project" ||
    value === "fact"
  );
}

export async function loadLongChatMemory(panelHome: string, chatId: string): Promise<LongChatMemory> {
  try {
    const raw = await fs.readFile(longChatMemoryPath(panelHome, chatId), "utf8");
    const parsed = JSON.parse(raw) as Partial<LongChatMemory>;
    if (!parsed || !Array.isArray(parsed.summaryNodes)) {
      return createEmptyLongChatMemory(chatId);
    }
    const facts = Array.isArray(parsed.facts)
      ? parsed.facts.filter(
          (fact): fact is LongChatMemoryFact =>
            Boolean(fact) &&
            typeof fact.id === "string" &&
            isFactKind(fact.kind) &&
            typeof fact.text === "string" &&
            typeof fact.createdAt === "number" &&
            typeof fact.updatedAt === "number"
        )
      : [];
    return {
      version: 2,
      chatId,
      summaryNodes: parsed.summaryNodes.filter(
        (node): node is LongChatSummaryNode =>
          Boolean(node) &&
          typeof node.id === "string" &&
          typeof node.level === "number" &&
          typeof node.count === "number" &&
          typeof node.text === "string" &&
          typeof node.createdAt === "number"
      ),
      facts,
      compactCount: typeof parsed.compactCount === "number" ? parsed.compactCount : 0,
      lastSummarizedMessageId:
        typeof parsed.lastSummarizedMessageId === "string" ? parsed.lastSummarizedMessageId : undefined,
      currentSessionStartMessageId:
        typeof parsed.currentSessionStartMessageId === "string"
          ? parsed.currentSessionStartMessageId
          : undefined,
      sessionUsageBaseline:
        typeof parsed.sessionUsageBaseline === "number" ? parsed.sessionUsageBaseline : undefined,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now()
    };
  } catch {
    return createEmptyLongChatMemory(chatId);
  }
}

export function renderLongChatMemoryMarkdown(memory: LongChatMemory): string {
  const nodes = [...memory.summaryNodes].sort(
    (a, b) => b.level - a.level || b.createdAt - a.createdAt
  );
  const facts = [...memory.facts].sort((a, b) => b.updatedAt - a.updatedAt);
  const lines = [
    "# Long Chat memory",
    "",
    `- Chat: ${memory.chatId}`,
    `- Compactions: ${memory.compactCount}`,
    `- Updated: ${new Date(memory.updatedAt).toISOString()}`,
    ""
  ];
  if (!facts.length) {
    lines.push("_No structured facts yet._");
  } else {
    lines.push("## Pinned facts", "");
    for (const fact of facts) {
      const source = fact.sourceMessageId ? ` · source ${fact.sourceMessageId}` : "";
      lines.push(`- [${fact.kind}] ${fact.text}${source} · ${new Date(fact.updatedAt).toISOString()}`);
    }
    lines.push("");
  }
  if (!nodes.length) {
    lines.push("_No summaries yet._");
  } else {
    lines.push("## Summaries (broadest first)", "");
    for (const node of nodes) {
      lines.push(`### L${node.level} · ${node.count} messages · ${new Date(node.createdAt).toISOString()}`, "");
      lines.push(node.text, "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export async function saveLongChatMemory(panelHome: string, memory: LongChatMemory): Promise<void> {
  const jsonPath = longChatMemoryPath(panelHome, memory.chatId);
  const markdownPath = longChatMemoryMarkdownPath(panelHome, memory.chatId);
  await fs.mkdir(path.dirname(jsonPath), { recursive: true });
  const tempPath = `${jsonPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  await fs.writeFile(tempPath, `${JSON.stringify(memory, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, jsonPath);
  await fs.writeFile(markdownPath, renderLongChatMemoryMarkdown(memory), "utf8");
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Deterministic extractive summary used for memory chunks. */
export function summarizeLongChatMessages(messages: AcpChatMessage[], maxChars = LONG_CHAT_SUMMARY_MAX_CHARS): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") {
      continue;
    }
    const text = collapseWhitespace(message.text);
    if (!text) {
      continue;
    }
    lines.push(`[${message.role}] ${truncateText(text, 500)}`);
  }
  if (!lines.length) {
    return "";
  }
  let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
  // Drop the oldest assistant lines first; keep user requests as long as possible.
  for (let index = 0; index < lines.length && total > maxChars; index += 1) {
    if (lines[index].startsWith("[assistant]")) {
      total -= lines[index].length + 1;
      lines[index] = "";
    }
  }
  const kept = lines.filter(Boolean);
  let joined = kept.join("\n");
  if (joined.length > maxChars) {
    joined = truncateText(joined, maxChars);
  }
  return joined;
}

export function appendSummaryNode(memory: LongChatMemory, text: string, count: number, now = Date.now()): void {
  if (!text.trim()) {
    return;
  }
  memory.summaryNodes.push({
    id: crypto.randomUUID(),
    level: 1,
    count,
    text: truncateText(text, LONG_CHAT_NODE_MAX_CHARS),
    createdAt: now
  });
  rollUpSummaryNodes(memory, now);
  memory.updatedAt = now;
}

/**
 * Recursive deterministic summarization for an already-summarized node text:
 * split into two halves, summarize each half to half the budget, then combine.
 * Both halves keep representation instead of dropping the tail.
 */
function summarizeSummaryText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const lines = text
    .split(/\n+/)
    .map(collapseWhitespace)
    .filter(Boolean);
  const halfBudget = Math.max(40, Math.floor((maxChars - 1) / 2));
  if (lines.length <= 1) {
    const headBudget = Math.max(1, Math.floor((maxChars - 1) * 0.6));
    const tailBudget = Math.max(1, maxChars - 1 - headBudget);
    return `${text.slice(0, headBudget).trimEnd()}…${text.slice(-tailBudget).trimStart()}`;
  }
  const mid = Math.ceil(lines.length / 2);
  const left = summarizeSummaryText(lines.slice(0, mid).join("\n"), halfBudget);
  const right = summarizeSummaryText(lines.slice(mid).join("\n"), halfBudget);
  return truncateText(`${left}\n${right}`, maxChars);
}

export function rollUpSummaryNodes(memory: LongChatMemory, now = Date.now()): void {
  while (true) {
    const counts = new Map<number, number>();
    for (const node of memory.summaryNodes) {
      counts.set(node.level, (counts.get(node.level) ?? 0) + 1);
    }
    let overflowLevel: number | undefined;
    for (const [level, count] of [...counts.entries()].sort((a, b) => a[0] - b[0])) {
      if (count > LONG_CHAT_SUMMARY_FANOUT) {
        overflowLevel = level;
        break;
      }
    }
    if (overflowLevel === undefined) {
      return;
    }
    const atLevel = memory.summaryNodes.filter((node) => node.level === overflowLevel);
    const batch = atLevel.slice(0, LONG_CHAT_SUMMARY_FANOUT);
    const batchIds = new Set(batch.map((node) => node.id));
    memory.summaryNodes = memory.summaryNodes.filter((node) => !batchIds.has(node.id));
    const separator = "\n---\n";
    const perChild = Math.max(
      120,
      Math.floor(
        (LONG_CHAT_NODE_MAX_CHARS - separator.length * Math.max(0, batch.length - 1)) / batch.length
      )
    );
    const childSummaries = batch.map((node) => summarizeSummaryText(node.text, perChild));
    let rolledUp = childSummaries.join(separator);
    if (rolledUp.length > LONG_CHAT_NODE_MAX_CHARS) {
      rolledUp = summarizeSummaryText(rolledUp, LONG_CHAT_NODE_MAX_CHARS);
    }
    memory.summaryNodes.push({
      id: crypto.randomUUID(),
      level: overflowLevel + 1,
      count: batch.reduce((sum, node) => sum + node.count, 0),
      text: rolledUp,
      createdAt: now
    });
  }
}

const FACT_PATTERNS: ReadonlyArray<readonly [LongChatFactKind, RegExp]> = [
  [
    "preference",
    /(?:偏好|喜欢|不喜欢|习惯|不要|别用|禁止|严禁|务必|prefer|always|never|avoid|must not|do not)/i
  ],
  ["decision", /(?:决定|选择|采用|改成|统一|定为|方案是|最终|chose|decided|we'll use|we will use)/i],
  ["todo", /(?:待办|TODO|待处理|后续|下次|以后|记得|remember|计划|follow[- ]?up|remaining|need to)/i],
  [
    "project",
    /(?:项目路径|仓库路径|工作目录|项目目录|repo path|project path|working directory|repository is|project is|located at|仓库是|项目是)/i
  ]
];

const FACT_KIND_PRIORITY: Record<LongChatFactKind, number> = {
  preference: 0,
  decision: 1,
  todo: 2,
  project: 3,
  fact: 4
};

function classifyFactSentence(sentence: string): LongChatFactKind {
  for (const [kind, pattern] of FACT_PATTERNS) {
    if (pattern.test(sentence)) {
      return kind;
    }
  }
  return "fact";
}

/**
 * Deterministic structured-memory extraction. Keeps explicit user sentences
 * that express decisions, preferences, TODOs or project facts.
 */
export function extractLongChatFacts(messages: AcpChatMessage[], now = Date.now()): LongChatMemoryFact[] {
  const facts: LongChatMemoryFact[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== "user") {
      continue;
    }
    const sentences = message.text
      .split(/\r?\n|[。！？!?；;]+/)
      .map(collapseWhitespace)
      .filter((sentence) => sentence.length >= 6);
    for (const sentence of sentences) {
      const kind = classifyFactSentence(sentence);
      if (kind === "fact") {
        continue;
      }
      const text = truncateText(sentence, LONG_CHAT_FACT_MAX_CHARS);
      const key = text.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      facts.push({
        id: crypto.randomUUID(),
        kind,
        text,
        sourceMessageId: message.id,
        createdAt: message.timestamp || now,
        updatedAt: message.timestamp || now
      });
    }
  }
  if (facts.length > 20) {
    facts.sort(
      (a, b) =>
        FACT_KIND_PRIORITY[a.kind] - FACT_KIND_PRIORITY[b.kind] || b.updatedAt - a.updatedAt
    );
    return facts.slice(0, 20);
  }
  return facts;
}

export function appendLongChatFacts(
  memory: LongChatMemory,
  messages: AcpChatMessage[],
  now = Date.now()
): void {
  const incoming = extractLongChatFacts(messages, now);
  for (const fact of incoming) {
    const existing = memory.facts.find((entry) => entry.text.toLowerCase() === fact.text.toLowerCase());
    if (existing) {
      if (fact.updatedAt >= existing.updatedAt) {
        existing.updatedAt = fact.updatedAt;
        if (fact.sourceMessageId) {
          existing.sourceMessageId = fact.sourceMessageId;
        }
      }
      continue;
    }
    memory.facts.push(fact);
  }
  if (memory.facts.length > LONG_CHAT_FACT_MAX_COUNT) {
    memory.facts = [...memory.facts]
      .sort(
        (a, b) =>
          FACT_KIND_PRIORITY[a.kind] - FACT_KIND_PRIORITY[b.kind] || b.updatedAt - a.updatedAt
      )
      .slice(0, LONG_CHAT_FACT_MAX_COUNT);
  }
  memory.updatedAt = now;
}

/** Messages that have not yet been folded into structured memory. */
export function selectUnsummarizedLongChatMessages(
  memory: LongChatMemory,
  messages: AcpChatMessage[]
): AcpChatMessage[] {
  let startIndex = 0;
  if (memory.lastSummarizedMessageId) {
    const index = messages.findIndex((entry) => entry.id === memory.lastSummarizedMessageId);
    if (index >= 0) {
      startIndex = index + 1;
    }
  }
  return messages
    .slice(startIndex)
    .filter((entry) => entry.role === "user" || entry.role === "assistant");
}

export function shouldUpdateLongChatMemory(messages: AcpChatMessage[]): boolean {
  if (!messages.length) {
    return false;
  }
  if (messages.length >= LONG_CHAT_MEMORY_UPDATE_MESSAGES) {
    return true;
  }
  const chars = messages.reduce((sum, message) => sum + message.text.length, 0);
  return chars >= LONG_CHAT_MEMORY_UPDATE_CHARS;
}

const LONG_CHAT_RARE_MAX_DF = 8;
const LONG_CHAT_VERY_RARE_MAX_DF = 2;
const LONG_CHAT_RARE_CJK_MIN_LENGTH = 4;
const LONG_CHAT_AND_MAX_HITS = 5;
const LONG_CHAT_ENTITY_RECENCY_MAX_BONUS = 1.5;
const LONG_CHAT_ENTITY_RECENCY_SCALE_MS = 60 * 24 * 60 * 60 * 1000;

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const PURE_CJK_RE = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/;

function isCjkTextTerm(term: string): boolean {
  return CJK_CHAR_RE.test(term) && !/[A-Za-z0-9]/.test(term);
}

function isPureCjkTerm(term: string): boolean {
  return PURE_CJK_RE.test(term);
}

function matchedConceptCount(matchedTerms: Iterable<string>, promptTerms: readonly string[]): number {
  const cjkRoots = promptTerms
    .filter(isCjkTextTerm)
    .sort((a, b) => b.length - a.length);
  const concepts = new Set<string>();
  for (const term of matchedTerms) {
    if (!isCjkTextTerm(term)) {
      concepts.add(term);
      continue;
    }
    concepts.add(cjkRoots.find((root) => root.includes(term)) ?? term);
  }
  return concepts.size;
}

function extractLongChatRecallTerms(query: string): RecallTerm[] {
  const seen = new Map<string, RecallTerm>();
  for (const entry of extractRecallTerms(query)) {
    const normalized = entry.term.trim().toLowerCase();
    if (!normalized) {
      continue;
    }
    const existing = seen.get(normalized);
    if (existing) {
      if (entry.isEntity) {
        existing.isEntity = true;
      }
      continue;
    }
    seen.set(normalized, { term: normalized, isEntity: entry.isEntity });
  }
  return [...seen.values()];
}

export function extractRetrievalTerms(query: string): string[] {
  return extractLongChatRecallTerms(query).map((entry) => entry.term);
}

interface LongChatTermStat {
  term: string;
  isEntity: boolean;
  df: number;
  weight: number;
}

function computeTermStats(messages: readonly AcpChatMessage[], terms: readonly RecallTerm[]): LongChatTermStat[] {
  const total = Math.max(1, messages.length);
  const lowered = messages.map((message) => message.text.toLowerCase());
  return terms.map((entry) => {
    const df = lowered.reduce((count, text) => count + (text.includes(entry.term) ? 1 : 0), 0);
    const idf = Math.log((total + 1) / (df + 1)) + 1;
    const boost = entry.isEntity ? 2.5 : entry.term.length >= 4 ? 1.5 : 1;
    return {
      term: entry.term,
      isEntity: entry.isEntity,
      df,
      weight: idf * boost
    };
  });
}

function isRareCjkStat(stat: LongChatTermStat): boolean {
  return (
    stat.df >= 1 &&
    stat.df <= LONG_CHAT_VERY_RARE_MAX_DF &&
    !isRecallStopword(stat.term) &&
    [...stat.term].length >= LONG_CHAT_RARE_CJK_MIN_LENGTH &&
    isPureCjkTerm(stat.term)
  );
}

interface ScoredLongChatMessage {
  message: AcpChatMessage;
  score: number;
  entityCount: number;
  conceptCount: number;
  matchedTerms: string[];
}

function selectRelevantMessages(
  messages: AcpChatMessage[],
  query: string,
  excludeIds: Set<string>,
  limit = 4
): ScoredLongChatMessage[] {
  const terms = extractLongChatRecallTerms(query);
  if (!terms.length) {
    return [];
  }
  const candidates = messages.filter(
    (message) =>
      (message.role === "user" || message.role === "assistant") &&
      !excludeIds.has(message.id)
  );
  if (!candidates.length) {
    return [];
  }

  const allowSingleRare = RECALL_CUE_RE.test(query);
  const stats = computeTermStats(candidates, terms);
  const rareStats = stats.filter((stat) => stat.df >= 1 && stat.df <= LONG_CHAT_RARE_MAX_DF);
  const promptTerms = terms.map((entry) => entry.term);

  const scoreMatches = (
    message: AcpChatMessage,
    matchedStats: readonly LongChatTermStat[]
  ): ScoredLongChatMessage => {
    const matchedTerms = [...matchedStats]
      .sort((a, b) => b.weight - a.weight)
      .map((stat) => stat.term);
    const conceptCount = matchedConceptCount(matchedTerms, promptTerms);
    const entityCount = matchedStats.filter((stat) => stat.isEntity).length;
    const score = matchedStats.reduce((sum, stat) => sum + stat.weight, 0);
    return { message, score, entityCount, conceptCount, matchedTerms };
  };

  const rareRanked: ScoredLongChatMessage[] = [];
  for (const message of candidates) {
    const lower = message.text.toLowerCase();
    const matchedStats = rareStats.filter((stat) => lower.includes(stat.term));
    if (!matchedStats.length) {
      continue;
    }
    const scored = scoreMatches(message, matchedStats);
    const matchesEntity = scored.entityCount > 0;
    const matchesRareCjk = matchedStats.some(isRareCjkStat);
    const matchesVeryRare = matchedStats.some(
      (stat) =>
        stat.df <= LONG_CHAT_VERY_RARE_MAX_DF &&
        (allowSingleRare || stat.term.length >= 5)
    );
    const keep =
      scored.conceptCount >= 2 ||
      matchesEntity ||
      matchesRareCjk ||
      matchesVeryRare;
    if (!keep) {
      continue;
    }
    rareRanked.push(scored);
  }

  // Multi-term AND fallback (mirrors core/search/recall.ts): when individual terms
  // are too common for the rarity gate, keep messages matching multiple distinct
  // query concepts if the intersection itself is selective.
  let pool = rareRanked;
  if (!pool.length) {
    const activeStats = stats.filter((stat) => stat.df >= 1);
    const queryConcepts = matchedConceptCount(
      activeStats.map((stat) => stat.term),
      promptTerms
    );
    if (queryConcepts >= 2) {
      const andMatches: ScoredLongChatMessage[] = [];
      for (const message of candidates) {
        const lower = message.text.toLowerCase();
        const matchedStats = activeStats.filter((stat) => lower.includes(stat.term));
        if (!matchedStats.length) {
          continue;
        }
        const scored = scoreMatches(message, matchedStats);
        if (scored.conceptCount >= Math.min(2, queryConcepts) && scored.conceptCount === queryConcepts) {
          andMatches.push(scored);
        }
      }
      if (andMatches.length > 0 && andMatches.length <= LONG_CHAT_AND_MAX_HITS) {
        pool = andMatches;
      }
    }
  }

  if (!pool.length) {
    return [];
  }

  const maxTimestamp = pool.reduce(
    (max, entry) => Math.max(max, Number(entry.message.timestamp) || 0),
    0
  );
  const rankScore = (entry: ScoredLongChatMessage): number => {
    let total = entry.score;
    if (entry.entityCount > 0 && maxTimestamp > 0) {
      const ageMs = Math.max(0, maxTimestamp - (Number(entry.message.timestamp) || 0));
      total +=
        LONG_CHAT_ENTITY_RECENCY_MAX_BONUS *
        Math.exp(-ageMs / LONG_CHAT_ENTITY_RECENCY_SCALE_MS);
    }
    return total;
  };

  pool.sort(
    (a, b) =>
      b.entityCount - a.entityCount ||
      b.conceptCount - a.conceptCount ||
      rankScore(b) - rankScore(a) ||
      b.message.timestamp - a.message.timestamp
  );
  return pool.slice(0, limit);
}

function snippetAroundTerms(text: string, terms: string[], maxChars: number): string {
  const normalized = collapseWhitespace(text);
  if (normalized.length <= maxChars) {
    return normalized;
  }
  const lower = normalized.toLowerCase();
  // Prefer anchoring on the highest-priority matched term (terms arrive sorted by weight desc).
  let bestIndex = -1;
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index >= 0) {
      bestIndex = index;
      break;
    }
  }
  if (bestIndex < 0) {
    return truncateText(normalized, maxChars);
  }
  const budget = Math.max(1, maxChars - 2);
  let start = Math.max(0, bestIndex - Math.floor(budget * 0.3));
  let end = Math.min(normalized.length, start + budget);
  if (end - start < budget) {
    start = Math.max(0, end - budget);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  const available = Math.max(1, maxChars - prefix.length - suffix.length);
  const slice = normalized.slice(start, Math.min(end, start + available));
  return `${prefix}${slice}${suffix}`;
}

function formatArchivedMessage(
  message: AcpChatMessage,
  maxChars = LONG_CHAT_EXCERPT_CHARS,
  terms?: string[]
): string {
  const text = terms?.length
    ? snippetAroundTerms(message.text, terms, maxChars)
    : truncateText(collapseWhitespace(message.text), maxChars);
  return `${message.role}: ${text}`;
}

function formatFact(fact: LongChatMemoryFact): string {
  return `- [${fact.kind}] ${truncateText(collapseWhitespace(fact.text), LONG_CHAT_FACT_MAX_CHARS)}`;
}

function archivedMessages(messages: AcpChatMessage[]): AcpChatMessage[] {
  return messages.filter(
    (message) => (message.role === "user" || message.role === "assistant") && message.text.trim()
  );
}

function selectSummaryIndexNodes(memory: LongChatMemory): LongChatSummaryNode[] {
  const sorted = [...memory.summaryNodes].sort(
    (a, b) => b.level - a.level || b.createdAt - a.createdAt
  );
  const selected: LongChatSummaryNode[] = [];
  const seenLevels = new Set<number>();
  for (const node of sorted) {
    if (seenLevels.has(node.level)) {
      continue;
    }
    seenLevels.add(node.level);
    selected.push(node);
    if (selected.length >= LONG_CHAT_SUMMARY_INDEX_MAX_NODES) {
      return selected;
    }
  }
  for (const node of sorted) {
    if (selected.includes(node)) {
      continue;
    }
    selected.push(node);
    if (selected.length >= LONG_CHAT_SUMMARY_INDEX_MAX_NODES) {
      break;
    }
  }
  return selected;
}

export interface AssembleLongChatContextInput {
  memory: LongChatMemory;
  archivedMessages: AcpChatMessage[];
  query: string;
  maxChars?: number;
}

/**
 * Build the bounded working set injected when a fresh Long Chat session starts:
 * pinned structured facts, a broad summary index, recent messages, and
 * query-relevant excerpts. Never includes the full transcript.
 */
export function assembleLongChatContext(input: AssembleLongChatContextInput): string {
  const maxChars = Math.max(1_000, input.maxChars ?? LONG_CHAT_WORKING_SET_MAX_CHARS);
  const lines: string[] = [];
  let used = 0;
  let sectionUsed = 0;
  let sectionLimit = maxChars;

  const pushLine = (line: string): boolean => {
    const cost = line.length + (lines.length ? 1 : 0);
    if (used + cost > maxChars || sectionUsed + cost > sectionLimit) {
      return false;
    }
    lines.push(line);
    used += cost;
    sectionUsed += cost;
    return true;
  };
  const pushText = (text: string): boolean => {
    const cost = text.length + (lines.length ? 1 : 0);
    const remaining = Math.min(maxChars - used, sectionLimit - sectionUsed) - (lines.length ? 1 : 0);
    if (cost > remaining) {
      if (remaining > 40) {
        lines.push(truncateText(text, remaining));
        used += remaining + 1;
        sectionUsed += remaining + 1;
      }
      return false;
    }
    lines.push(text);
    used += cost;
    sectionUsed += cost;
    return true;
  };

  sectionLimit = maxChars;
  pushLine("[Long Chat continuity]");
  pushLine(
    "This is a continuation of a long-running conversation. Only a bounded working set is provided: pinned structured facts, a summary index, recent messages and query-relevant excerpts. Call recall_history whenever exact earlier details matter."
  );

  const facts = [...input.memory.facts].sort(
    (a, b) => FACT_KIND_PRIORITY[a.kind] - FACT_KIND_PRIORITY[b.kind] || b.updatedAt - a.updatedAt
  );
  sectionUsed = 0;
  sectionLimit = Math.floor(maxChars * 0.3);
  if (facts.length) {
    pushLine("");
    pushLine("## Pinned facts");
    for (const fact of facts) {
      if (!pushLine(formatFact(fact))) {
        break;
      }
    }
  }

  const nodes = selectSummaryIndexNodes(input.memory);
  sectionUsed = 0;
  sectionLimit = Math.floor(maxChars * 0.15);
  if (nodes.length) {
    pushLine("");
    pushLine("## Summary index (details via recall_history)");
    for (const node of nodes) {
      if (!pushText(`[L${node.level} · ${node.count} messages]\n${node.text}`)) {
        break;
      }
    }
  }

  const archived = archivedMessages(input.archivedMessages);
  const recent = archived.slice(-LONG_CHAT_RECENT_MESSAGES);
  const recentIds = new Set(recent.map((message) => message.id));
  sectionUsed = 0;
  sectionLimit = Math.floor(maxChars * 0.25);
  if (recent.length) {
    pushLine("");
    pushLine("## Recent messages");
    for (let index = 0; index < recent.length; index += 1) {
      const message = recent[index];
      // Preserve the latest 2 messages up to 500 chars so multi-stage dispatch
      // instructions and task handoff summaries survive rollover intact.
      const limitChars = index >= recent.length - 2 ? 500 : 200;
      if (!pushLine(formatArchivedMessage(message, limitChars))) {
        break;
      }
    }
  }

  const relevant = selectRelevantMessages(archived, input.query, recentIds);
  sectionUsed = 0;
  sectionLimit = maxChars;
  if (relevant.length) {
    pushLine("");
    pushLine("## Relevant earlier messages");
    for (const entry of relevant) {
      if (!pushLine(formatArchivedMessage(entry.message, LONG_CHAT_EXCERPT_CHARS, entry.matchedTerms))) {
        break;
      }
    }
  }

  const assembled = lines.join("\n");
  if (assembled.length <= maxChars) {
    return assembled;
  }
  const marker = "\n[working set truncated]";
  return `${assembled.slice(0, Math.max(0, maxChars - marker.length)).trimEnd()}${marker}`;
}

export interface LongChatRetrievalInput {
  memory: LongChatMemory;
  archivedMessages: AcpChatMessage[];
  query: string;
  maxChars?: number;
}

/**
 * Small per-turn retrieval block for messages that are outside the current
 * session context. Injected automatically before the user's message when it
 * matches older history or structured facts.
 */
export function buildLongChatRetrievalContext(input: LongChatRetrievalInput): string | undefined {
  const maxChars = Math.max(400, input.maxChars ?? LONG_CHAT_AUTO_RETRIEVAL_MAX_CHARS);
  const terms = extractLongChatRecallTerms(input.query);
  if (!terms.length) {
    return undefined;
  }
  const archived = archivedMessages(input.archivedMessages);
  if (!archived.length) {
    return undefined;
  }
  const relevant = selectRelevantMessages(archived, input.query, new Set(), 4);
  const allowSingleRare = RECALL_CUE_RE.test(input.query);
  const stats = computeTermStats(archived, terms);
  const promptTerms = terms.map((entry) => entry.term);
  const factEligibleStats = stats.filter(
    (stat) =>
      stat.df <= LONG_CHAT_RARE_MAX_DF &&
      (stat.isEntity ||
        isRecallEntityTerm(stat.term) ||
        stat.df <= LONG_CHAT_VERY_RARE_MAX_DF ||
        allowSingleRare ||
        isRareCjkStat(stat))
  );
  const matchingFacts = [...input.memory.facts]
    .map((fact) => {
      const lower = fact.text.toLowerCase();
      const matched = factEligibleStats.filter((stat) => lower.includes(stat.term));
      const conceptCount = matchedConceptCount(
        matched.map((stat) => stat.term),
        promptTerms
      );
      const entityCount = matched.filter((stat) => stat.isEntity).length;
      const keep =
        conceptCount >= 2 ||
        entityCount > 0 ||
        matched.some(isRareCjkStat) ||
        matched.some(
          (stat) =>
            stat.df <= LONG_CHAT_VERY_RARE_MAX_DF &&
            (allowSingleRare || stat.term.length >= 5)
        );
      return {
        fact,
        keep,
        entityCount,
        conceptCount,
        score: matched.reduce((sum, stat) => sum + stat.weight, 0)
      };
    })
    .filter((entry) => entry.keep)
    .sort(
      (a, b) =>
        b.entityCount - a.entityCount ||
        b.conceptCount - a.conceptCount ||
        b.score - a.score ||
        b.fact.updatedAt - a.fact.updatedAt
    )
    .slice(0, 3)
    .map((entry) => entry.fact);
  if (!relevant.length && !matchingFacts.length) {
    return undefined;
  }
  const lines = [
    "[Long Chat auto-retrieval]",
    "Potentially relevant earlier context retrieved for this question (use recall_history for exact details):"
  ];
  for (const fact of matchingFacts) {
    lines.push(formatFact(fact));
  }
  for (const entry of relevant) {
    lines.push(formatArchivedMessage(entry.message, LONG_CHAT_EXCERPT_CHARS, entry.matchedTerms));
  }
  const text = lines.join("\n");
  return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…` : text;
}

export interface CompactCheckInput {
  sessionCharCount: number;
  usageGrowthTokens?: number;
}

export function shouldCompactLongChat(input: CompactCheckInput): boolean {
  if (input.sessionCharCount >= LONG_CHAT_SESSION_CHAR_LIMIT) {
    return true;
  }
  return (
    typeof input.usageGrowthTokens === "number" &&
    input.usageGrowthTokens >= LONG_CHAT_SESSION_USAGE_GROWTH_LIMIT
  );
}

export function buildLongChatCompactCommand(): string {
  return "/compact Preserve active pipelineIds, pipeline titles, statuses, authorizedPlans, activeWorkerIds, task_ids, outputFile paths, pending decisionIds, user preferences, decisions, and pending TODOs.";
}

export function isLongChatCompactSkipped(replyText: string): boolean {
  return /\bnothing to compact\b/i.test(replyText);
}

export function isLongChatCompactError(replyText: string): boolean {
  const trimmed = replyText.trim();
  if (!trimmed) {
    return false;
  }
  return (
    /^\s*error\s*:/i.test(trimmed) ||
    /^(?:compaction|compact)\s+(?:is\s+)?not supported\b/i.test(trimmed) ||
    /\b(unknown command|compaction failed|failed to compact|cannot compact|unable to compact|invalid command)\b/i.test(
      trimmed
    )
  );
}
