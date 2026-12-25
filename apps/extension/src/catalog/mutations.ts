import {
  archiveSessionsInCatalog as coreArchiveSessionsInCatalog,
  clearUserTitleInCatalog as coreClearUserTitleInCatalog,
  setUserTitleInCatalog as coreSetUserTitleInCatalog,
  unarchiveSessionsInCatalog as coreUnarchiveSessionsInCatalog,
  unarchiveSessionInCatalog as coreUnarchiveSessionInCatalog
} from "@agent-resume/core/extension";
import { AgentSession } from "../history/types";
import { escapeSqlLiteral, runSqliteJson } from "../history/sqlite";
import type { LlmOutputLanguage } from "@agent-resume/core/extension";

/** Archive sessions in the panel catalog only; never modifies native agent storage. */
export async function archiveSessionsInCatalog(
  dbPath: string,
  sessions: Array<Pick<AgentSession, "provider" | "id">>
): Promise<number> {
  return coreArchiveSessionsInCatalog(dbPath, sessions);
}

/** Restore archived sessions from the panel archive (and unarchive parent project if needed). */
export async function unarchiveSessionsInCatalog(
  dbPath: string,
  sessions: Array<Pick<AgentSession, "provider" | "id">>
): Promise<number> {
  return coreUnarchiveSessionsInCatalog(dbPath, sessions);
}

export async function unarchiveSessionInCatalog(
  dbPath: string,
  provider: AgentSession["provider"],
  sessionId: string
): Promise<boolean> {
  return coreUnarchiveSessionInCatalog(dbPath, provider, sessionId);
}

export async function setUserTitleInCatalog(
  dbPath: string,
  provider: AgentSession["provider"],
  sessionId: string,
  userTitle: string
): Promise<string> {
  return coreSetUserTitleInCatalog(dbPath, provider, sessionId, userTitle);
}

export async function clearUserTitleInCatalog(
  dbPath: string,
  provider: AgentSession["provider"],
  sessionId: string
): Promise<string> {
  return coreClearUserTitleInCatalog(dbPath, provider, sessionId);
}

export async function setSessionSummaryInCatalog(
  dbPath: string,
  provider: AgentSession["provider"],
  sessionId: string,
  language: LlmOutputLanguage,
  summary: string
): Promise<void> {
  const trimmed = summary.trim();
  if (!trimmed) {
    throw new Error("Session summary cannot be empty.");
  }

  const nowMs = Date.now();
  const result = await runSqliteJson<{ changes: number }>(
    dbPath,
    `UPDATE sessions SET
      session_summary = '${escapeSqlLiteral(trimmed)}',
      session_summary_language = '${escapeSqlLiteral(language)}',
      session_summary_at_ms = ${nowMs}
     WHERE provider = '${escapeSqlLiteral(provider)}' AND agent_session_id = '${escapeSqlLiteral(sessionId)}';
     SELECT changes() AS changes;`
  );

  if ((result[0]?.changes ?? 0) < 1) {
    throw new Error(`Session not found in catalog: ${provider}:${sessionId}`);
  }
}