import * as path from "node:path";
import { AgentSession } from "../types";
import { readJsonLines } from "../jsonl";
import { PreviewHomes, SessionPreviewResult } from "./types";
import { extractPreviewContent, finalizePreviewMessages, isUserOrAssistantRole } from "./text";
import { findFilesByName, listJsonlFiles } from "./fs";

interface ClaudeProjectRow {
  type?: string;
  sessionId?: string;
  isMeta?: boolean;
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
}

function rowsToMessages(rows: ClaudeProjectRow[]): SessionPreviewResult["messages"] {
  const messages: SessionPreviewResult["messages"] = [];
  for (const row of rows) {
    if (row.isMeta) {
      continue;
    }
    if (row.type !== "user" && row.type !== "assistant") {
      continue;
    }
    if (!isUserOrAssistantRole(row.type)) {
      continue;
    }

    const extracted = extractPreviewContent(row.message?.content);
    if (!extracted.text && !extracted.thinking) {
      continue;
    }

    messages.push({
      role: row.type,
      text: extracted.text,
      thinking: extracted.thinking || undefined,
      timestamp: row.timestamp
    });
  }
  return messages;
}

export async function previewClaudeSession(
  session: AgentSession,
  homes: PreviewHomes
): Promise<SessionPreviewResult> {
  const projectRoot = path.join(homes.homes.claude ?? "", "projects");

  // Fast path: the transcript file is named `<sessionId>.jsonl`; locate it directly instead
  // of reading and parsing every transcript on disk.
  const direct = await findFilesByName(projectRoot, `${session.id}.jsonl`);
  for (const file of direct) {
    const rows = await readJsonLines<ClaudeProjectRow>(file);
    const messages = rowsToMessages(rows);
    if (messages.length) {
      return finalizePreviewMessages(session.title, messages);
    }
  }

  // Fallback: resumed transcripts can keep an older filename; find the session by its
  // per-row sessionId instead.
  const files = await listJsonlFiles(projectRoot);
  for (const file of files) {
    const rows = await readJsonLines<ClaudeProjectRow>(file);
    const sessionIds = new Set(rows.map((row) => row.sessionId).filter(Boolean) as string[]);
    if (!sessionIds.has(session.id)) {
      continue;
    }
    const messages = rowsToMessages(rows);
    if (messages.length) {
      return finalizePreviewMessages(session.title, messages);
    }
  }

  throw new Error("Claude transcript not found for this session.");
}
