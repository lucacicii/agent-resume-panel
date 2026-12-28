import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseNoteDocument } from "../notes/frontmatter";
import { escapeSqlLiteral, runSqliteReadOnlyJson } from "../sqlite";
import type { AgentTurnFormat, AgentTurnSchema } from "../providers/types";
import { candidateAgyRoots } from "../transcript/agyRoots";
import {
  extractTextFromContent,
  isConversationPreviewText,
  isUserOrAssistantRole
} from "../transcript/text";

export type TurnSchemaInput = AgentTurnSchema | AgentTurnFormat | string | undefined;

const TURN_FORMATS = new Set<AgentTurnFormat>(["generic", "chat", "codex", "claude", "pi", "grok", "cursor"]);

function resolveTurnSchema(input: TurnSchemaInput): { schema: AgentTurnSchema; key: string } {
  if (typeof input === "string") {
    const format = TURN_FORMATS.has(input as AgentTurnFormat) ? (input as AgentTurnFormat) : "generic";
    return { schema: { format }, key: format };
  }
  if (input && typeof input === "object") {
    const format = input.format && TURN_FORMATS.has(input.format) ? input.format : "generic";
    const schema: AgentTurnSchema = { ...input, format };
    const custom =
      Boolean(input.roleField || input.contentField || input.messageField || input.timestampField);
    return {
      schema,
      key: custom
        ? JSON.stringify([
            format,
            input.roleField ?? "",
            input.contentField ?? "",
            input.messageField ?? "",
            input.timestampField ?? ""
          ])
        : format
    };
  }
  return { schema: { format: "generic" }, key: "generic" };
}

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
  const cleaned = cleanTurnText(rawText);
  if (!cleaned) {
    return;
  }
  turns.push({
    index: turns.length + 1,
    role,
    text: cleaned,
    ...(timestampMs ? { timestampMs } : {})
  });
}

function cleanTurnText(rawText: string): string | undefined {
  const cleaned = rawText.replace(/\r\n/g, "\n").trim();
  if (!cleaned || !isConversationPreviewText(cleaned)) {
    return undefined;
  }
  return cleaned.length > MAX_SINGLE_TURN_CHARS ? cleaned.slice(0, MAX_SINGLE_TURN_CHARS) : cleaned;
}

function assistantSnippetFromText(text: string, maxChars: number): string | undefined {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  const headLen = Math.floor(maxChars * 0.5);
  const tailLen = Math.max(40, maxChars - headLen - 3);
  return `${normalized.slice(0, headLen).trimEnd()} … ${normalized.slice(-tailLen).trimStart()}`;
}

/**
 * Derived per-transcript document artifacts (indexer payload without the turn list).
 * Caching these avoids re-reading and re-parsing an entire JSONL transcript on every
 * sync cycle for actively-growing sessions.
 */
export interface TurnArtifacts {
  body: string;
  lastAssistantSnippet: string;
  turnCount: number;
  createdAtMs: number;
}

/**
 * Exact turn count for a single transcript file when the incremental cache
 * already holds a fresh entry (same hit contract as extractJsonlTurnArtifacts,
 * so a prior search sync or slice populates it). Returns undefined when the
 * caller must fall back to a full parse.
 */
export async function getCachedJsonlTurnCount(
  filePath: string,
  schemaInput: TurnSchemaInput,
  maxBodyChars = DEFAULT_MAX_BODY_CHARS
): Promise<number | undefined> {
  let st: import("node:fs").Stats;
  try {
    st = await fs.stat(filePath);
  } catch {
    return undefined;
  }
  const key = `${resolveTurnSchema(schemaInput).key}\0${filePath}`;
  const cached = incrementalCache.get(key);
  if (
    cached &&
    cached.maxBodyChars === maxBodyChars &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.offset <= st.size
  ) {
    touchIncrementalEntry(key, cached);
    return cached.turnCount;
  }
  return undefined;
}

export interface JsonlTurnWindow {
  /** First N turns. */
  head?: number;
  /** Last N turns; indices are derived from totalTurns. */
  tail?: number;
  /** Exact total turns (required for tail index numbering). */
  totalTurns?: number;
  /** 1-based inclusive turn range. */
  rangeFrom?: number;
  rangeTo?: number;
}

const WINDOW_READ_CHUNK = 4 * 1024 * 1024;

/**
 * Parse only the lines a head/tail/range view needs. Per-line semantics
 * (parse + extract + clean) are identical to extractJsonlFilesTurns; only the
 * scanned byte range differs, which is sound because positional windows never
 * depend on unscanned lines. Falls back to reading the whole file when the
 * requested window extends past the prefetched chunk.
 */
export async function extractJsonlTurnWindow(
  filePath: string,
  schemaInput: TurnSchemaInput,
  want: JsonlTurnWindow
): Promise<SessionTurn[]> {
  const schema = resolveTurnSchema(schemaInput).schema;
  if (want.tail !== undefined) {
    return extractTailTurnWindow(filePath, schema, Math.max(1, want.tail), want.totalTurns);
  }
  const from = Math.max(1, want.rangeFrom ?? 1);
  const to = Math.max(from, want.rangeTo ?? want.head ?? Number.MAX_SAFE_INTEGER);
  return extractForwardTurnWindow(filePath, schema, from, to);
}

async function readHeadChunk(filePath: string): Promise<{ buffer: Buffer; full: boolean }> {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
  } catch {
    return { buffer: Buffer.alloc(0), full: true };
  }
  try {
    const size = (await handle.stat()).size;
    const length = Math.min(size, WINDOW_READ_CHUNK);
    const buffer = Buffer.alloc(length);
    const read = await handle.read(buffer, 0, length, 0);
    return { buffer: buffer.subarray(0, read.bytesRead), full: read.bytesRead >= size };
  } catch {
    return { buffer: Buffer.alloc(0), full: true };
  } finally {
    await handle.close();
  }
}

async function readTailChunk(filePath: string): Promise<{ buffer: Buffer; full: boolean }> {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
  } catch {
    return { buffer: Buffer.alloc(0), full: true };
  }
  try {
    const size = (await handle.stat()).size;
    const length = Math.min(size, WINDOW_READ_CHUNK);
    const buffer = Buffer.alloc(length);
    const read = await handle.read(buffer, 0, length, size - length);
    return { buffer: buffer.subarray(0, read.bytesRead), full: size - length <= 0 };
  } catch {
    return { buffer: Buffer.alloc(0), full: true };
  } finally {
    await handle.close();
  }
}

async function extractForwardTurnWindow(
  filePath: string,
  schema: AgentTurnSchema,
  from: number,
  to: number
): Promise<SessionTurn[]> {
  const chunk = await readHeadChunk(filePath);
  const scanned = scanForwardTurns(chunk.buffer, schema, from, to);
  if (scanned.ordinal < to && !chunk.full) {
    // The window extends past the prefetched chunk: redo against the full file.
    const full = await fs.readFile(filePath).catch(() => chunk.buffer);
    return scanForwardTurns(full, schema, from, to).turns;
  }
  return scanned.turns;
}

function scanForwardTurns(
  raw: Buffer,
  schema: AgentTurnSchema,
  from: number,
  to: number
): { turns: SessionTurn[]; ordinal: number } {
  const turns: SessionTurn[] = [];
  let ordinal = 0;
  let start = 0; // byte offset of the current line
  while (start < raw.length && ordinal < to) {
    const nl = raw.indexOf(10, start);
    const end = nl === -1 ? raw.length : nl;
    const lineStart = start;
    start = end + 1;
    if (end <= lineStart) continue; // empty line
    const text = raw.toString("utf8", lineStart, end).trim();
    if (!text) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }
    const extracted = extractJsonlRowTurn(row, schema);
    if (!extracted) continue;
    const cleaned = cleanTurnText(extracted.text);
    if (!cleaned) continue;
    ordinal++;
    if (ordinal >= from) {
      turns.push({
        index: ordinal,
        role: extracted.role,
        text: cleaned,
        ...(extracted.timestampMs ? { timestampMs: extracted.timestampMs } : {})
      });
    }
  }
  return { turns, ordinal };
}

async function extractTailTurnWindow(
  filePath: string,
  schema: AgentTurnSchema,
  wantTail: number,
  totalTurns: number | undefined
): Promise<SessionTurn[]> {
  const chunk = await readTailChunk(filePath);
  let collected = scanBackwardTurns(chunk.buffer, schema, wantTail);
  if (collected.length < wantTail && !chunk.full) {
    // Fewer turns than requested inside the prefetched chunk: redo on the full file.
    const full = await fs.readFile(filePath).catch(() => chunk.buffer);
    collected = scanBackwardTurns(full, schema, wantTail);
  }
  const total = totalTurns ?? collected.length;
  collected.reverse(); // scan collected newest-first; restore oldest-first order
  for (let i = 0; i < collected.length; i++) {
    collected[i].index = total - (collected.length - 1 - i);
  }
  return collected;
}

function scanBackwardTurns(raw: Buffer, schema: AgentTurnSchema, wantTail: number): SessionTurn[] {
  const collected: SessionTurn[] = [];
  let end = raw.length; // exclusive end of the current line
  while (end > 0 && collected.length < wantTail) {
    const nl = raw.lastIndexOf(10, end - 1);
    const lineStart = nl === -1 ? 0 : nl + 1;
    const lineBytes = end - lineStart;
    end = nl === -1 ? 0 : nl;
    if (lineBytes <= 0) continue;
    const text = raw.toString("utf8", lineStart, lineStart + lineBytes).trim();
    if (!text) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }
    const extracted = extractJsonlRowTurn(row, schema);
    if (!extracted) continue;
    const cleaned = cleanTurnText(extracted.text);
    if (!cleaned) continue;
    collected.push({
      index: 0,
      role: extracted.role,
      text: cleaned,
      ...(extracted.timestampMs ? { timestampMs: extracted.timestampMs } : {})
    });
  }
  return collected;
}

interface IncrementalEntry {
  provider: string;
  schema: AgentTurnSchema;
  maxBodyChars: number;
  mtimeMs: number;
  size: number;
  /** Byte offset of the next unparsed line. */
  offset: number;
  /** Trailing bytes after the last newline of the parsed region. */
  carry: Buffer;
  /** Last <=64 bytes before `offset`; guards against detecting a grown
   * rewrite as an append. */
  boundary: Buffer;
  body: string;
  lastAssistantSnippet: string;
  turnCount: number;
  createdAtMs: number;
}

const incrementalCache = new Map<string, IncrementalEntry>();
const INCREMENTAL_MAX_ENTRIES = 256;
const INCREMENTAL_BODY_BUDGET_CHARS = 32_000_000;
let incrementalBodyTotal = 0;

function touchIncrementalEntry(key: string, entry: IncrementalEntry): void {
  incrementalCache.delete(key);
  incrementalCache.set(key, entry);
}

function setIncrementalEntry(key: string, entry: IncrementalEntry): void {
  const prev = incrementalCache.get(key);
  if (prev) {
    incrementalBodyTotal -= prev.body.length;
    incrementalCache.delete(key);
  }
  incrementalBodyTotal += entry.body.length;
  incrementalCache.set(key, entry);
  evictIncrementalEntries();
}

function deleteIncrementalEntry(key: string): void {
  const prev = incrementalCache.get(key);
  if (prev) {
    incrementalBodyTotal -= prev.body.length;
    incrementalCache.delete(key);
  }
}

async function readExactBytes(
  handle: fs.FileHandle,
  start: number,
  length: number
): Promise<Buffer> {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const buffer = Buffer.alloc(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, start + totalRead);
    if (bytesRead <= 0) {
      break;
    }
    totalRead += bytesRead;
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead);
}

function mergeBoundary(prevBoundary: Buffer, chunk: Buffer, consumed: number): Buffer {
  if (consumed <= 0) {
    return prevBoundary;
  }
  if (consumed >= BOUNDARY_BYTES) {
    return Buffer.from(chunk.subarray(consumed - BOUNDARY_BYTES, consumed));
  }
  const tail = chunk.subarray(0, consumed);
  if (prevBoundary.length === 0) {
    return Buffer.from(tail);
  }
  const keepPrev = Math.max(0, BOUNDARY_BYTES - consumed);
  const prevSlice = prevBoundary.subarray(Math.max(0, prevBoundary.length - keepPrev));
  return Buffer.concat([prevSlice, tail]);
}

function evictIncrementalEntries(): void {
  while (
    incrementalCache.size > INCREMENTAL_MAX_ENTRIES ||
    (incrementalBodyTotal > INCREMENTAL_BODY_BUDGET_CHARS && incrementalCache.size > 0)
  ) {
    const oldest = incrementalCache.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    const entry = incrementalCache.get(oldest)!;
    incrementalBodyTotal -= entry.body.length;
    incrementalCache.delete(oldest);
  }
}

/**
 * Extract transcript artifacts for JSONL files, resuming from the last parsed
 * byte offset when only appends happened since the previous call. Falls back
 * to a full parse for multi-file refs, shrunk/rotated files, or cache misses.
 */
export async function extractJsonlTurnArtifacts(
  filePaths: string[],
  schemaInput: TurnSchemaInput,
  maxBodyChars = DEFAULT_MAX_BODY_CHARS
): Promise<TurnArtifacts> {
  const resolved = resolveTurnSchema(schemaInput);
  const schema = resolved.schema;
  const schemaKey = resolved.key;
  if (filePaths.length !== 1) {
    return extractTurnArtifactsFull(filePaths, schema, maxBodyChars);
  }
  const filePath = filePaths[0];
  let st: import("node:fs").Stats | undefined;
  try {
    st = await fs.stat(filePath);
  } catch {
    return { body: "", lastAssistantSnippet: "", turnCount: 0, createdAtMs: 0 };
  }

  const key = `${schemaKey}\0${filePath}`;
  const cached = incrementalCache.get(key);
  if (
    cached &&
    cached.maxBodyChars === maxBodyChars &&
    cached.mtimeMs === st.mtimeMs &&
    cached.size === st.size &&
    cached.offset <= st.size
  ) {
    touchIncrementalEntry(key, cached);
    return {
      body: cached.body,
      lastAssistantSnippet: cached.lastAssistantSnippet,
      turnCount: cached.turnCount,
      createdAtMs: cached.createdAtMs
    };
  }

  if (
    cached &&
    cached.maxBodyChars === maxBodyChars &&
    st.size > cached.size &&
    cached.offset <= cached.size
  ) {
    try {
      if (!(await boundaryMatches(filePath, cached))) {
        // Bytes before the resume offset changed: the file was rewritten, not appended.
        throw new Error("boundary mismatch");
      }
      const appended = await readAppendedLines(filePath, cached.offset, cached.carry, cached.boundary);
      if (appended) {
        const prevLen = cached.body.length;
        applyTurnLines(
          cached,
          schema,
          appended.lines
        );
        if (incrementalCache.get(key) === cached) {
          incrementalBodyTotal += cached.body.length - prevLen;
        }
        cached.mtimeMs = appended.mtimeMs;
        cached.size = appended.size;
        cached.offset = appended.nextOffset;
        cached.carry = appended.carry;
        cached.boundary = appended.boundary;
        setIncrementalEntry(key, cached);
        return {
          body: cached.body,
          lastAssistantSnippet: cached.lastAssistantSnippet,
          turnCount: cached.turnCount,
          createdAtMs: cached.createdAtMs
        };
      }
    } catch {
      // fall through to full parse
    }
  }

  const fresh: IncrementalEntry = {
    provider: resolved.key,
    schema,
    maxBodyChars,
    mtimeMs: st.mtimeMs,
    size: st.size,
    offset: 0,
    carry: Buffer.alloc(0),
    boundary: Buffer.alloc(0),
    body: "",
    lastAssistantSnippet: "",
    turnCount: 0,
    createdAtMs: 0
  };
  const consumed = await readAndApplyRange(filePath, fresh);
  if (!consumed) {
    // Unreadable file: contribute nothing and do not poison the cache.
    deleteIncrementalEntry(key);
    return { body: "", lastAssistantSnippet: "", turnCount: 0, createdAtMs: 0 };
  }
  fresh.offset = consumed.nextOffset;
  fresh.carry = consumed.carry;
  fresh.boundary = consumed.boundary;
  fresh.mtimeMs = consumed.mtimeMs;
  fresh.size = consumed.size;
  setIncrementalEntry(key, fresh);
  return {
    body: fresh.body,
    lastAssistantSnippet: fresh.lastAssistantSnippet,
    turnCount: fresh.turnCount,
    createdAtMs: fresh.createdAtMs
  };
}

/** Compatibility helper: artifacts via the (uncached) full turn extraction path. */
async function extractTurnArtifactsFull(
  filePaths: string[],
  schema: AgentTurnSchema,
  maxBodyChars: number
): Promise<TurnArtifacts> {
  const turns = await extractJsonlFilesTurns(filePaths, schema);
  return {
    body: turnsToBodyText(turns, maxBodyChars),
    lastAssistantSnippet: extractLastAssistantSnippet(turns),
    turnCount: turns.length,
    createdAtMs: extractEarliestTurnTimestampMs(turns)
  };
}

/**
 * Split a read chunk into parseable lines + trailing carry.
 * `baseOffset` is the file offset of chunk[0]. A trailing partial line is
 * consumed immediately when it already parses as JSON (files do not always
 * end with a newline, and the old full-read path indexed those lines too);
 * otherwise it is kept until its newline arrives from a later append.
 */
function finalizeChunk(
  baseOffset: number,
  chunk: Buffer
): { lines: string[]; nextOffset: number; carry: Buffer } {
  const newline = chunk.lastIndexOf(0x0a);
  const complete = newline >= 0 ? chunk.subarray(0, newline) : Buffer.alloc(0);
  // Copy the trailing slice out of `chunk` so the cached entry never pins a
  // multi-megabyte read Buffer's backing ArrayBuffer in the LRU cache.
  const rawCarry = newline >= 0 ? chunk.subarray(newline + 1) : chunk;
  let carry = rawCarry.length > 0 ? Buffer.from(rawCarry) : Buffer.alloc(0);
  let nextOffset = newline >= 0 ? baseOffset + newline + 1 : baseOffset;
  const lines = complete.toString("utf8").split(/\r?\n/);
  if (carry.length > 0) {
    const text = carry.toString("utf8");
    let parseable = false;
    try {
      JSON.parse(text);
      parseable = true;
    } catch {
      // keep waiting for the rest of the line
    }
    if (parseable) {
      lines.push(text);
      nextOffset = baseOffset + chunk.length;
      carry = Buffer.alloc(0);
    }
  }
  return { lines, nextOffset, carry };
}

async function readAndApplyRange(
  filePath: string,
  entry: IncrementalEntry
): Promise<{ nextOffset: number; carry: Buffer; boundary: Buffer; size: number; mtimeMs: number } | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const handleStat = await handle.stat();
    // entry.carry holds file bytes [offset, offset+carry.length); resume after them.
    const start = entry.offset + entry.carry.length;
    const length = Math.max(0, handleStat.size - start);
    if (length === 0) {
      return {
        nextOffset: entry.offset,
        carry: entry.carry,
        boundary: entry.boundary,
        size: handleStat.size,
        mtimeMs: handleStat.mtimeMs
      };
    }
    const readBuf = await readExactBytes(handle, start, length);
    const chunk = entry.carry.length
      ? Buffer.concat([entry.carry, readBuf])
      : readBuf;
    const result = finalizeChunk(entry.offset, chunk);
    applyTurnLines(entry, entry.schema, result.lines);
    const consumed = result.nextOffset - entry.offset;
    const actualSize = start + readBuf.length;
    return {
      nextOffset: result.nextOffset,
      carry: result.carry,
      boundary: mergeBoundary(entry.boundary, chunk, consumed),
      size: actualSize,
      mtimeMs: handleStat.mtimeMs
    };
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

const BOUNDARY_BYTES = 64;

/** Verify the cached boundary bytes still exist right before the resume offset. */
async function boundaryMatches(filePath: string, entry: IncrementalEntry): Promise<boolean> {
  if (entry.boundary.length === 0) {
    return true;
  }
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const start = entry.offset - entry.boundary.length;
    if (start < 0) {
      return false;
    }
    const buffer = Buffer.alloc(entry.boundary.length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return bytesRead === entry.boundary.length && buffer.equals(entry.boundary);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

interface AppendedLines {
  lines: string[];
  nextOffset: number;
  carry: Buffer;
  boundary: Buffer;
  size: number;
  mtimeMs: number;
}

async function readAppendedLines(
  filePath: string,
  offset: number,
  carry: Buffer,
  prevBoundary: Buffer
): Promise<AppendedLines | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    let handleStat: import("node:fs").Stats;
    try {
      handleStat = await handle.stat();
    } catch {
      return undefined;
    }
    // carry holds file bytes [offset, offset+carry.length); resume after them.
    const readFrom = offset + carry.length;
    const length = handleStat.size - readFrom;
    if (length <= 0) {
      return undefined;
    }
    const readBuf = await readExactBytes(handle, readFrom, length);
    const chunk = carry.length
      ? Buffer.concat([carry, readBuf])
      : readBuf;
    const result = finalizeChunk(offset, chunk);
    const consumed = result.nextOffset - offset;
    return {
      lines: result.lines,
      nextOffset: result.nextOffset,
      carry: result.carry,
      boundary: mergeBoundary(prevBoundary, chunk, consumed),
      size: readFrom + readBuf.length,
      mtimeMs: handleStat.mtimeMs
    };
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** Feed newly parsed JSONL lines into a mutable artifact accumulator. */
function applyTurnLines(
  entry: {
    maxBodyChars: number;
    body: string;
    lastAssistantSnippet: string;
    turnCount: number;
    createdAtMs: number;
  },
  schema: AgentTurnSchema,
  lines: string[]
): void {
  for (const line of lines) {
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
    const extracted = extractJsonlRowTurn(row, schema);
    if (!extracted) {
      continue;
    }
    const text = cleanTurnText(extracted.text);
    if (!text) {
      continue;
    }
    entry.turnCount++;
    const cap = entry.maxBodyChars;
    if (entry.body.length === 0) {
      entry.body = text.length > cap ? text.slice(0, cap) : text;
    } else if (entry.body.length < cap) {
      const space = cap - entry.body.length - 1;
      if (space > 0) {
        entry.body += "\n" + (text.length > space ? text.slice(0, space) : text);
      }
    }
    if (extracted.role === "assistant") {
      const snippet = assistantSnippetFromText(text, DEFAULT_LAST_ASSISTANT_SNIPPET_CHARS);
      if (snippet) {
        entry.lastAssistantSnippet = snippet;
      }
    }
    if (entry.createdAtMs === 0 && extracted.timestampMs && extracted.timestampMs > 0) {
      entry.createdAtMs = extracted.timestampMs;
    }
  }
}

export async function extractJsonlFilesTurns(
  filePaths: string[],
  schemaInput: TurnSchemaInput = "generic"
): Promise<SessionTurn[]> {
  const schema = resolveTurnSchema(schemaInput).schema;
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

      const extracted = extractJsonlRowTurn(row, schema);
      if (extracted) {
        pushCleanTurn(turns, extracted.role, extracted.text, extracted.timestampMs);
      }
    }
  }

  return turns;
}

export async function extractJsonlFilesConversationText(
  filePaths: string[],
  schemaInput: TurnSchemaInput,
  maxChars = DEFAULT_MAX_BODY_CHARS
): Promise<string> {
  const turns = await extractJsonlFilesTurns(filePaths, schemaInput);
  return turnsToBodyText(turns, maxChars);
}

function extractJsonlRowTurn(
  row: Record<string, unknown>,
  schemaInput: TurnSchemaInput
): { role: "user" | "assistant"; text: string; timestampMs?: number } | null {
  const schema = resolveTurnSchema(schemaInput).schema;
  const format = schema.format ?? "generic";
  if (format === "chat") {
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

  if (format === "codex") {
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

  if (format === "claude") {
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

  if (format === "pi") {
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

  if (format === "grok") {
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

  if (format === "cursor") {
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

  // Generic (also external plugin) JSONL format with optional field-name overrides.
  const roleField = schema.roleField ?? "role";
  const contentField = schema.contentField ?? "content";
  const messageField = schema.messageField ?? "message";
  const role = row[roleField] ?? (schema.roleField ? undefined : row.type);
  if (!isUserOrAssistantRole(role)) {
    return null;
  }
  const msg = row[messageField] as Record<string, unknown> | undefined;
  const text = extractTextFromContent(msg?.[contentField] ?? row[contentField] ?? row.text);
  if (!text) return null;
  const timestampField = schema.timestampField;
  return {
    role,
    text,
    timestampMs: parseTimestampMs(
      (timestampField ? row[timestampField] : undefined) ??
        row.timestamp ??
        msg?.timestamp ??
        row.created_at
    )
  };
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

export async function loadClaudeHistoryFallbackMap(
  claudeHome: string
): Promise<Map<string, string>> {
  const result = new Map<string, string[]>();
  const historyPath = path.join(claudeHome, "history.jsonl");
  let raw: string;
  try {
    raw = await fs.readFile(historyPath, "utf8");
  } catch {
    return new Map();
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as { sessionId?: string; display?: string };
      if (row.sessionId && typeof row.display === "string" && row.display.trim()) {
        const list = result.get(row.sessionId) ?? [];
        list.push(row.display.trim());
        result.set(row.sessionId, list);
      }
    } catch {
      // ignore malformed line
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
