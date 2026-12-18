import { AgentSession } from "../types";
import { renameAgySession } from "./agy";
import { renameAlmaSession } from "./alma";
import { renameClaudeSession } from "./claude";
import { renameCodexSession } from "./codex";
import { renameGrokSession } from "./grok";
import { renameOpenCodeSession } from "./opencode";
import { renameAcpSession } from "./acp";
import { renameOmpSession, renamePiSession, renamePrimeSession } from "./pi";

export interface RenameHomes {
  panelHome: string;
  homes: Record<string, string>;
}

function cleanTitle(input: string): string {
  return input.replace(/\s+/g, " ").trim().slice(0, 180);
}

export type SessionRenamer = (
  homes: RenameHomes,
  session: AgentSession,
  title: string
) => Promise<void>;

const sessionRenamers = new Map<string, SessionRenamer>([
  ["codex", (homes, session, title) => renameCodexSession(homes.homes.codex ?? "", session, title)],
  ["claude", (homes, session, title) => renameClaudeSession(homes.homes.claude ?? "", session, title)],
  ["agy", (homes, session, title) => renameAgySession(homes.homes.agy ?? "", session, title)],
  ["grok", (homes, session, title) => renameGrokSession(homes.homes.grok ?? "", session, title)],
  ["opencode", (homes, session, title) => renameOpenCodeSession(homes.homes.opencode ?? "", session, title)],
  ["pi", (homes, session, title) => renamePiSession(homes.homes.pi ?? "", session, title)],
  ["prime", (homes, session, title) => renamePrimeSession(homes.homes.prime ?? "", session, title)],
  ["omp", (homes, session, title) => renameOmpSession(homes.homes.omp ?? "", session, title)],
  ["cursor", async () => {}],
  ["cursor-ide", async () => {}],
  ["alma", (homes, session, title) => renameAlmaSession(homes.homes.alma ?? "", session, title)],
  ["chat", (homes, session, title) => renameAcpSession(homes.panelHome, session, title)]
]);

export async function renameSession(
  session: AgentSession,
  newTitle: string,
  homes: RenameHomes
): Promise<void> {
  const title = cleanTitle(newTitle);
  if (!title) {
    throw new Error("Session title cannot be empty.");
  }

  const renamer = sessionRenamers.get(session.provider);
  if (!renamer) {
    throw new Error(`Rename is not supported for provider ${session.provider}.`);
  }
  return renamer(homes, session, title);
}
