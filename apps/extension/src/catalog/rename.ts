import { cleanSessionTitle, setUserTitleIfUnsetInCatalog } from "@agent-resume/core/extension";
import { renameAcpSession } from "../history/rename/acp";
import { RenameHomes } from "../history/rename";
import { AgentSession } from "../history/types";
import { loadCatalogSettings } from "./config";
import { clearUserTitleInCatalog, setUserTitleInCatalog } from "./mutations";

/**
 * Panel-catalog-only rename for external agents (never modifies native provider storage).
 * Panel-owned ACP chats (`provider === "chat"`) still update their own `acp/sessions.jsonl` record.
 */
export async function renameSessionWithCatalog(
  session: AgentSession,
  newTitle: string,
  homes?: RenameHomes
): Promise<string> {
  const title = cleanSessionTitle(newTitle);
  if (!title) {
    throw new Error("Session title cannot be empty.");
  }

  const catalog = loadCatalogSettings();
  if (session.provider === "chat") {
    if (!homes?.panelHome) {
      throw new Error("Panel home is required to rename ACP chat sessions.");
    }
    await renameAcpSession(homes.panelHome, session, title);
    return setUserTitleInCatalog(catalog.dbPath, session.provider, session.id, title);
  }

  return setUserTitleInCatalog(catalog.dbPath, session.provider, session.id, title);
}

export interface SessionTitleUpdate {
  title: string;
  nativeTitle?: string;
  titleOverridden: boolean;
}

/**
 * Derive display/native/override title state after updating a session's panel title.
 */
export function describeSessionTitleUpdate(
  session: Pick<AgentSession, "provider" | "title" | "nativeTitle">,
  savedTitle: string
): SessionTitleUpdate {
  const nativeTitle = session.provider !== "chat" ? (session.nativeTitle || session.title) : undefined;
  const titleOverridden = Boolean(nativeTitle && savedTitle !== nativeTitle);
  return {
    title: savedTitle,
    nativeTitle: titleOverridden ? nativeTitle : undefined,
    titleOverridden
  };
}

/**
 * Rename a session in the panel catalog only if `user_title` is still unset.
 * Never modifies native provider storage.
 */
export async function renameSessionIfUnsetWithCatalog(
  session: AgentSession,
  newTitle: string
): Promise<boolean> {
  const title = cleanSessionTitle(newTitle);
  if (!title) {
    throw new Error("Session title cannot be empty.");
  }

  const catalog = loadCatalogSettings();
  return setUserTitleIfUnsetInCatalog(catalog.dbPath, session.provider, session.id, title);
}

/**
 * Clear the panel-specific `user_title` so the session falls back to its original native title.
 */
export async function resetSessionTitleWithCatalog(session: AgentSession): Promise<string> {
  if (session.provider === "chat") {
    throw new Error("ACP chat sessions do not have a separate native title to restore.");
  }

  const catalog = loadCatalogSettings();
  return clearUserTitleInCatalog(catalog.dbPath, session.provider, session.id);
}
