import { loadAcpMessages } from "../../acp/store";
import { AgentSession } from "../types";
import { PreviewHomes, PreviewMessage, SessionPreviewResult } from "./types";
import { finalizePreviewMessages, isUserOrAssistantRole } from "./text";

export async function previewAcpSession(
  session: AgentSession,
  homes: PreviewHomes
): Promise<SessionPreviewResult> {
  const acpMessages = await loadAcpMessages(homes.panelHome, session.id);
  if (!acpMessages.length) {
    throw new Error("ACP chat transcript not found for this session.");
  }

  const messages: PreviewMessage[] = [];
  for (const entry of acpMessages) {
    if (!isUserOrAssistantRole(entry.role)) {
      continue;
    }

    const thinking = entry.thinking?.trim() || "";
    const text =
      entry.text?.trim() ||
      (entry.images?.length ? entry.images.map((image) => `[Image: ${image.fileName}]`).join(" ") : "");
    if (!text && !thinking) {
      continue;
    }

    messages.push({
      role: entry.role,
      text,
      ...(thinking ? { thinking } : {}),
      ...(Number.isFinite(entry.timestamp) ? { timestamp: new Date(entry.timestamp).toISOString() } : {})
    });
  }

  const result = finalizePreviewMessages(session.title, messages);
  if (!result.messages.length) {
    throw new Error("ACP chat transcript is empty for this session.");
  }

  return result;
}
