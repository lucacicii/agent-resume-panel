import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  RECALL_CUE_RE,
  extractRecallTerms,
  isRecallEntityTerm,
  loadAcpThreadMessages,
  querySessionRecall,
  searchIndexDbPath,
  type AcpThreadStoreMessage,
  type RecallTerm
} from "@agent-resume/core";

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const SNIPPET_CHARS = 240;
const SNIPPET_LEAD_CHARS = 80;
const RELATED_SNIPPET_CHARS = 200;
const CJK_RUN_MAX_CHARS = 4;

const QUERY_STOPWORDS: Record<string, true> = {
  the: true, and: true, for: true, that: true, this: true, with: true, have: true, has: true,
  you: true, your: true, are: true, was: true, were: true, how: true, what: true, when: true,
  where: true, which: true, who: true, why: true, can: true, could: true, would: true,
  should: true, please: true, thanks: true, about: true, into: true, from: true, not: true,
  but: true, all: true, any: true, does: true, did: true, done: true, just: true, like: true,
  look: true, see: true, check: true, is: true, it: true, we: true, me: true, my: true,
  our: true, to: true, of: true, in: true, on: true, at: true, by: true, or: true, if: true,
  then: true, than: true, so: true, do: true, an: true, a: true, these: true, those: true,
  there: true, here: true,
  之前: true, 以前: true, 上次: true, 上一回: true, 记得: true, 回忆: true, 聊过: true,
  说过: true, 那个: true, 这个: true, 帮我: true, 请问: true, 一下: true, 怎么: true,
  如何: true, 什么: true, 哪里: true, 时候: true, 我们: true, 你们: true, 他们: true,
  然后: true, 可以: true, 需要: true, 现在: true
};

export interface LongChatThreadMessage extends AcpThreadStoreMessage {
  role?: string;
  text?: string;
  thinking?: string;
  toolCalls?: Array<{ title?: string; status?: string }>;
}

export interface LongChatHistoryHit {
  messageId: string;
  role: string;
  timestamp: number;
  timestampIso: string;
  snippet: string;
  matchedTerms: string[];
  score: number;
}

function jsonResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload)
      }
    ]
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }]
  };
}

function buildSearchTermEntries(query: string): RecallTerm[] {
  const terms = new Map<string, RecallTerm>();
  const add = (raw: string, isEntity: boolean) => {
    const term = raw.trim().toLowerCase();
    if (!term || QUERY_STOPWORDS[term]) {
      return;
    }
    const existing = terms.get(term);
    if (existing) {
      if (isEntity) {
        existing.isEntity = true;
      }
      return;
    }
    terms.set(term, { term, isEntity });
  };
  for (const entry of extractRecallTerms(query)) {
    add(entry.term, entry.isEntity);
  }
  for (const match of query.match(/[A-Za-z0-9][A-Za-z0-9._/+-]*/g) ?? []) {
    if (match.length >= 2) {
      add(match, isRecallEntityTerm(match));
    }
  }
  // Short CJK content words such as 报错/弹窗 are treated as stopwords by the
  // proactive hook's term extractor, but they are valuable inside explicit Long Chat recall.
  for (const match of query.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (match.length >= 2 && match.length <= CJK_RUN_MAX_CHARS) {
      add(match, false);
    }
  }
  if (terms.size === 0) {
    const fallback = query.trim().toLowerCase();
    if (fallback) {
      terms.set(fallback, { term: fallback, isEntity: isRecallEntityTerm(fallback) });
    }
  }
  return [...terms.values()];
}

function buildSearchTerms(query: string): string[] {
  return buildSearchTermEntries(query).map((entry) => entry.term);
}

function isCjkTextTerm(term: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(term) && !/[A-Za-z0-9]/.test(term);
}

function matchedConceptCount(matchedTerms: Iterable<string>, promptTerms: readonly string[]): number {
  const cjkRoots = promptTerms.filter(isCjkTextTerm).sort((a, b) => b.length - a.length);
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

function messageSearchText(message: LongChatThreadMessage): string {
  const parts: string[] = [];
  if (typeof message.text === "string" && message.text.trim()) {
    parts.push(message.text);
  }
  if (Array.isArray(message.toolCalls)) {
    for (const call of message.toolCalls) {
      if (typeof call?.title === "string" && call.title.trim()) {
        parts.push(call.title);
      }
    }
  }
  return parts.join("\n");
}

function makeSnippet(source: string, matchedTerms: readonly string[], maxChars: number): string {
  const normalized = source.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  const lower = normalized.toLowerCase();
  let index = -1;
  for (const term of matchedTerms) {
    const found = lower.indexOf(term);
    if (found >= 0) {
      index = found;
      break;
    }
  }
  const start = index > SNIPPET_LEAD_CHARS ? index - SNIPPET_LEAD_CHARS : 0;
  const end = Math.min(normalized.length, start + maxChars);
  const body = normalized.slice(start, end);
  return `${start > 0 ? "…" : ""}${body}${end < normalized.length ? "…" : ""}`;
}

function formatIso(timestamp: number): string {
  return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : "";
}

export interface SearchLongChatOptions {
  limit?: number;
  offset?: number;
  before?: number;
  after?: number;
}

export interface SearchLongChatResult {
  hits: LongChatHistoryHit[];
  totalHits: number;
  offset: number;
  hasMore: boolean;
}

function parseTimeBound(value: string | number | undefined): number | undefined {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Keyword-recall over the persisted transcript of one Long Chat. Reads the ACP
 * thread JSONL directly so matches are never limited by search-index sync lag
 * or by the current model context window.
 */
export function searchLongChatMessagesDetailed(
  messages: readonly LongChatThreadMessage[],
  query: string,
  options: SearchLongChatOptions = {}
): SearchLongChatResult {
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const termEntries = buildSearchTermEntries(query);
  if (termEntries.length === 0) {
    return { hits: [], totalHits: 0, offset, hasMore: false };
  }
  const promptTerms = termEntries.map((entry) => entry.term);

  const candidates: Array<{ message: LongChatThreadMessage; searchText: string; lower: string; timestamp: number }> = [];
  for (const message of messages) {
    const timestamp =
      typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : 0;
    if (options.after !== undefined && timestamp < options.after) {
      continue;
    }
    if (options.before !== undefined && timestamp > options.before) {
      continue;
    }
    const searchText = messageSearchText(message);
    if (!searchText.trim()) {
      continue;
    }
    candidates.push({ message, searchText, lower: searchText.toLowerCase(), timestamp });
  }

  const totalDocs = Math.max(1, candidates.length);
  const weights = new Map<string, number>();
  for (const entry of termEntries) {
    const df = candidates.reduce((count, candidate) => count + (candidate.lower.includes(entry.term) ? 1 : 0), 0);
    const idf = Math.log((totalDocs + 1) / (df + 1)) + 1;
    const boost = entry.isEntity ? 2.5 : entry.term.length >= 4 ? 1.5 : 1;
    weights.set(entry.term, idf * boost);
  }

  const hits: Array<LongChatHistoryHit & { entityCount: number; conceptCount: number }> = [];
  for (const { message, searchText, lower, timestamp } of candidates) {
    const matchedEntries = termEntries.filter((entry) => lower.includes(entry.term));
    if (matchedEntries.length === 0) {
      continue;
    }
    const matchedTerms = [...matchedEntries]
      .sort((a, b) => (weights.get(b.term) ?? 1) - (weights.get(a.term) ?? 1))
      .map((entry) => entry.term);
    const entityCount = matchedEntries.filter((entry) => entry.isEntity).length;
    const conceptCount = matchedConceptCount(matchedTerms, promptTerms);
    const score = Number(
      matchedEntries.reduce((sum, entry) => sum + (weights.get(entry.term) ?? 1), 0).toFixed(4)
    );
    hits.push({
      messageId: message.id,
      role: message.role ?? "unknown",
      timestamp,
      timestampIso: formatIso(timestamp),
      snippet: makeSnippet(message.text?.trim() ? message.text : searchText, matchedTerms, SNIPPET_CHARS),
      matchedTerms,
      score,
      entityCount,
      conceptCount
    });
  }
  hits.sort(
    (a, b) =>
      b.entityCount - a.entityCount ||
      b.conceptCount - a.conceptCount ||
      b.score - a.score ||
      b.timestamp - a.timestamp
  );
  const page = hits
    .slice(offset, offset + limit)
    .map(({ entityCount: _e, conceptCount: _c, ...hit }) => hit);
  return {
    hits: page,
    totalHits: hits.length,
    offset,
    hasMore: offset + page.length < hits.length
  };
}

export function searchLongChatMessages(
  messages: readonly LongChatThreadMessage[],
  query: string,
  limit = DEFAULT_LIMIT
): LongChatHistoryHit[] {
  return searchLongChatMessagesDetailed(messages, query, { limit }).hits;
}

function recallRelatedSessions(panelHome: string, chatId: string, query: string, limit: number) {
  const terms = buildSearchTermEntries(query);
  if (terms.length === 0) {
    return [];
  }
  const recall = querySessionRecall({
    indexDbPath: searchIndexDbPath(panelHome),
    terms,
    limit: Math.max(1, Math.min(limit, MAX_LIMIT)),
    currentSessionId: chatId,
    allowSingleRare: RECALL_CUE_RE.test(query)
  });
  if (!recall) {
    return [];
  }
  return recall.hits.map((hit) => ({
    provider: hit.provider,
    sessionId: hit.id,
    title: hit.title,
    projectPath: hit.projectPath,
    ...(hit.branch ? { branch: hit.branch } : {}),
    updatedAtIso: formatIso(hit.updatedAt),
    snippet: makeSnippet(
      hit.snippet ?? hit.lastAssistantSnippet ?? hit.summary ?? hit.title,
      hit.matchedTerms,
      RELATED_SNIPPET_CHARS
    ),
    matchedTerms: hit.matchedTerms
  }));
}

/**
 * Long Chat-only recall tool. Registered alongside dispatch tools when the MCP
 * process is attached to a Long Chat ACP session.
 */
export function registerRecallTools(server: McpServer, options: { panelHome: string; chatId: string }): void {
  const { panelHome, chatId } = options;

  server.registerTool(
    "recall_history",
    {
      title: "Recall earlier conversation details",
      description:
        "Search the full persisted history of this Long Chat (every earlier message, regardless of what remains in your context window) by IDF-weighted keywords, with pagination (offset) and optional time bounds (after/before). Also optionally searches other indexed coding-agent sessions and ACP chats. Use this whenever the user references something discussed earlier or you need a detail that may have scrolled out of context; do not guess or say you do not remember before calling it. Call recall_get_message({ message_id }) whenever a hit's snippet is truncated and you need the full message text.",
      inputSchema: {
        query: z.string().min(1).describe("Keywords or phrase describing what to recall (synonyms, file names, task ids, Chinese or English)."),
        scope: z
          .enum(["chat", "all"])
          .optional()
          .describe("'chat' (default) searches this Long Chat's persisted transcript only; 'all' also searches other indexed sessions/ACP chats."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .optional()
          .describe(`Max hits to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Number of ranked hits to skip for pagination (default 0)."),
        after: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Only include messages at or after this ISO timestamp or epoch ms."),
        before: z
          .union([z.string(), z.number()])
          .optional()
          .describe("Only include messages at or before this ISO timestamp or epoch ms.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const query = input.query.trim();
      if (!query) {
        return errorResult("query must not be empty.");
      }
      const scope = input.scope ?? "chat";
      const limit = input.limit ?? DEFAULT_LIMIT;
      const offset = input.offset ?? 0;
      const after = parseTimeBound(input.after);
      const before = parseTimeBound(input.before);
      let messages: LongChatThreadMessage[];
      try {
        messages = await loadAcpThreadMessages<LongChatThreadMessage>(panelHome, chatId);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
      const result = searchLongChatMessagesDetailed(messages, query, { limit, offset, after, before });
      const payload: Record<string, unknown> = {
        scope,
        query,
        terms: buildSearchTerms(query),
        totalMessages: messages.length,
        totalHits: result.totalHits,
        offset: result.offset,
        hasMore: result.hasMore,
        hits: result.hits,
        ...(result.hits.length
          ? { messageHint: "Call recall_get_message({ message_id }) to read any truncated hit in full." }
          : {})
      };
      if (scope === "all") {
        payload.relatedSessions = recallRelatedSessions(panelHome, chatId, query, limit);
        payload.hint =
          "If the global agent-resume MCP server is enabled, call get_session({ provider, sessionId }) to read a related session's transcript.";
      }
      return jsonResult(payload);
    }
  );

  server.registerTool(
    "recall_get_message",
    {
      title: "Read a recalled Long Chat message",
      description:
        "Fetch the full stored text of one message in this Long Chat by messageId (as returned by recall_history). Use when a recall snippet is truncated and you need the complete earlier message.",
      inputSchema: {
        message_id: z.string().min(1).describe("messageId returned by recall_history.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      let messages: LongChatThreadMessage[];
      try {
        messages = await loadAcpThreadMessages<LongChatThreadMessage>(panelHome, chatId);
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
      }
      const message = messages.find((entry) => entry.id === input.message_id);
      if (!message) {
        return errorResult(`Message ${input.message_id} was not found in this Long Chat.`);
      }
      return jsonResult({
        messageId: message.id,
        role: message.role ?? "unknown",
        timestamp: message.timestamp ?? 0,
        timestampIso: formatIso(message.timestamp ?? 0),
        text: message.text ?? "",
        ...(message.thinking ? { thinking: message.thinking } : {}),
        ...(message.toolCalls ? { toolCalls: message.toolCalls } : {})
      });
    }
  );
}
