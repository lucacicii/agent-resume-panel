import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ensureExtensionCatalogSchema } from "../catalog/db";
import { type AgentSession, type CatalogSessionKeyRow, toAgentSession } from "../catalog/types";
import { escapeSqlLiteral, runSqlite, runSqliteJson, runSqliteReadOnlyJson } from "../sqlite";
import { dayKeyFromMs } from "./calendar";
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

/** Desktop-private store that predated the catalog split: `<panelHome>/.desktop/desktop.db`. */
export function legacyDesktopDbPath(panelHome: string): string {
  return path.join(panelHome, ".desktop", "desktop.db");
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

interface ReportEntryOrderRow {
  id: string;
  period_start_ms: number;
  created_at_ms: number;
}

interface ReportEntriesQueryOptions {
  level?: ReportLevel | string;
  legacyDesktopDbPath?: string;
}

/** Catalog rows first, then legacy-only rows; newest period first, then newest creation. */
async function queryReportEntriesInRange<TRow extends ReportEntryOrderRow>(
  catalogDbPath: string,
  columns: string,
  fromMs: number,
  toMs: number,
  options?: ReportEntriesQueryOptions
): Promise<TRow[]> {
  await ensureExtensionCatalogSchema(catalogDbPath);
  const levelClause = options?.level
    ? `AND level = '${escapeSqlLiteral(options.level)}'`
    : "";
  const sql = `
    SELECT ${columns}
    FROM report_entries
    WHERE period_end_ms > ${Math.floor(fromMs)}
      AND period_start_ms < ${Math.floor(toMs)}
      ${levelClause}
    ORDER BY period_start_ms DESC, created_at_ms DESC;
  `;
  const byId = new Map<string, TRow>();
  for (const row of await runSqliteJson<TRow>(catalogDbPath, sql)) {
    byId.set(row.id, row);
  }

  const legacyPath = options?.legacyDesktopDbPath;
  if (legacyPath && (await fileExists(legacyPath))) {
    try {
      const legacyRows = await runSqliteReadOnlyJson<TRow>(legacyPath, sql);
      for (const row of legacyRows) {
        if (!byId.has(row.id)) {
          byId.set(row.id, row);
        }
      }
    } catch (error) {
      if (!isMissingSchemaError(error)) {
        throw error;
      }
    }
  }

  return [...byId.values()].sort(
    (a, b) =>
      Number(b.period_start_ms) - Number(a.period_start_ms) ||
      Number(b.created_at_ms) - Number(a.created_at_ms)
  );
}

export async function listReportEntriesInRange(
  catalogDbPath: string,
  fromMs: number,
  toMs: number,
  options?: ReportEntriesQueryOptions
): Promise<ReportEntry[]> {
  const rows = await queryReportEntriesInRange<ReportEntryRow>(
    catalogDbPath,
    "id, level, period_start_ms, period_end_ms, title, content, created_at_ms",
    fromMs,
    toMs,
    options
  );
  return rows.map(rowToEntry);
}

/** Same rows and order as {@link listReportEntriesInRange}, without reading report bodies. */
export async function listReportEntryIdsInRange(
  catalogDbPath: string,
  fromMs: number,
  toMs: number,
  options?: ReportEntriesQueryOptions
): Promise<string[]> {
  const rows = await queryReportEntriesInRange(
    catalogDbPath,
    "id, period_start_ms, created_at_ms",
    fromMs,
    toMs,
    options
  );
  return rows.map((row) => row.id);
}

/** Sessions updated in [fromMs, toMs), including archived and hidden sessions/projects. */
async function querySessionsInRange<T>(
  catalogDbPath: string,
  fromMs: number,
  toMs: number,
  columns: string,
  tail: string
): Promise<T[]> {
  if (!(await fileExists(catalogDbPath))) {
    return [];
  }
  await ensureExtensionCatalogSchema(catalogDbPath);
  const sql = `
    SELECT ${columns}
    FROM sessions s
    LEFT JOIN projects p
      ON p.project_id = s.project_id
    WHERE s.updated_at_ms >= ${Math.floor(fromMs)}
      AND s.updated_at_ms < ${Math.floor(toMs)}
    ${tail};
  `;
  try {
    return await runSqliteReadOnlyJson<T>(catalogDbPath, sql);
  } catch (error) {
    if (isMissingSchemaError(error)) {
      return [];
    }
    throw error;
  }
}

/**
 * Sessions updated in [fromMs, toMs), newest first (including archived sessions and
 * sessions under archived projects). Light projection for lists and digests: identity,
 * display title, project path, update time, and archive state.
 */
export async function listSessionsInRange(
  catalogDbPath: string,
  fromMs: number,
  toMs: number,
  limit = 500
): Promise<AgentSession[]> {
  const capped = Math.max(1, Math.min(limit, 2000));
  const rows = await querySessionsInRange<CatalogSessionKeyRow>(
    catalogDbPath,
    fromMs,
    toMs,
    [
      "s.provider",
      "s.agent_session_id",
      "s.project_path",
      "s.title",
      "s.user_title",
      "s.updated_at_ms",
      "s.archived",
      "CASE WHEN s.hidden != 0 OR COALESCE(p.hidden, 0) != 0 THEN 1 ELSE 0 END AS hidden",
      "s.panel_archived_at_ms"
    ].join(", "),
    `ORDER BY s.updated_at_ms DESC LIMIT ${capped}`
  );
  return rows.map((row) => toAgentSession(row));
}

/** Day keys (dayKeyFromMs) of sessions updated in [fromMs, toMs), including archived ones. */
export async function listSessionDayKeysInRange(
  catalogDbPath: string,
  fromMs: number,
  toMs: number
): Promise<string[]> {
  const rows = await querySessionsInRange<{ updated_at_ms: number }>(
    catalogDbPath,
    fromMs,
    toMs,
    "s.updated_at_ms",
    ""
  );
  const dayKeys = new Set<string>();
  for (const row of rows) {
    dayKeys.add(dayKeyFromMs(row.updated_at_ms));
  }
  return [...dayKeys];
}
