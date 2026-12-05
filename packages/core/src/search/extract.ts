import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseNoteDocument } from "../notes/frontmatter";
import { escapeSqlLiteral, runSqliteReadOnlyJson } from "../sqlite";
import { candidateAgyRoots } from "../transcript/agyRoots";
import {
  extractTextFromContent,
  isConversationPreviewText,
  isUserOrAssistantRole
} from "../transcript/text";

export const DEFAULT_MAX_BODY_CHARS = 512_000;
const MAX_SINGLE_TURN_CHARS = 64_000;
const DEFAULT_MAX_CJK_BIGRAMS = 6_000;
const DEFAULT_LAST_ASSISTANT_SNIPPET_CHARS = 360;

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const METADATA_BLOCK_RE =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONVERSATION_HISTORY|SYSTEM_MESSAGE|PLAN)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONVERSATION_HISTORY|SYSTEM_MESSAGE|PLAN)>/gi;

export interface ParsedTranscriptRefs {
  kind: "jsonl" | "sqlite" | "acp" | "proxy" | "unavailable";
  dialect?: "opencode" | "alma";
  paths?: string[];
  dbPath?: string;
  sessionId?: string;
  threadPath?: string;
}

export interface SessionTurn {
  /** 1-based sequential turn index within the session. */
  index: number;
  role: "user" | "assistant";
  text: string;
  timestampMs?: number;
}

export function parseTranscriptRefsJson(raw: string | null | undefined): ParsedTranscriptRefs | undefined {
  if (!raw?.trim()) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(raw) as ParsedTranscriptRefs;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function statSignature(filePaths: string[]): Promise<string> {
  const parts: string[] = [];
  for (const filePath of filePaths) {
    try {
      const st = await fs.stat(filePath);
      parts.push(`${filePath}:${Math.floor(st.mtimeMs)}:${st.size}`);
    } catch {
      parts.push(`${filePath}:missing`);
    }
  }
  return parts.join("|");
}

export function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw > 1e12) return Math.floor(raw);
    if (raw > 1e9) return Math.floor(raw * 1000);
    return undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        if (num > 1e12) return Math.floor(num);
        if (num > 1e9) return Math.floor(num * 1000);
      }
      return undefined;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return undefined;
}

function isCjkCodePoint(code: number): boolean {
  return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf);
}

export function isCjkBigramTerm(term: string): boolean {
  if (term.length !== 2) {
    return false;
  }
  return isCjkCodePoint(term.charCodeAt(0)) && isCjkCodePoint(term.charCodeAt(1));
}

export function extractUniqueCjkBigrams(text: string, maxBigrams = DEFAULT_MAX_CJK_BIGRAMS): string {
  if (!text) {
    return "";
  }
  const bigrams = new Set<string>();
  const len = text.length;
  for (let i = 0; i < len - 1; i++) {
    const c1 = text.charCodeAt(i);
    if (!isCjkCodePoint(c1)) {
      continue;
    }
    const c2 = text.charCodeAt(i + 1);
    if (!isCjkCodePoint(c2)) {
      i++;
      continue;
    }
    bigrams.add(text.slice(i, i + 2));
    if (bigrams.size >= maxBigrams) {
      break;
    }
  }
  return bigrams.size > 0 ? [...bigrams].join(" ") : "";
}

export function turnsToBodyText(
  turns: readonly SessionTurn[],
  maxChars = DEFAULT_MAX_BODY_CHARS
): string {
  const chunks: string[] = [];
  let totalLen = 0;
  for (const turn of turns) {
    const remaining = maxChars - totalLen;
    if (remaining <= 0) {
      break;
    }
    const slice = turn.text.length > remaining ? turn.text.slice(0, remaining) : turn.text;
    chunks.push(slice);
    totalLen += slice.length + 1;
  }
  return chunks.join("\n");
}

export function extractLastAssistantSnippet(
  turns: readonly SessionTurn[],
  maxChars = DEFAULT_LAST_ASSISTANT_SNIPPET_CHARS
): string {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.role !== "assistant") {
      continue;
    }
    const normalized = turn.text.replace(/\s+/g, " ").trim();
    if (!normalized) {
      continue;
    }
    if (normalized.length <= maxChars) {
      return normalized;
    }
    const headLen = Math.floor(maxChars * 0.5);
    const tailLen = Math.max(40, maxChars - headLen - 3);
    return `${normalized.slice(0, headLen).trimEnd()} … ${normalized.slice(-tailLen).trimStart()}`;
  }
  return "";
}

export function extractEarliestTurnTimestampMs(turns: readonly SessionTurn[]): number {
  for (const turn of turns) {
    if (turn.timestampMs && turn.timestampMs > 0) {
      return turn.timestampMs;
    }
  }
  return 0;
}

function pushCleanTurn(
  turns: SessionTurn[],
  role: "user" | "assistant",
  rawText: string,
  timestampMs?: number
): void {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  if (!cleaned || !isConversationPreviewText(cleaned)) {
    return;
  }
  const text = cleaned.length > MAX_SINGLE_TURN_CHARS ? cleaned.slice(0, MAX_SINGLE_TURN_CHARS) : cleaned;
  turns.push({
    index: turns.length + 1,
    role,
    text,
    ...(timestampMs ? { timestampMs } : {})
  });
}

export async function extractJsonlFilesTurns(
  filePaths: string[],
  provider: string
): Promise<SessionTurn[]> {
  const turns: SessionTurn[] = [];

  for (const filePath of filePaths) {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const extracted = extractJsonlRowTurn(row, provider);
      if (extracted) {
        pushCleanTurn(turns, extracted.role, extracted.text, extracted.timestampMs);
      }
    }
  }

  return turns;
}

export async function extractJsonlFilesConversationText(
  filePaths: string[],
  provider: string,
  maxChars = DEFAULT_MAX_BODY_CHARS
): Promise<string> {
  const turns = await extractJsonlFilesTurns(filePaths, provider);
  return turnsToBodyText(turns, maxChars);
}

function extractJsonlRowTurn(
  row: Record<string, unknown>,
  provider: string
): { role: "user" | "assistant"; text: string; timestampMs?: number } | null {
  if (provider === "chat") {
    const role = row.role;
    if (!isUserOrAssistantRole(role)) {
      return null;
    }
    const text =
      typeof row.text === "string" && row.text.trim() ? row.text : extractTextFromContent(row.content);
    if (!text) return null;
    return {
      role,
      text,
      timestampMs: parseTimestampMs(row.timestamp ?? row.createdAt ?? row.created_at)
    };
  }

  if (provider === "codex") {
    if (row.type !== "response_item" || !row.payload || typeof row.payload !== "object") {
      return null;
    }
    const payload = row.payload as Record<string, unknown>;
    if (payload.type !== "message" || !isUserOrAssistantRole(payload.role)) {
      return null;
    }
    const text = extractTextFromContent(payload.content);
    if (!text) return null;
    return {
      role: payload.role,
      text,
      timestampMs: parseTimestampMs(row.timestamp ?? payload.timestamp)
    };
  }

  if (provider === "claude") {
    if (row.isMeta || (row.type !== "user" && row.type !== "assistant")) {
      return null;
    }
    const msg = row.message as Record<string, unknown> | undefined;
    const text = extractTextFromContent(msg?.content);
    if (!text) return null;
    return {
      role: row.type,
      text,
      timestampMs: parseTimestampMs(row.timestamp ?? msg?.timestamp)
    };
  }

  if (provider === "pi" || provider === "prime" || provider === "omp") {
    if (row.type !== "message" || !row.message || typeof row.message !== "object") {
      return null;
    }
    const msg = row.message as Record<string, unknown>;
    if (!isUserOrAssistantRole(msg.role)) {
      return null;
    }
    const text = extractTextFromContent(msg.content);
    if (!text) return null;
    return {
      role: msg.role,
      text,
      timestampMs: parseTimestampMs(row.timestamp ?? msg.timestamp)
    };
  }

  if (provider === "grok") {
    const role = row.type ?? row.role;
    if (!isUserOrAssistantRole(role)) {
      return null;
    }
    const text = extractTextFromContent(row.content);
    if (!text) return null;
    return {
      role,
      text,
      timestampMs: parseTimestampMs(row.timestamp ?? row.created_at)
    };
  }

  if (provider === "cursor") {
    if (!isUserOrAssistantRole(row.role)) {
      return null;
    }
    const msg = row.message as Record<string, unknown> | undefined;
    const text = extractTextFromContent(msg?.content);
    if (!text) return null;
    return {
      role: row.role,
      text,
      timestampMs: parseTimestampMs(row.timestamp ?? msg?.timestamp)
    };
  }

  // Generic fallback for unknown JSONL formats
  const role = row.role ?? row.type;
  if (isUserOrAssistantRole(role)) {
    const msg = row.message as Record<string, unknown> | undefined;
    const text = extractTextFromContent(msg?.content ?? row.content ?? row.text);
    if (!text) return null;
    return {
      role,
      text,
      timestampMs: parseTimestampMs(row.timestamp ?? msg?.timestamp ?? row.created_at)
    };
  }
  return null;
}

export async function resolveAgySessionLogFiles(
  antigravityHome: string,
  sessionId: string
): Promise<string[]> {
  if (!sessionId || path.basename(sessionId) !== sessionId) {
    return [];
  }
  for (const root of candidateAgyRoots(antigravityHome)) {
    const logsDir = path.join(root, "brain", sessionId, ".system_generated", "logs");
    const full = path.join(logsDir, "transcript_full.jsonl");
    const compact = path.join(logsDir, "transcript.jsonl");
    const existing: string[] = [];
    for (const candidate of [compact, full]) {
      try {
        await fs.access(candidate);
        existing.push(candidate);
      } catch {
        // missing
      }
    }
    if (existing.length > 0) {
      return existing;
    }
  }
  return [];
}

interface AgyLogRow {
  type?: string;
  step_index?: number;
  content?: string | null;
  timestamp?: unknown;
  created_at?: unknown;
}

export async function extractAgyTurns(logFiles: string[]): Promise<SessionTurn[]> {
  const byStep = new Map<number, AgyLogRow>();
  for (const filePath of logFiles) {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const row = JSON.parse(trimmed) as AgyLogRow;
        if (typeof row.step_index === "number") {
          byStep.set(row.step_index, row);
        }
      } catch {
        // skip malformed line
      }
    }
  }

  const turns: SessionTurn[] = [];
  for (const step of [...byStep.keys()].sort((a, b) => a - b)) {
    const row = byStep.get(step)!;
    const ts = parseTimestampMs(row.timestamp ?? row.created_at);
    if (row.type === "USER_INPUT") {
      const raw = row.content ?? "";
      const match = USER_REQUEST_RE.exec(raw);
      const text = match ? match[1].trim() : raw.replace(METADATA_BLOCK_RE, "").trim();
      if (text) {
        pushCleanTurn(turns, "user", text, ts);
      }
    } else if (row.type === "PLANNER_RESPONSE") {
      const text = (row.content ?? "").trim();
      if (text) {
        pushCleanTurn(turns, "assistant", text, ts);
      }
    }
  }
  return turns;
}

export async function extractAgyConversationText(
  logFiles: string[],
  maxChars = DEFAULT_MAX_BODY_CHARS
): Promise<string> {
  const turns = await extractAgyTurns(logFiles);
  return turnsToBodyText(turns, maxChars);
}

export async function loadAgyHistoryFallbackMap(
  antigravityHome: string
): Promise<Map<string, string>> {
  const result = new Map<string, string[]>();
  for (const root of candidateAgyRoots(antigravityHome)) {
    const historyPath = path.join(root, "history.jsonl");
    let raw: string;
    try {
      raw = await fs.readFile(historyPath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as { conversationId?: string; display?: string };
        if (row.conversationId && typeof row.display === "string" && row.display.trim()) {
          const list = result.get(row.conversationId) ?? [];
          list.push(row.display.trim());
          result.set(row.conversationId, list);
        }
      } catch {
        // ignore
      }
    }
  }
  const joined = new Map<string, string>();
  for (const [id, list] of result.entries()) {
    joined.set(id, list.join("\n"));
  }
  return joined;
}

export async function extractOpenCodeTurnsMap(
  dbPath: string,
  sessionIds: string[]
): Promise<Map<string, SessionTurn[]>> {
  const out = new Map<string, SessionTurn[]>();
  if (!sessionIds.length) {
    return out;
  }

  const CHUNK = 80;
  for (let i = 0; i < sessionIds.length; i += CHUNK) {
    const slice = sessionIds.slice(i, i + CHUNK);
    const idList = slice.map((id) => `'${escapeSqlLiteral(id)}'`).join(",");
    let messages: Array<{ id: string; session_id: string; data: string; time_created?: unknown }>;
    let parts: Array<{ message_id: string; session_id: string; data: string }>;
    try {
      messages = await runSqliteReadOnlyJson<{
        id: string;
        session_id: string;
        data: string;
        time_created?: unknown;
      }>(
        dbPath,
        `SELECT id, session_id, data, time_created FROM message WHERE session_id IN (${idList}) ORDER BY time_created ASC;`
      );
      parts = await runSqliteReadOnlyJson<{ message_id: string; session_id: string; data: string }>(
        dbPath,
        `SELECT message_id, session_id, data FROM part WHERE session_id IN (${idList}) ORDER BY time_created ASC;`
      );
    } catch {
      continue;
    }

    const partsByMessage = new Map<string, string[]>();
    for (const part of parts) {
      try {
        const payload = JSON.parse(part.data) as { type?: string; text?: string };
        if (payload.type === "text" && typeof payload.text === "string" && payload.text.trim()) {
          const list = partsByMessage.get(part.message_id) ?? [];
          list.push(payload.text.trim());
          partsByMessage.set(part.message_id, list);
        }
      } catch {
        // ignore malformed part
      }
    }

    for (const msg of messages) {
      let role: string | undefined;
      try {
        role = (JSON.parse(msg.data) as { role?: string }).role;
      } catch {
        continue;
      }
      if (!isUserOrAssistantRole(role)) {
        continue;
      }
      const msgText = (partsByMessage.get(msg.id) ?? []).join("\n").trim();
      if (!msgText) {
        continue;
      }
      const turns = out.get(msg.session_id) ?? [];
      out.set(msg.session_id, turns);
      pushCleanTurn(turns, role, msgText, parseTimestampMs(msg.time_created));
    }
  }

  return out;
}

export async function extractOpenCodeConversationTextMap(
  dbPath: string,
  sessionIds: string[],
  maxChars = DEFAULT_MAX_BODY_CHARS
): Promise<Map<string, string>> {
  const turnsMap = await extractOpenCodeTurnsMap(dbPath, sessionIds);
  const out = new Map<string, string>();
  for (const [sid, turns] of turnsMap.entries()) {
    out.set(sid, turnsToBodyText(turns, maxChars));
  }
  return out;
}

export async function extractAlmaTurnsMap(
  dbPath: string,
  sessionIds: string[]
): Promise<Map<string, SessionTurn[]>> {
  const out = new Map<string, SessionTurn[]>();
  if (!sessionIds.length) {
    return out;
  }

  const CHUNK = 80;
  for (let i = 0; i < sessionIds.length; i += CHUNK) {
    const slice = sessionIds.slice(i, i + CHUNK);
    const idList = slice.map((id) => `'${escapeSqlLiteral(id)}'`).join(",");
    let rows: Array<{
      thread_id: string;
      message: string;
      timestamp?: unknown;
      created_at?: unknown;
    }>;
    try {
      rows = await runSqliteReadOnlyJson<{
        thread_id: string;
        message: string;
        timestamp?: unknown;
        created_at?: unknown;
      }>(
        dbPath,
        `SELECT thread_id, message, timestamp, created_at FROM chat_messages WHERE thread_id IN (${idList}) ORDER BY created_at ASC, timestamp ASC;`
      );
    } catch {
      continue;
    }

    for (const row of rows) {
      let payload: { role?: string; parts?: unknown; content?: unknown };
      try {
        payload = JSON.parse(row.message) as { role?: string; parts?: unknown; content?: unknown };
      } catch {
        continue;
      }
      if (!isUserOrAssistantRole(payload.role)) {
        continue;
      }
      const msgText = (
        extractTextFromContent(payload.parts) ||
        extractTextFromContent(payload.content) ||
        (typeof payload.content === "string" ? payload.content.trim() : "")
      ).trim();
      if (!msgText) {
        continue;
      }
      const turns = out.get(row.thread_id) ?? [];
      out.set(row.thread_id, turns);
      pushCleanTurn(
        turns,
        payload.role,
        msgText,
        parseTimestampMs(row.timestamp ?? row.created_at)
      );
    }
  }

  return out;
}

export async function extractAlmaConversationTextMap(
  dbPath: string,
  sessionIds: string[],
  maxChars = DEFAULT_MAX_BODY_CHARS
): Promise<Map<string, string>> {
  const turnsMap = await extractAlmaTurnsMap(dbPath, sessionIds);
  const out = new Map<string, string>();
  for (const [sid, turns] of turnsMap.entries()) {
    out.set(sid, turnsToBodyText(turns, maxChars));
  }
  return out;
}

export async function extractNoteBodyText(
  absPath: string,
  maxChars = DEFAULT_MAX_BODY_CHARS
): Promise<string> {
  try {
    const raw = await fs.readFile(absPath, "utf8");
    const parsed = parseNoteDocument(raw);
    return parsed.body.replace(/\r\n/g, "\n").trim().slice(0, maxChars);
  } catch {
    return "";
  }
}
