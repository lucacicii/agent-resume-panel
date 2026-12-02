import { AgentSession } from "../types";
import { RenameHomes } from "../rename";
import { previewAcpSession } from "./acp";
import { previewAgySession } from "./agy";
import { previewAlmaSession } from "./alma";
import { previewClaudeSession } from "./claude";
import { previewCodexSession } from "./codex";
import { previewCursorSession } from "./cursor";
import { previewGrokSession } from "./grok";
import { previewOpenCodeSession } from "./opencode";
import { previewOmpSession, previewPiSession, previewPrimeSession } from "./pi";
import { SessionPreviewResult } from "./types";

export type { PreviewMessage, SessionPreviewResult } from "./types";

export async function loadSessionPreview(
  session: AgentSession,
  homes: RenameHomes
): Promise<SessionPreviewResult> {
  switch (session.provider) {
    case "codex":
      return previewCodexSession(session, homes);
    case "claude":
      return previewClaudeSession(session, homes);
    case "agy":
      return previewAgySession(session, homes);
    case "grok":
      return previewGrokSession(session, homes);
    case "opencode":
      return previewOpenCodeSession(session, homes);
    case "pi":
      return previewPiSession(session, homes);
    case "prime":
      return previewPrimeSession(session, homes);
    case "omp":
      return previewOmpSession(session, homes);
    case "cursor":
      return previewCursorSession(session, homes);
    case "alma":
      return previewAlmaSession(session, homes);
    case "chat":
      return previewAcpSession(session, homes);
    default:
      throw new Error(`Preview is not supported for provider ${session.provider}.`);
  }
}
