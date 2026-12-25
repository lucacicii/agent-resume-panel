import { escapeSqlLiteral, runSqlite, runSqliteJson } from "../sqlite";
import { ensureExtensionCatalogSchema } from "./db";
import { AgentProvider, AgentSession } from "./types";

const MAX_SESSION_TITLE_LENGTH = 180;

export function cleanSessionTitle(input: string): string {
  return input.replace(/\s+/g, " ").trim().slice(0, MAX_SESSION_TITLE_LENGTH);
}

/** Mark sessions archived in the panel catalog only (never modifies native provider storage). */
export async function archiveSessionsInCatalog(
  dbPath: string,
  sessions: Array<Pick<AgentSession, "provider" | "id">>
): Promise<number> {
  if (!sessions.length) {
    return 0;
  }

  const nowMs = Date.now();
  const clauses = sessions.map(
    (session) =>
      `(provider = '${escapeSqlLiteral(session.provider)}' AND agent_session_id = '${escapeSqlLiteral(session.id)}')`
  );

  const rows = await runSqliteJson<{ changes: number }>(
    dbPath,
    `UPDATE sessions
     SET hidden = 1,
         panel_archived_at_ms = COALESCE(panel_archived_at_ms, ${nowMs})
     WHERE ${clauses.join(" OR ")};
     SELECT changes() AS changes;`
  );
  return Number(rows[0]?.changes) || 0;
}

/** Restore sessions from the panel archive and unarchive their parent project if it was archived. */
export async function unarchiveSessionsInCatalog(
  dbPath: string,
  sessions: Array<Pick<AgentSession, "provider" | "id">>
): Promise<number> {
  if (!sessions.length) {
    return 0;
  }

  const nowMs = Date.now();
  const clauses = sessions.map(
    (session) =>
      `(provider = '${escapeSqlLiteral(session.provider)}' AND agent_session_id = '${escapeSqlLiteral(session.id)}')`
  );
  const where = clauses.join(" OR ");

  const projectRows = await runSqliteJson<{ project_id: string | null }>(
    dbPath,
    `SELECT DISTINCT project_id FROM sessions
     WHERE (${where}) AND project_id IS NOT NULL AND TRIM(project_id) != '';`
  );

  const rows = await runSqliteJson<{ changes: number }>(
    dbPath,
    `UPDATE sessions
     SET hidden = 0,
         panel_archived_at_ms = NULL
     WHERE (${where}) AND hidden = 1;
     SELECT changes() AS changes;`
  );

  const projectIds = projectRows
    .map((row) => row.project_id?.trim())
    .filter((id): id is string => Boolean(id));
  if (projectIds.length > 0) {
    const idList = projectIds.map((id) => `'${escapeSqlLiteral(id)}'`).join(", ");
    await runSqlite(
      dbPath,
      `UPDATE projects
       SET hidden = 0,
           archived_at_ms = NULL,
           last_seen_at_ms = ${nowMs},
           updated_at_ms = ${nowMs}
       WHERE project_id IN (${idList}) AND hidden = 1;`
    );
  }

  return Number(rows[0]?.changes) || 0;
}

export async function unarchiveAllSessionsInCatalog(dbPath: string): Promise<number> {
  const rows = await runSqliteJson<{ changes: number }>(
    dbPath,
    `UPDATE sessions SET hidden = 0, panel_archived_at_ms = NULL WHERE hidden = 1;
     SELECT changes() AS changes;`
  );
  return Number(rows[0]?.changes) || 0;
}

export async function unarchiveSessionInCatalog(
  dbPath: string,
  provider: AgentProvider,
  sessionId: string
): Promise<boolean> {
  const count = await unarchiveSessionsInCatalog(dbPath, [{ provider, id: sessionId }]);
  return count > 0;
}

export async function setUserTitleInCatalog(
  dbPath: string,
  provider: AgentProvider,
  sessionId: string,
  userTitle: string
): Promise<string> {
  const title = cleanSessionTitle(userTitle);
  if (!title) {
    throw new Error("Session title cannot be empty.");
  }

  const result = await runSqliteJson<{ changes: number }>(
    dbPath,
    `UPDATE sessions SET user_title = '${escapeSqlLiteral(title)}'
     WHERE provider = '${escapeSqlLiteral(provider)}' AND agent_session_id = '${escapeSqlLiteral(sessionId)}';
     SELECT changes() AS changes;`
  );

  if ((result[0]?.changes ?? 0) < 1) {
    throw new Error(`Session not found in catalog: ${provider}:${sessionId}`);
  }
  return title;
}

/**
 * Clear a session's panel-specific display title so it falls back to its native title.
 * Marks background auto-rename state as done so a manual reset is not immediately overwritten.
 */
export async function clearUserTitleInCatalog(
  dbPath: string,
  provider: AgentProvider,
  sessionId: string
): Promise<string> {
  await ensureExtensionCatalogSchema(dbPath);
  const escapedProvider = escapeSqlLiteral(provider);
  const escapedSessionId = escapeSqlLiteral(sessionId);
  const nowMs = Date.now();

  const existing = await runSqliteJson<{ title: string }>(
    dbPath,
    `SELECT title FROM sessions
     WHERE provider = '${escapedProvider}' AND agent_session_id = '${escapedSessionId}'
     LIMIT 1;`
  );
  if (existing.length === 0) {
    throw new Error(`Session not found in catalog: ${provider}:${sessionId}`);
  }

  await runSqlite(
    dbPath,
    `UPDATE sessions SET user_title = NULL
     WHERE provider = '${escapedProvider}' AND agent_session_id = '${escapedSessionId}';
     INSERT INTO session_auto_rename_state (
       provider, agent_session_id, status, attempts, last_error, claimed_at_ms, updated_at_ms
     ) VALUES (
       '${escapedProvider}', '${escapedSessionId}', 'done', 0, NULL, NULL, ${nowMs}
     )
     ON CONFLICT(provider, agent_session_id) DO UPDATE SET
       status = 'done',
       last_error = NULL,
       claimed_at_ms = NULL,
       updated_at_ms = ${nowMs};`
  );

  return (existing[0]?.title || sessionId).trim();
}

export async function setSessionSummaryInCatalog(
  dbPath: string,
  provider: AgentProvider,
  sessionId: string,
  language: string,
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
