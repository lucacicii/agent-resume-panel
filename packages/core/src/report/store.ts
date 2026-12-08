import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ensureExtensionCatalogSchema } from "../catalog/db";
import { type AgentSession, type CatalogSessionRow, toAgentSession } from "../catalog/types";
import { escapeSqlLiteral, runSqlite, runSqliteJson, runSqliteReadOnlyJson } from "../sqlite";
import type { ReportEntry, ReportLevel } from "./schema";

interface ReportEntryRow {
  id: string;
  level: string;
  period_start_ms: number;
  period_end_ms: number;
  title: string | null;
  content: string;
  created_at_ms: number;
}

function rowToEntry(row: ReportEntryRow): ReportEntry {
  return {
    id: row.id,
    level: row.level,
    periodStartMs: Number(row.period_start_ms),
    periodEndMs: Number(row.period_end_ms),
    title: row.title ?? null,
    content: row.content,
    createdAtMs: Number(row.created_at_ms)
  };
}

function isMissingSchemaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("no such table") ||
    message.includes("unable to open database file") ||
    message.includes("does not exist")
  );
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function legacyDesktopDbPath(panelHome: string): string {
  return path.join(panelHome, "desktop.db");
}

export async function upsertReportEntry(catalogDbPath: string, entry: ReportEntry): Promise<void> {
  await ensureExtensionCatalogSchema(catalogDbPath);
  const titleSql = entry.title === null ? "NULL" : `'${escapeSqlLiteral(entry.title)}'`;
  const sql = `
    INSERT INTO report_entries (id, level, period_start_ms, period_end_ms, title, content, created_at_ms)
    VALUES (
      '${escapeSqlLiteral(entry.id)}',
      '${escapeSqlLiteral(entry.level)}',
      ${Math.floor(entry.periodStartMs)},
      ${Math.floor(entry.periodEndMs)},
      ${titleSql},
      '${escapeSqlLiteral(entry.content)}',
      ${Math.floor(entry.createdAtMs)}
    )
    ON CONFLICT(id) DO UPDATE SET
      level = excluded.level,
      period_start_ms = excluded.period_start_ms,
      period_end_ms = excluded.period_end_ms,
      title = excluded.title,
      content = excluded.content,
      created_at_ms = excluded.created_at_ms;
  `;
  await runSqlite(catalogDbPath, sql);
}

export async function getReportEntry(
  catalogDbPath: string,
  id: string,
  legacyDbPath?: string
): Promise<ReportEntry | undefined> {
  await ensureExtensionCatalogSchema(catalogDbPath);
  const sql = `
    SELECT id, level, period_start_ms, period_end_ms, title, content, created_at_ms
    FROM report_entries
    WHERE id = '${escapeSqlLiteral(id)}'
    LIMIT 1;
  `;
  const rows = await runSqliteJson<ReportEntryRow>(catalogDbPath, sql);
  if (rows.length > 0) {
    return rowToEntry(rows[0]);
  }
  if (legacyDbPath && (await fileExists(legacyDbPath))) {
    try {
      const legacyRows = await runSqliteReadOnlyJson<ReportEntryRow>(legacyDbPath, sql);
      if (legacyRows.length > 0) {
        return rowToEntry(legacyRows[0]);
      }
    } catch (error) {
      if (!isMissingSchemaError(error)) {
        throw error;
      }
    }
  }
  return undefined;
}

export async function listReportEntriesInRange(
  catalogDbPath: string,
  fromMs: number,
  toMs: number,
  options?: { level?: ReportLevel | string; legacyDesktopDbPath?: string }
): Promise<ReportEntry[]> {
  await ensureExtensionCatalogSchema(catalogDbPath);
  const levelClause = options?.level
    ? `AND level = '${escapeSqlLiteral(options.level)}'`
    : "";
  const sql = `
    SELECT id, level, period_start_ms, period_end_ms, title, content, created_at_ms
    FROM report_entries
    WHERE period_end_ms > ${Math.floor(fromMs)}
      AND period_start_ms < ${Math.floor(toMs)}
      ${levelClause}
    ORDER BY period_start_ms DESC, created_at_ms DESC;
  `;
  const primaryRows = await runSqliteJson<ReportEntryRow>(catalogDbPath, sql);
  const byId = new Map<string, ReportEntry>();
  for (const row of primaryRows) {
    byId.set(row.id, rowToEntry(row));
  }

  const legacyPath = options?.legacyDesktopDbPath;
  if (legacyPath && (await fileExists(legacyPath))) {
    try {
      const legacyRows = await runSqliteReadOnlyJson<ReportEntryRow>(legacyPath, sql);
      for (const row of legacyRows) {
        if (!byId.has(row.id)) {
          byId.set(row.id, rowToEntry(row));
        }
      }
    } catch (error) {
      if (!isMissingSchemaError(error)) {
        throw error;
      }
    }
  }

  return [...byId.values()].sort(
    (a, b) => b.periodStartMs - a.periodStartMs || b.createdAtMs - a.createdAtMs
  );
}

export async function listSessionsInRange(
  catalogDbPath: string,
  fromMs: number,
  toMs: number,
  limit = 500
): Promise<AgentSession[]> {
  if (!(await fileExists(catalogDbPath))) {
    return [];
  }
  await ensureExtensionCatalogSchema(catalogDbPath);
  const capped = Math.max(1, Math.min(limit, 2000));
  const sql = `
    SELECT
      provider,
      agent_session_id,
      project_path,
      title,
      user_title,
      created_at_ms,
      updated_at_ms,
      message_count,
      source,
      model,
      branch,
      session_summary,
      session_summary_language,
      session_summary_at_ms
    FROM sessions
    WHERE archived = 0
      AND panel_archived_at_ms IS NULL
      AND updated_at_ms >= ${Math.floor(fromMs)}
      AND updated_at_ms < ${Math.floor(toMs)}
    ORDER BY updated_at_ms DESC
    LIMIT ${capped};
  `;
  try {
    const rows = await runSqliteReadOnlyJson<CatalogSessionRow>(catalogDbPath, sql);
    return rows.map((row) => toAgentSession(row));
  } catch (error) {
    if (isMissingSchemaError(error)) {
      return [];
    }
    throw error;
  }
}
