import { normalizeProjectPath, toPortableKey } from "../pathUtils";
import { escapeSqlLiteral, runSqlite, runSqliteJson } from "../sqlite";
import { GtdStatus, isGtdStatus } from "./types";

interface SessionGtdRow {
  provider: string;
  agent_session_id: string;
  status: string;
}

export function sessionGtdKey(provider: string, sessionId: string): string {
  return `${provider}:${sessionId}`;
}

export async function loadSessionGtdMap(dbPath: string): Promise<Record<string, GtdStatus>> {
  const rows = await runSqliteJson<SessionGtdRow>(
    dbPath,
    "SELECT provider, agent_session_id, status FROM session_gtd;"
  );

  const output: Record<string, GtdStatus> = {};
  for (const row of rows) {
    if (!isGtdStatus(row.status)) {
      continue;
    }
    output[sessionGtdKey(row.provider, row.agent_session_id)] = row.status;
  }
  return output;
}

export async function getSessionGtdStatus(
  dbPath: string,
  provider: string,
  sessionId: string
): Promise<GtdStatus | undefined> {
  const rows = await runSqliteJson<Pick<SessionGtdRow, "status">>(
    dbPath,
    `SELECT status FROM session_gtd
     WHERE provider = '${escapeSqlLiteral(provider)}'
       AND agent_session_id = '${escapeSqlLiteral(sessionId)}'
     LIMIT 1;`
  );
  const status = rows[0]?.status;
  return status && isGtdStatus(status) ? status : undefined;
}

export async function setSessionGtdStatus(
  dbPath: string,
  provider: string,
  sessionId: string,
  status: GtdStatus
): Promise<void> {
  const nowMs = Date.now();
  await runSqlite(
    dbPath,
    `INSERT INTO session_gtd (provider, agent_session_id, status, updated_at_ms)
     VALUES (
       '${escapeSqlLiteral(provider)}',
       '${escapeSqlLiteral(sessionId)}',
       '${escapeSqlLiteral(status)}',
       ${nowMs}
     )
     ON CONFLICT(provider, agent_session_id) DO UPDATE SET
       status = excluded.status,
       updated_at_ms = excluded.updated_at_ms;`
  );
}

export async function clearSessionGtdStatus(
  dbPath: string,
  provider: string,
  sessionId: string
): Promise<void> {
  await runSqlite(
    dbPath,
    `DELETE FROM session_gtd
     WHERE provider = '${escapeSqlLiteral(provider)}'
       AND agent_session_id = '${escapeSqlLiteral(sessionId)}';`
  );
}

/** Batch-upsert GTD status for multiple sessions. Returns number of updated rows. */
export async function setSessionsGtdStatus(
  dbPath: string,
  sessions: ReadonlyArray<{ provider: string; id: string }>,
  status: GtdStatus
): Promise<number> {
  if (!sessions.length) {
    return 0;
  }
  const nowMs = Date.now();
  const statusLit = escapeSqlLiteral(status);
  const values = sessions
    .map(
      (s) =>
        `('${escapeSqlLiteral(s.provider)}', '${escapeSqlLiteral(s.id)}', '${statusLit}', ${nowMs})`
    )
    .join(", ");
  await runSqlite(
    dbPath,
    `INSERT INTO session_gtd (provider, agent_session_id, status, updated_at_ms)
     VALUES ${values}
     ON CONFLICT(provider, agent_session_id) DO UPDATE SET
       status = excluded.status,
       updated_at_ms = excluded.updated_at_ms;`
  );
  return sessions.length;
}

/** Batch-clear GTD status for multiple sessions. Returns number of deleted rows. */
export async function clearSessionsGtdStatus(
  dbPath: string,
  sessions: ReadonlyArray<{ provider: string; id: string }>
): Promise<number> {
  if (!sessions.length) {
    return 0;
  }
  const clauses = sessions.map(
    (s) =>
      `(provider = '${escapeSqlLiteral(s.provider)}' AND agent_session_id = '${escapeSqlLiteral(s.id)}')`
  );
  const rows = await runSqliteJson<{ changes: number }>(
    dbPath,
    `DELETE FROM session_gtd
     WHERE ${clauses.join(" OR ")};
     SELECT changes() AS changes;`
  );
  return Number(rows[0]?.changes) || 0;
}

/** Clear all session GTD rows with a given status, optionally scoped to a projectPath. */
export async function clearSessionGtdByStatus(
  dbPath: string,
  status: GtdStatus,
  projectPath?: string
): Promise<number> {
  const statusLit = escapeSqlLiteral(status);
  const trimmedProject = projectPath?.trim();
  if (trimmedProject) {
    const normalized = normalizeProjectPath(trimmedProject);
    const portable = toPortableKey(normalized);
    const escapedNorm = escapeSqlLiteral(normalized);
    const projectMatches = [
      `s.project_path = '${escapedNorm}'`,
      `s.native_project_path = '${escapedNorm}'`,
      `s.project_path LIKE '${escapedNorm}/%'`,
      `s.native_project_path LIKE '${escapedNorm}/%'`
    ];
    if (portable && portable !== normalized) {
      const escapedPortable = escapeSqlLiteral(portable);
      projectMatches.push(
        `s.project_path = '${escapedPortable}'`,
        `s.native_project_path = '${escapedPortable}'`,
        `s.project_path LIKE '${escapedPortable}/%'`,
        `s.native_project_path LIKE '${escapedPortable}/%'`
      );
    }
    const rows = await runSqliteJson<{ changes: number }>(
      dbPath,
      `DELETE FROM session_gtd
       WHERE status = '${statusLit}'
         AND EXISTS (
           SELECT 1
           FROM sessions s
           LEFT JOIN projects p ON p.project_id = s.project_id
           WHERE s.provider = session_gtd.provider
             AND s.agent_session_id = session_gtd.agent_session_id
             AND s.hidden = 0
             AND COALESCE(p.hidden, 0) = 0
             AND (${projectMatches.join(" OR ")})
         );
       SELECT changes() AS changes;`
    );
    return Number(rows[0]?.changes) || 0;
  }

  const rows = await runSqliteJson<{ changes: number }>(
    dbPath,
    `DELETE FROM session_gtd
     WHERE status = '${statusLit}';
     SELECT changes() AS changes;`
  );
  return Number(rows[0]?.changes) || 0;
}
