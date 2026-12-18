import * as fs from "node:fs/promises";
import * as path from "node:path";
import { providerRegistry } from "@agent-resume/core/extension";
import { AgentSession } from "../types";
import { RenameHomes } from "../rename";
import { previewAcpSession } from "./acp";
import { previewAgySession } from "./agy";
import { previewAlmaSession } from "./alma";
import { previewClaudeSession } from "./claude";
import { previewCodexSession } from "./codex";
import { previewCursorSession } from "./cursor";
import { listJsonlFiles } from "./fs";
import { previewGrokSession } from "./grok";
import { previewOpenCodeSession } from "./opencode";
import { previewOmpSession, previewPiSession, previewPrimeSession } from "./pi";
import { extractPreviewContent, finalizePreviewMessages, isUserOrAssistantRole } from "./text";
import { PreviewLoader, PreviewMessage, SessionPreviewResult } from "./types";

export type { PreviewMessage, SessionPreviewResult } from "./types";

const previewLoaders = new Map<string, PreviewLoader>([
  ["codex", previewCodexSession],
  ["claude", previewClaudeSession],
  ["agy", previewAgySession],
  ["grok", previewGrokSession],
  ["opencode", previewOpenCodeSession],
  ["pi", previewPiSession],
  ["prime", previewPrimeSession],
  ["omp", previewOmpSession],
  ["cursor", previewCursorSession],
  ["alma", previewAlmaSession],
  ["chat", previewAcpSession]
]);

const MAX_EXTERNAL_PREVIEW_BYTES = 8 * 1024 * 1024;

async function previewExternalJsonlSession(
  session: AgentSession,
  homes: RenameHomes,
  syncSubdir?: string
): Promise<SessionPreviewResult | undefined> {
  const homeDir =
    homes.homes[session.provider] || providerRegistry.resolveHome(session.provider);
  if (!homeDir) {
    return undefined;
  }
  const scanRoot = syncSubdir ? path.join(homeDir, syncSubdir) : homeDir;
  const files = await listJsonlFiles(scanRoot);
  const match = files.find((f) => path.basename(f, path.extname(f)) === session.id);
  if (!match) {
    return { title: session.title, messages: [], warning: `Transcript file not found for ${session.id}.` };
  }
  const st = await fs.stat(match);
  let content: string;
  if (st.size > MAX_EXTERNAL_PREVIEW_BYTES) {
    const handle = await fs.open(match, "r");
    try {
      const buf = Buffer.alloc(MAX_EXTERNAL_PREVIEW_BYTES);
      const { bytesRead } = await handle.read(buf, 0, MAX_EXTERNAL_PREVIEW_BYTES, st.size - MAX_EXTERNAL_PREVIEW_BYTES);
      content = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } else {
    content = await fs.readFile(match, "utf8");
  }
  const messages: PreviewMessage[] = [];
  let parsedRows = 0;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const row = parsed as Record<string, unknown>;
      parsedRows += 1;
      const msg =
        row.message && typeof row.message === "object" && !Array.isArray(row.message)
          ? (row.message as Record<string, unknown>)
          : row;
      const role =
        typeof msg.role === "string"
          ? msg.role
          : typeof row.role === "string"
            ? row.role
            : typeof row.type === "string"
              ? row.type
              : typeof msg.type === "string"
                ? msg.type
                : undefined;
      if (!isUserOrAssistantRole(role)) continue;
      const extracted = extractPreviewContent(msg.content ?? msg.text ?? row.content ?? row.text);
      if (extracted.text || extracted.thinking) {
        messages.push({
          role,
          text: extracted.text,
          thinking: extracted.thinking,
          timestamp: typeof row.timestamp === "string" ? row.timestamp : undefined
        });
      }
    } catch {
      // ignore malformed line
    }
  }
  const warning =
    messages.length > 0
      ? undefined
      : parsedRows === 0
        ? "No readable JSONL messages in transcript."
        : "No user/assistant messages recognized in transcript.";
  return finalizePreviewMessages(session.title, messages, warning);
}

export async function loadSessionPreview(
  session: AgentSession,
  homes: RenameHomes
): Promise<SessionPreviewResult> {
  const loader = previewLoaders.get(session.provider);
  if (loader) {
    return loader(session, homes);
  }
  const plugin = providerRegistry.get(session.provider);
  if (plugin?.manifest.capabilities.preview) {
    const fallback = await previewExternalJsonlSession(session, homes, plugin.manifest.sync?.sessionsSubdir);
    if (fallback) {
      return fallback;
    }
  }
  throw new Error(`Preview is not supported for provider ${session.provider}.`);
}
