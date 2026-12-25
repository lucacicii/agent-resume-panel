import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  OMP_TITLE_SLOT_BYTES,
  repairOmpTitleOverflowContent,
  serializeOmpTitleSlot
} from "@agent-resume/core";
import { AgentSession } from "../types";
import { isNodeError } from "../jsonl";
import {
  appendFilePreservingMtime,
  preservedTimestampMs,
  writeBufferAtOffsetPreservingMtime,
  writeFilePreservingMtime
} from "./preserveTimes";

interface JsonlEntry {
  type?: string;
  v?: number;
  id?: string;
  parentId?: string | null;
  name?: string;
  title?: string;
  source?: string;
  pad?: string;
  timestamp?: string;
  updatedAt?: string;
}

export async function renamePiSession(piHome: string, session: AgentSession, title: string): Promise<void> {
  await appendPiSessionInfo(path.join(piHome, "sessions"), session, title, "Pi");
}

export async function renamePrimeSession(primeHome: string, session: AgentSession, title: string): Promise<void> {
  await appendPiSessionInfo(path.join(primeHome, "sessions"), session, title, "Prime Agent");
}

export async function renameOmpSession(ompHome: string, session: AgentSession, title: string): Promise<void> {
  const sessionsRoot = path.join(ompHome, "sessions");
  const sessionPath = await findJsonlSessionFile(sessionsRoot, session.id);
  if (!sessionPath) {
    throw new Error(`OMP session file not found for session ${session.id}.`);
  }

  const fileText = await fs.readFile(sessionPath, "utf8");
  const repaired = repairOmpTitleOverflowContent(fileText);
  const raw = repaired ?? fileText;
  const lines = raw.split(/\r?\n/);
  if (!lines.length) {
    throw new Error(`OMP session file is empty: ${sessionPath}`);
  }

  const { sessionHeaderIndex, matchedHeader, headerTimestamp, bodyMaxMs } = scanJsonlMetadata(lines, session.id);
  if (sessionHeaderIndex < 0) {
    throw new Error(`OMP session header is invalid: ${sessionPath}`);
  }
  if (!matchedHeader) {
    throw new Error(`OMP session header does not match ${session.id}.`);
  }

  const firstBreak = raw.indexOf("\n");
  const rawFirstLine = firstBreak < 0 ? raw : raw.slice(0, firstBreak);
  const firstHasCrlf = rawFirstLine.endsWith("\r");
  const cleanFirstLine = firstHasCrlf ? rawFirstLine.slice(0, -1) : rawFirstLine;
  const firstEntry = parseJsonlEntry(cleanFirstLine);

  const fallbackMs = bodyMaxMs || preservedTimestampMs(session.updatedAt) || Date.parse(headerTimestamp || "") || Date.now();
  const fallbackIso = new Date(fallbackMs).toISOString();

  if (firstEntry?.type === "title") {
    const updatedAt =
      typeof firstEntry.updatedAt === "string" && firstEntry.updatedAt.trim().length > 0
        ? firstEntry.updatedAt
        : fallbackIso;
    const slotLine = serializeOmpTitleSlot({
      title,
      source: "user",
      updatedAt
    });
    const slotBuf = Buffer.from(slotLine, "utf8");

    const canWriteInPlace =
      repaired === undefined &&
      firstBreak >= 0 &&
      !firstHasCrlf &&
      typeof firstEntry.pad === "string" &&
      firstEntry.v === 1 &&
      Buffer.byteLength(raw.slice(0, firstBreak + 1), "utf8") === OMP_TITLE_SLOT_BYTES;

    if (canWriteInPlace) {
      await writeBufferAtOffsetPreservingMtime(sessionPath, slotBuf, 0);
      return;
    }

    const tail = firstBreak < 0 ? "" : raw.slice(firstBreak + 1);
    const nextContent = `${slotLine}${tail}`;
    await writeFilePreservingMtime(sessionPath, nextContent.endsWith("\n") ? nextContent : `${nextContent}\n`);
    return;
  }

  const slotLine = serializeOmpTitleSlot({
    title,
    source: "user",
    updatedAt: fallbackIso
  });
  const nextContent = `${slotLine}${raw}`;
  await writeFilePreservingMtime(sessionPath, nextContent.endsWith("\n") ? nextContent : `${nextContent}\n`);
}

async function appendPiSessionInfo(
  sessionsRoot: string,
  session: AgentSession,
  title: string,
  providerLabel: string
): Promise<void> {
  const sessionPath = await findJsonlSessionFile(sessionsRoot, session.id);
  if (!sessionPath) {
    throw new Error(`${providerLabel} session file not found for session ${session.id}.`);
  }

  const raw = await fs.readFile(sessionPath, "utf8");
  const lines = raw.split(/\r?\n/);
  if (!lines.length) {
    throw new Error(`${providerLabel} session file is empty: ${sessionPath}`);
  }

  const { sessionHeaderIndex, matchedHeader, bodyMaxMs, existingIds, lastEntryId } = scanJsonlMetadata(
    lines,
    session.id
  );
  if (sessionHeaderIndex < 0) {
    throw new Error(`${providerLabel} session header is invalid: ${sessionPath}`);
  }
  if (!matchedHeader) {
    throw new Error(`${providerLabel} session header does not match ${session.id}.`);
  }

  const preservedMs = bodyMaxMs || preservedTimestampMs(session.updatedAt);
  const infoEntry = {
    type: "session_info",
    id: generateEntryId(existingIds),
    parentId: lastEntryId,
    timestamp: new Date(preservedMs > 0 ? preservedMs : Date.now()).toISOString(),
    name: title
  };

  const prefix = raw.length > 0 && !raw.endsWith("\n") ? "\n" : "";
  await appendFilePreservingMtime(sessionPath, `${prefix}${JSON.stringify(infoEntry)}\n`);
}

function parseJsonlEntry(line: string): JsonlEntry | undefined {
  const trimmed = line.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonlEntry) : undefined;
  } catch {
    return undefined;
  }
}

function scanJsonlMetadata(lines: string[], expectedSessionId: string): {
  sessionHeaderIndex: number;
  matchedHeader: boolean;
  headerTimestamp?: string;
  bodyMaxMs: number;
  existingIds: Set<string>;
  lastEntryId: string | null;
} {
  let sessionHeaderIndex = -1;
  let matchedHeader = false;
  let headerTimestamp: string | undefined;
  let bodyMaxMs = 0;
  const existingIds = new Set<string>();
  let lastEntryId: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const entry = parseJsonlEntry(lines[i]);
    if (!entry) {
      continue;
    }

    if (entry.type === "session" && sessionHeaderIndex < 0) {
      sessionHeaderIndex = i;
      matchedHeader = entry.id === expectedSessionId;
      headerTimestamp = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
    } else if (entry.type !== "session" && entry.type !== "title" && typeof entry.id === "string" && entry.id) {
      existingIds.add(entry.id);
      lastEntryId = entry.id;
    }

    if (entry.type !== "title" && entry.type !== "session_info") {
      const parsedMs = Date.parse(entry.timestamp || entry.updatedAt || "");
      if (Number.isFinite(parsedMs) && parsedMs > bodyMaxMs) {
        bodyMaxMs = parsedMs;
      }
    }
  }

  return { sessionHeaderIndex, matchedHeader, headerTimestamp, bodyMaxMs, existingIds, lastEntryId };
}

function generateEntryId(existingIds: Set<string>): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = crypto.randomBytes(4).toString("hex");
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

async function findJsonlSessionFile(root: string, sessionId: string): Promise<string | undefined> {
  const sessionPaths = await listSessionFiles(root);
  for (const sessionPath of sessionPaths) {
    let content: string;
    try {
      content = await fs.readFile(sessionPath, "utf8");
    } catch {
      continue;
    }
    content = repairOmpTitleOverflowContent(content) ?? content;

    for (const rawLine of content.split("\n")) {
      const entry = parseJsonlEntry(rawLine);
      if (entry?.type === "session") {
        if (entry.id === sessionId) {
          return sessionPath;
        }
        break;
      }
    }
  }

  return undefined;
}

async function listSessionFiles(root: string): Promise<string[]> {
  const output: string[] = [];

  async function visit(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        output.push(fullPath);
      }
    }
  }

  await visit(root);
  return output;
}
