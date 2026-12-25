import * as fs from "node:fs/promises";
import * as path from "node:path";
import { repairOmpTitleOverflowContent } from "@agent-resume/core";
import { AgentSession } from "../types";
import { PreviewHomes, SessionPreviewResult } from "./types";
import { extractPreviewContent, finalizePreviewMessages, isUserOrAssistantRole } from "./text";
import { findFilesBySuffix, listJsonlFiles } from "./fs";

interface JsonlSessionHeader {
  type?: string;
  id?: string;
}

interface JsonlMessageEntry {
  type?: string;
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
}

export async function previewPiSession(session: AgentSession, homes: PreviewHomes): Promise<SessionPreviewResult> {
  return previewJsonlSession(session, path.join(homes.homes.pi ?? "", "sessions"));
}

export async function previewPrimeSession(session: AgentSession, homes: PreviewHomes): Promise<SessionPreviewResult> {
  return previewJsonlSession(session, path.join(homes.homes.prime ?? "", "sessions"));
}

export async function previewOmpSession(session: AgentSession, homes: PreviewHomes): Promise<SessionPreviewResult> {
  return previewJsonlSession(session, path.join(homes.homes.omp ?? "", "sessions"));
}

/**
 * Reads one transcript, matches it by its `type: "session"` header, and extracts preview
 * messages. Returns undefined when the file does not belong to the session or has no
 * previewable messages (so the caller can keep scanning).
 */
async function extractSessionFileIfMatched(
  file: string,
  expectedSessionId: string,
  title: string
): Promise<SessionPreviewResult | undefined> {
  let content: string;
  try {
    content = await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
  content = repairOmpTitleOverflowContent(content) ?? content;

  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    return undefined;
  }

  let matchedSession = false;
  for (const line of lines) {
    let header: JsonlSessionHeader;
    try {
      header = JSON.parse(line) as JsonlSessionHeader;
    } catch {
      continue;
    }
    if (header.type === "session") {
      matchedSession = header.id === expectedSessionId;
      break;
    }
  }
  if (!matchedSession) {
    return undefined;
  }

  const messages: SessionPreviewResult["messages"] = [];
  for (const line of lines) {
    let entry: JsonlMessageEntry;
    try {
      entry = JSON.parse(line) as JsonlMessageEntry;
    } catch {
      continue;
    }

    if (entry.type !== "message" || !entry.message?.role) {
      continue;
    }
    if (!isUserOrAssistantRole(entry.message.role)) {
      continue;
    }

    const extracted = extractPreviewContent(entry.message.content);
    if (!extracted.text && !extracted.thinking) {
      continue;
    }

    messages.push({
      role: entry.message.role,
      text: extracted.text,
      thinking: extracted.thinking || undefined,
      timestamp: entry.timestamp
    });
  }

  return messages.length ? finalizePreviewMessages(title, messages) : undefined;
}

async function previewJsonlSession(session: AgentSession, sessionsRoot: string): Promise<SessionPreviewResult> {
  // Fast path: pi/prime/omp name transcripts `<...>_<sessionId>.jsonl`; a suffix lookup
  // avoids reading and splitting every transcript on disk.
  const direct = await findFilesBySuffix(sessionsRoot, `_${session.id}.jsonl`);
  for (const file of direct) {
    const result = await extractSessionFileIfMatched(file, session.id, session.title);
    if (result) {
      return result;
    }
  }

  // Fallback: scan every transcript for a session header match.
  const sessionFiles = await listJsonlFiles(sessionsRoot);
  for (const file of sessionFiles) {
    const result = await extractSessionFileIfMatched(file, session.id, session.title);
    if (result) {
      return result;
    }
  }

  throw new Error("Session transcript not found for this session.");
}
