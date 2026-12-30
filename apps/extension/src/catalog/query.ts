import * as path from "node:path";
import { expandPortableKey, toPortableKey } from "@agent-resume/core/extension";
import { isFavoriteProject } from "../favorites/projectFavorites";
import { AgentSession } from "../history/types";
import { runSqliteJson } from "../history/sqlite";
import type { LlmOutputLanguage } from "@agent-resume/core/extension";
import {
  buildProjectRootsSqlWhere,
  matchesProjectScope,
  ProjectFilterScope
} from "../filter/projectFilter";
import { ProjectSessionSortMode } from "../tree/projectSessionSort";
import { GtdStatus, GTD_STATUSES } from "./gtd";
import { CatalogSessionRow, SessionSummaryPolicy, toAgentSession } from "./types";

export type CatalogArchiveScope = "active" | "archived" | "all";
export type SessionKindFilter = "all" | "cli" | "acp";

export interface CatalogProjectGroupSummary {
  groupKey: string;
  projectPath: string;
  projectId?: string;
  sessionCount: number;
  latestUpdatedAt: number;
  favorited: boolean;
  candidatePaths: string[];
}

export interface CatalogArchivedProjectSummary {
  groupKey: string;
  projectPath: string;
  projectId: string;
  portableKey: string;
  sessionCount: number;
  latestUpdatedAt: number;
  archivedAtMs: number;
  candidatePaths: string[];
}

export interface CatalogSessionsPage {
  sessions: AgentSession[];
  total: number;
}

export interface CatalogSearchPageRequest {
  limit?: number;
  offset?: number;
  search?: string;
  projectPath?: string;
  projectCandidatePaths?: string[];
  projectId?: string;
  gtdFilter?: string | null;
  providers?: string[];
  olderThanMs?: number;
  archiveScope?: CatalogArchiveScope;
  outputLanguage?: LlmOutputLanguage;
  summaryPolicy?: SessionSummaryPolicy;
}

export async function queryVisibleSessionCount(
  dbPath: string,
  projectFilter?: ProjectFilterScope,
  sessionKindFilter?: SessionKindFilter
): Promise<number> {
  const projectClause = projectFilter
    ? ` AND (${buildProjectRootsSqlWhere("s", projectFilter, escapeSql)})`
    : "";
  const kindClause = buildSessionKindSqlWhere("s", sessionKindFilter);
  const rows = await runSqliteJson<{ total: number }>(
    dbPath,
    `SELECT COUNT(*) AS total
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0${projectClause}${kindClause};`
  );
  return Number(rows[0]?.total) || 0;
}

export async function queryRecentSessionsPage(
  dbPath: string,
  options: {
    limit: number;
    offset?: number;
    outputLanguage?: LlmOutputLanguage;
    summaryPolicy?: SessionSummaryPolicy;
    projectFilter?: ProjectFilterScope;
    sessionKindFilter?: SessionKindFilter;
  }
): Promise<CatalogSessionsPage> {
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const requestedLimit = Math.max(0, Math.min(Math.floor(options.limit), 5_000));
  const projectClause = options.projectFilter
    ? ` AND (${buildProjectRootsSqlWhere("s", options.projectFilter, escapeSql)})`
    : "";
  const kindClause = buildSessionKindSqlWhere("s", options.sessionKindFilter);
  if (requestedLimit <= 0) {
    const rows = await runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total
       FROM sessions s
       LEFT JOIN projects p ON p.project_id = s.project_id
       WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0${projectClause}${kindClause};`
    );
    return { sessions: [], total: Number(rows[0]?.total) || 0 };
  }
  // Count and page run concurrently; the requested limit bounds the fetch and the
  // total-aware clamp slices afterwards, replacing the serial count→page round-trips.
  const [countRows, fetched] = await Promise.all([
    runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total
       FROM sessions s
       LEFT JOIN projects p ON p.project_id = s.project_id
       WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0${projectClause}${kindClause};`
    ),
    runSqliteJson<CatalogSessionRow>(
      dbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
      s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden, s.panel_archived_at_ms, s.last_synced_at_ms,
      s.session_summary, s.session_summary_language, s.session_summary_at_ms, s.project_id, s.native_project_path
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0${projectClause}${kindClause}
     ORDER BY s.updated_at_ms DESC, s.provider ASC, s.agent_session_id ASC
     LIMIT ${requestedLimit} OFFSET ${offset};`
    )
  ]);
  const total = Number(countRows[0]?.total) || 0;
  const remaining = Math.max(0, total - offset);
  const limit = Math.max(0, Math.min(requestedLimit, remaining));
  return {
    sessions: fetched.slice(0, limit).map((row) => toAgentSession(row, options.outputLanguage, options.summaryPolicy ?? "match")),
    total
  };
}

interface ProjectGroupAccumulator {
  groupKey: string;
  projectPath: string;
  projectId?: string;
  sessionCount: number;
  latestUpdatedAt: number;
  candidatePaths: Set<string>;
}

export async function queryProjectGroupSummaries(
  dbPath: string,
  favoriteProjects: string[] = [],
  projectFilter?: ProjectFilterScope,
  sessionKindFilter?: SessionKindFilter
): Promise<CatalogProjectGroupSummary[]> {
  const projectClause = projectFilter
    ? ` AND (${buildProjectRootsSqlWhere("s", projectFilter, escapeSql)})`
    : "";
  const kindClause = buildSessionKindSqlWhere("s", sessionKindFilter);
  const rows = await runSqliteJson<{
    project_id: string | null;
    project_path: string;
    cnt: number;
    max_u: number;
  }>(
    dbPath,
    `SELECT s.project_id, s.project_path, COUNT(*) AS cnt, MAX(s.updated_at_ms) AS max_u
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0${projectClause}${kindClause}
     GROUP BY s.project_id, s.project_path
     ORDER BY max_u DESC;`
  );

  const groups = new Map<string, ProjectGroupAccumulator>();

  for (const row of rows) {
    const rawPath = row.project_path?.trim() || process.env.HOME || "";
    const resolvedPath = path.resolve(rawPath);
    const projectId = row.project_id?.trim() || undefined;
    const groupKey = projectId ? `id:${projectId}` : `key:${toPortableKey(resolvedPath)}`;
    const count = Number(row.cnt) || 0;
    const latest = Number(row.max_u) || 0;
    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, {
        groupKey,
        projectPath: resolvedPath,
        projectId,
        sessionCount: count,
        latestUpdatedAt: latest,
        candidatePaths: new Set([rawPath, resolvedPath])
      });
    } else {
      existing.sessionCount += count;
      if (latest > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = latest;
        existing.projectPath = resolvedPath;
      }
      existing.candidatePaths.add(rawPath);
      existing.candidatePaths.add(resolvedPath);
    }
  }

  // Sessions of one folder can carry different project_id values (same path, one with id, one
  // without). They must render as a single project node: a path-keyed tree item id would otherwise
  // be registered twice ("Element with id agentResume.project:<path> is already registered").
  const byPath = new Map<string, ProjectGroupAccumulator>();
  for (const group of groups.values()) {
    const existing = byPath.get(group.projectPath);
    if (!existing) {
      byPath.set(group.projectPath, { ...group, candidatePaths: new Set(group.candidatePaths) });
      continue;
    }
    existing.sessionCount += group.sessionCount;
    if (group.latestUpdatedAt >= existing.latestUpdatedAt) {
      existing.latestUpdatedAt = group.latestUpdatedAt;
      existing.projectId = group.projectId;
      existing.groupKey = group.groupKey;
    }
    for (const candidate of group.candidatePaths) {
      existing.candidatePaths.add(candidate);
    }
  }

  return [...byPath.values()]
    .filter((group) => {
      if (!projectFilter) {
        return true;
      }
      if (matchesProjectScope(group.projectPath, projectFilter)) {
        return true;
      }
      for (const candidate of group.candidatePaths) {
        if (matchesProjectScope(candidate, projectFilter)) {
          return true;
        }
      }
      return false;
    })
    .map((group) => {
      const candidatePaths = [...group.candidatePaths];
      const favorited =
        isFavoriteProject(favoriteProjects, group.projectPath) ||
        candidatePaths.some((candidate) => isFavoriteProject(favoriteProjects, candidate));
      return {
        groupKey: group.groupKey,
        projectPath: group.projectPath,
        projectId: group.projectId,
        sessionCount: group.sessionCount,
        latestUpdatedAt: group.latestUpdatedAt,
        favorited,
        candidatePaths
      };
    })
    .sort((a, b) => b.latestUpdatedAt - a.latestUpdatedAt || a.projectPath.localeCompare(b.projectPath));
}

export async function queryProjectSessionsPage(
  dbPath: string,
  options: {
    projectPath: string;
    projectId?: string;
    candidatePaths?: string[];
    sortMode?: ProjectSessionSortMode;
    limit: number;
    offset?: number;
    outputLanguage?: LlmOutputLanguage;
    summaryPolicy?: SessionSummaryPolicy;
    sessionKindFilter?: SessionKindFilter;
  }
): Promise<CatalogSessionsPage> {
  const where = buildProjectScopeWhere("s", options);
  const kindClause = buildSessionKindSqlWhere("s", options.sessionKindFilter);
  const orderBy = buildProjectOrderBy(options.sortMode ?? "updatedDesc", "s");
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.min(Math.floor(options.limit), 5_000));

  // Count and page run concurrently — the WHERE clauses are identical and the limit is
  // fixed, so the two serial round-trips collapse into one wait.
  const [countRows, rows] = await Promise.all([
    runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0 AND (${where})${kindClause};`
    ),
    runSqliteJson<CatalogSessionRow>(
      dbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
      s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden, s.panel_archived_at_ms, s.last_synced_at_ms,
      s.session_summary, s.session_summary_language, s.session_summary_at_ms, s.project_id, s.native_project_path
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0 AND (${where})${kindClause}
     ORDER BY ${orderBy}
     LIMIT ${limit} OFFSET ${offset};`
    )
  ]);
  const total = Number(countRows[0]?.total) || 0;
  if (offset >= total) {
    return { sessions: [], total };
  }

  return {
    sessions: rows.map((row) => toAgentSession(row, options.outputLanguage, options.summaryPolicy ?? "match")),
    total
  };
}

export async function queryArchivedProjects(
  dbPath: string,
  projectFilter?: ProjectFilterScope,
  sessionKindFilter?: SessionKindFilter
): Promise<CatalogArchivedProjectSummary[]> {
  const projectRows = await runSqliteJson<{
    project_id: string;
    portable_key: string;
    archived_at_ms: number | null;
    updated_at_ms: number;
  }>(
    dbPath,
    `SELECT project_id, portable_key, archived_at_ms, updated_at_ms
     FROM projects
     WHERE hidden = 1
     ORDER BY COALESCE(archived_at_ms, updated_at_ms) DESC;`
  ).catch(() => []);

  if (!projectRows.length) {
    return [];
  }

  const projectIds = projectRows.map((row) => `'${escapeSql(row.project_id)}'`).join(", ");
  const kindClause = buildSessionKindSqlWhere("sessions", sessionKindFilter);
  const [localRows, sessionAggRows] = await Promise.all([
    runSqliteJson<{ project_id: string; absolute_path: string }>(
      dbPath,
      `SELECT project_id, absolute_path FROM project_local_paths WHERE project_id IN (${projectIds});`
    ).catch(() => []),
    runSqliteJson<{ project_id: string; project_path: string; cnt: number; max_u: number }>(
      dbPath,
      `SELECT project_id, project_path, COUNT(*) AS cnt, MAX(updated_at_ms) AS max_u
       FROM sessions
       WHERE hidden = 1 AND project_id IN (${projectIds})${kindClause}
       GROUP BY project_id, project_path;`
    ).catch(() => [])
  ]);

  const localsByProject = new Map<string, string[]>();
  for (const row of localRows) {
    if (!row.absolute_path?.trim()) continue;
    const list = localsByProject.get(row.project_id) ?? [];
    list.push(row.absolute_path.trim());
    localsByProject.set(row.project_id, list);
  }

  const statsByProject = new Map<string, { count: number; latestUpdatedAt: number; paths: string[] }>();
  for (const row of sessionAggRows) {
    const stat = statsByProject.get(row.project_id) ?? { count: 0, latestUpdatedAt: 0, paths: [] };
    stat.count += Number(row.cnt) || 0;
    stat.latestUpdatedAt = Math.max(stat.latestUpdatedAt, Number(row.max_u) || 0);
    if (row.project_path?.trim()) {
      stat.paths.push(row.project_path.trim());
    }
    statsByProject.set(row.project_id, stat);
  }

  const output: CatalogArchivedProjectSummary[] = [];
  for (const row of projectRows) {
    const locals = localsByProject.get(row.project_id) ?? [];
    const expanded = expandPortableKey(row.portable_key);
    const stat = statsByProject.get(row.project_id) ?? { count: 0, latestUpdatedAt: 0, paths: [] };
    if (sessionKindFilter && sessionKindFilter !== "all" && stat.count === 0) {
      continue;
    }
    const candidates = new Set<string>();
    for (const p of [...locals, expanded, ...stat.paths]) {
      if (!p?.trim()) continue;
      candidates.add(p.trim());
      candidates.add(path.resolve(p.trim()));
    }
    const primaryRaw = locals[0] || expanded || stat.paths[0] || row.portable_key;
    const projectPath = primaryRaw ? path.resolve(primaryRaw) : row.portable_key;
    const candidatePaths = [...candidates];

    if (projectFilter) {
      const matched =
        matchesProjectScope(projectPath, projectFilter) ||
        candidatePaths.some((candidate) => matchesProjectScope(candidate, projectFilter));
      if (!matched) {
        continue;
      }
    }

    const archivedAtMs =
      row.archived_at_ms != null && Number.isFinite(row.archived_at_ms)
        ? Number(row.archived_at_ms)
        : Number(row.updated_at_ms) || 0;
    output.push({
      groupKey: `id:${row.project_id}`,
      projectPath,
      projectId: row.project_id,
      portableKey: row.portable_key,
      sessionCount: stat.count,
      latestUpdatedAt: stat.latestUpdatedAt || archivedAtMs,
      archivedAtMs,
      candidatePaths
    });
  }

  return output.sort(
    (a, b) => b.archivedAtMs - a.archivedAtMs || b.latestUpdatedAt - a.latestUpdatedAt || a.projectPath.localeCompare(b.projectPath)
  );
}

export async function queryArchivedProjectSessionsPage(
  dbPath: string,
  options: {
    projectPath: string;
    projectId?: string;
    candidatePaths?: string[];
    sortMode?: ProjectSessionSortMode;
    limit: number;
    offset?: number;
    outputLanguage?: LlmOutputLanguage;
    summaryPolicy?: SessionSummaryPolicy;
    sessionKindFilter?: SessionKindFilter;
  }
): Promise<CatalogSessionsPage> {
  const where = buildProjectScopeWhere("s", options);
  const kindClause = buildSessionKindSqlWhere("s", options.sessionKindFilter);
  const orderBy = buildProjectOrderBy(options.sortMode ?? "updatedDesc", "s");
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.min(Math.floor(options.limit), 5_000));

  const [countRows, rows] = await Promise.all([
    runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total FROM sessions s WHERE s.hidden = 1 AND (${where})${kindClause};`
    ),
    runSqliteJson<CatalogSessionRow>(
      dbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
      s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden, s.panel_archived_at_ms, s.last_synced_at_ms,
      s.session_summary, s.session_summary_language, s.session_summary_at_ms, s.project_id, s.native_project_path
     FROM sessions s
     WHERE s.hidden = 1 AND (${where})${kindClause}
     ORDER BY ${orderBy}
     LIMIT ${limit} OFFSET ${offset};`
    )
  ]);
  const total = Number(countRows[0]?.total) || 0;
  if (offset >= total) {
    return { sessions: [], total };
  }

  return {
    sessions: rows.map((row) => toAgentSession(row, options.outputLanguage, options.summaryPolicy ?? "match")),
    total
  };
}

export async function queryStandaloneArchivedSessionsPage(
  dbPath: string,
  options: {
    limit: number;
    offset?: number;
    outputLanguage?: LlmOutputLanguage;
    summaryPolicy?: SessionSummaryPolicy;
    projectFilter?: ProjectFilterScope;
    sessionKindFilter?: SessionKindFilter;
  }
): Promise<CatalogSessionsPage> {
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.min(Math.floor(options.limit), 5_000));
  const projectClause = options.projectFilter
    ? ` AND (${buildProjectRootsSqlWhere("s", options.projectFilter, escapeSql)})`
    : "";
  const kindClause = buildSessionKindSqlWhere("s", options.sessionKindFilter);

  const [countRows, rows] = await Promise.all([
    runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.hidden = 1 AND COALESCE(p.hidden, 0) = 0${projectClause}${kindClause};`
    ),
    runSqliteJson<CatalogSessionRow>(
      dbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
      s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden, s.panel_archived_at_ms, s.last_synced_at_ms,
      s.session_summary, s.session_summary_language, s.session_summary_at_ms, s.project_id, s.native_project_path
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.hidden = 1 AND COALESCE(p.hidden, 0) = 0${projectClause}${kindClause}
     ORDER BY COALESCE(s.panel_archived_at_ms, s.updated_at_ms) DESC, s.updated_at_ms DESC, s.provider ASC, s.agent_session_id ASC
     LIMIT ${limit} OFFSET ${offset};`
    )
  ]);
  const total = Number(countRows[0]?.total) || 0;
  if (offset >= total) {
    return { sessions: [], total };
  }

  return {
    sessions: rows.map((row) => toAgentSession(row, options.outputLanguage, options.summaryPolicy ?? "match")),
    total
  };
}

export async function queryGtdCountsFromCatalog(
  dbPath: string,
  projectFilter?: ProjectFilterScope,
  archiveScope: CatalogArchiveScope = "active"
): Promise<Record<GtdStatus, number>> {
  const counts = Object.fromEntries(GTD_STATUSES.map((status) => [status, 0])) as Record<GtdStatus, number>;
  const projectClause = projectFilter
    ? ` AND (${buildProjectRootsSqlWhere("s", projectFilter, escapeSql)})`
    : "";
  const archiveClause = buildArchiveScopeClause("s", "p", archiveScope);
  const rows = await runSqliteJson<{ status: string; cnt: number }>(
    dbPath,
    `SELECT g.status AS status, COUNT(*) AS cnt
     FROM session_gtd g
     INNER JOIN sessions s
       ON s.provider = g.provider AND s.agent_session_id = g.agent_session_id
     LEFT JOIN projects p
       ON p.project_id = s.project_id
     WHERE ${archiveClause}${projectClause}
     GROUP BY g.status;`
  );
  for (const row of rows) {
    if (row.status in counts) {
      counts[row.status as GtdStatus] = Number(row.cnt) || 0;
    }
  }
  return counts;
}

export async function queryGtdSessionsPage(
  dbPath: string,
  options: {
    status: GtdStatus;
    limit: number;
    offset?: number;
    outputLanguage?: LlmOutputLanguage;
    summaryPolicy?: SessionSummaryPolicy;
    projectFilter?: ProjectFilterScope;
  }
): Promise<CatalogSessionsPage> {
  const statusLit = escapeSql(options.status);
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const limit = Math.max(1, Math.min(Math.floor(options.limit), 5_000));
  const projectClause = options.projectFilter
    ? ` AND (${buildProjectRootsSqlWhere("s", options.projectFilter, escapeSql)})`
    : "";

  const [countRows, rows] = await Promise.all([
    runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     INNER JOIN session_gtd g
       ON s.provider = g.provider AND s.agent_session_id = g.agent_session_id
     WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0 AND g.status = '${statusLit}'${projectClause};`
    ),
    runSqliteJson<CatalogSessionRow>(
      dbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
      s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden, s.panel_archived_at_ms, s.last_synced_at_ms,
      s.session_summary, s.session_summary_language, s.session_summary_at_ms, s.project_id, s.native_project_path
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     INNER JOIN session_gtd g
       ON s.provider = g.provider AND s.agent_session_id = g.agent_session_id
     WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0 AND g.status = '${statusLit}'${projectClause}
     ORDER BY s.updated_at_ms DESC, s.provider ASC, s.agent_session_id ASC
     LIMIT ${limit} OFFSET ${offset};`
    )
  ]);
  const total = Number(countRows[0]?.total) || 0;
  if (offset >= total) {
    return { sessions: [], total };
  }

  return {
    sessions: rows.map((row) => toAgentSession(row, options.outputLanguage, options.summaryPolicy ?? "match")),
    total
  };
}

export async function querySessionsByKeys(
  dbPath: string,
  keys: Array<{ provider: string; id: string }>,
  outputLanguage?: LlmOutputLanguage,
  options?: { includeArchived?: boolean }
): Promise<AgentSession[]> {
  if (!keys.length) {
    return [];
  }
  // One query per 500-key chunk (SQL literal limits) instead of one query per key.
  const hiddenClause = options?.includeArchived ? "" : " AND hidden = 0";
  const chunks: Array<Array<{ provider: string; id: string }>> = [];
  for (let i = 0; i < keys.length; i += 500) {
    chunks.push(keys.slice(i, i + 500));
  }
  const rowLists = await Promise.all(
    chunks.map((chunk) => {
      const clauses = chunk
        .map((key) => `(provider = '${escapeSql(key.provider)}' AND agent_session_id = '${escapeSql(key.id)}')`)
        .join(" OR ");
      return runSqliteJson<CatalogSessionRow>(
        dbPath,
        `SELECT provider, agent_session_id, title, project_path, updated_at_ms, archived,
          message_count, model, branch, source, acp_provider, user_title, hidden, last_synced_at_ms,
          session_summary, session_summary_language, session_summary_at_ms, project_id, native_project_path
         FROM sessions
         WHERE (${clauses})${hiddenClause};`
      );
    })
  );
  const byKey = new Map<string, AgentSession>();
  for (const rows of rowLists) {
    for (const row of rows) {
      byKey.set(`${row.provider}:${row.agent_session_id}`, toAgentSession(row, outputLanguage, "any"));
    }
  }
  return [...byKey.values()];
}

export async function queryFilteredSessionsPage(
  dbPath: string,
  request: CatalogSearchPageRequest = {}
): Promise<CatalogSessionsPage> {
  const limit = Math.max(1, Math.min(Math.floor(request.limit ?? 100), 1_000));
  const offset = Math.max(0, Math.floor(request.offset ?? 0));
  const where = buildFilteredSessionsWhere("s", "p", request);

  const [countRows, rows] = await Promise.all([
    runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE ${where};`
    ),
    runSqliteJson<CatalogSessionRow>(
      dbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
      s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden, s.panel_archived_at_ms, s.last_synced_at_ms,
      s.session_summary, s.session_summary_language, s.session_summary_at_ms, s.project_id, s.native_project_path
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE ${where}
     ORDER BY s.updated_at_ms DESC, s.provider ASC, s.agent_session_id ASC
     LIMIT ${limit} OFFSET ${offset};`
    )
  ]);
  const total = Number(countRows[0]?.total) || 0;
  if (offset >= total) {
    return { sessions: [], total };
  }

  return {
    sessions: rows.map((row) =>
      toAgentSession(row, request.outputLanguage, request.summaryPolicy ?? "any")
    ),
    total
  };
}

export async function queryManagerStats(
  dbPath: string,
  archiveScope: CatalogArchiveScope = "active"
): Promise<{
  total: number;
  withSummary: number;
  archivedTotal: number;
  byProvider: Record<string, number>;
}> {
  const archiveClause = buildArchiveScopeClause("s", "p", archiveScope);
  const [providerRows, archivedRows] = await Promise.all([
    runSqliteJson<{ provider: string; cnt: number; summary_cnt: number }>(
      dbPath,
      `SELECT s.provider,
         COUNT(*) AS cnt,
         SUM(CASE WHEN TRIM(IFNULL(s.session_summary, '')) != '' THEN 1 ELSE 0 END) AS summary_cnt
       FROM sessions s
       LEFT JOIN projects p ON p.project_id = s.project_id
       WHERE ${archiveClause}
       GROUP BY s.provider;`
    ),
    runSqliteJson<{ total: number }>(
      dbPath,
      `SELECT COUNT(*) AS total
       FROM sessions s
       LEFT JOIN projects p ON p.project_id = s.project_id
       WHERE (s.hidden = 1 OR COALESCE(p.hidden, 0) = 1);`
    )
  ]);
  const byProvider: Record<string, number> = {};
  let total = 0;
  let withSummary = 0;
  for (const row of providerRows) {
    const count = Number(row.cnt) || 0;
    byProvider[row.provider] = count;
    total += count;
    withSummary += Number(row.summary_cnt) || 0;
  }
  return {
    total,
    withSummary,
    archivedTotal: Number(archivedRows[0]?.total) || 0,
    byProvider
  };
}

export async function querySessionById(
  dbPath: string,
  provider: AgentSession["provider"],
  id: string,
  options?: { includeArchived?: boolean }
): Promise<AgentSession | undefined> {
  const hiddenClause = options?.includeArchived ? "" : " AND hidden = 0";
  const rows = await runSqliteJson<CatalogSessionRow>(
    dbPath,
    `SELECT provider, agent_session_id, title, project_path, updated_at_ms, archived,
      message_count, model, branch, source, acp_provider, user_title, hidden, panel_archived_at_ms, last_synced_at_ms,
      session_summary, session_summary_language, session_summary_at_ms, project_id, native_project_path
     FROM sessions
     WHERE provider = '${escapeSql(provider)}' AND agent_session_id = '${escapeSql(id)}'${hiddenClause}
     LIMIT 1;`
  );

  const row = rows[0];
  return row ? toAgentSession(row) : undefined;
}

export async function querySessionsByExactTitle(
  dbPath: string,
  provider: AgentSession["provider"],
  title: string
): Promise<AgentSession[]> {
  const trimmed = title.trim();
  if (!trimmed) {
    return [];
  }
  const escapedProvider = escapeSql(provider);
  const escapedTitle = escapeSql(trimmed);
  const rows = await runSqliteJson<CatalogSessionRow>(
    dbPath,
    `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
      s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden, s.panel_archived_at_ms, s.last_synced_at_ms,
      s.session_summary, s.session_summary_language, s.session_summary_at_ms, s.project_id, s.native_project_path
     FROM sessions s
     LEFT JOIN projects p ON p.project_id = s.project_id
     WHERE s.provider = '${escapedProvider}'
       AND s.hidden = 0
       AND COALESCE(p.hidden, 0) = 0
       AND (lower(trim(s.title)) = lower(trim('${escapedTitle}'))
         OR lower(trim(COALESCE(s.user_title, ''))) = lower(trim('${escapedTitle}')))
     ORDER BY s.updated_at_ms DESC
     LIMIT 20;`
  );
  return rows.map((row) => toAgentSession(row));
}

export async function querySessionTranscriptRefs(
  dbPath: string,
  provider: AgentSession["provider"],
  id: string
): Promise<string | undefined> {
  const rows = await runSqliteJson<{ transcript_refs?: string | null }>(
    dbPath,
    `SELECT transcript_refs
     FROM sessions
     WHERE provider = '${escapeSql(provider)}' AND agent_session_id = '${escapeSql(id)}'
     LIMIT 1;`
  );
  const raw = rows[0]?.transcript_refs;
  return typeof raw === "string" && raw.trim() ? raw : undefined;
}

function buildArchiveScopeClause(
  sessionAlias: string,
  projectAlias: string,
  scope: CatalogArchiveScope = "active"
): string {
  if (scope === "archived") {
    return `(${sessionAlias}.hidden = 1 OR COALESCE(${projectAlias}.hidden, 0) = 1)`;
  }
  if (scope === "all") {
    return "1=1";
  }
  return `${sessionAlias}.hidden = 0 AND COALESCE(${projectAlias}.hidden, 0) = 0`;
}

function buildProjectScopeWhere(
  alias: string,
  options: { projectPath: string; projectId?: string; candidatePaths?: string[] }
): string {
  const paths = new Set<string>([
    options.projectPath,
    path.resolve(options.projectPath),
    ...(options.candidatePaths ?? [])
  ]);
  const pathList = [...paths]
    .filter(Boolean)
    .map((p) => `'${escapeSql(p)}'`)
    .join(", ");
  const pathClause = pathList ? `${alias}.project_path IN (${pathList})` : "0";
  if (options.projectId?.trim()) {
    return `${alias}.project_id = '${escapeSql(options.projectId.trim())}' OR ${pathClause}`;
  }
  return pathClause;
}

function buildProjectOrderBy(sortMode: ProjectSessionSortMode, alias = "sessions"): string {
  switch (sortMode) {
    case "updatedAsc":
      return `${alias}.updated_at_ms ASC, ${alias}.provider ASC, ${alias}.agent_session_id ASC`;
    case "titleAsc":
      return `COALESCE(NULLIF(TRIM(${alias}.user_title), ''), ${alias}.title, ${alias}.agent_session_id) COLLATE NOCASE ASC, ${alias}.updated_at_ms DESC`;
    case "titleDesc":
      return `COALESCE(NULLIF(TRIM(${alias}.user_title), ''), ${alias}.title, ${alias}.agent_session_id) COLLATE NOCASE DESC, ${alias}.updated_at_ms DESC`;
    case "updatedDesc":
    default:
      return `${alias}.updated_at_ms DESC, ${alias}.provider ASC, ${alias}.agent_session_id ASC`;
  }
}

function buildFilteredSessionsWhere(
  alias: string,
  projectAlias: string,
  request: CatalogSearchPageRequest
): string {
  const clauses: string[] = [buildArchiveScopeClause(alias, projectAlias, request.archiveScope ?? "active")];
  if (request.projectPath?.trim()) {
    clauses.push(
      `(${buildProjectScopeWhere(alias, {
        projectPath: request.projectPath.trim(),
        projectId: request.projectId,
        candidatePaths: request.projectCandidatePaths
      })})`
    );
  }
  if (request.providers && request.providers.length > 0) {
    const list = request.providers.map((p) => `'${escapeSql(p)}'`).join(", ");
    clauses.push(`${alias}.provider IN (${list})`);
  }
  if (request.olderThanMs != null && Number.isFinite(request.olderThanMs)) {
    clauses.push(`${alias}.updated_at_ms <= ${Math.floor(request.olderThanMs)}`);
  }
  if (request.gtdFilter === "untagged") {
    clauses.push(
      `NOT EXISTS (SELECT 1 FROM session_gtd g WHERE g.provider = ${alias}.provider AND g.agent_session_id = ${alias}.agent_session_id)`
    );
  } else if (request.gtdFilter && request.gtdFilter !== "all") {
    clauses.push(
      `EXISTS (SELECT 1 FROM session_gtd g WHERE g.provider = ${alias}.provider AND g.agent_session_id = ${alias}.agent_session_id AND g.status = '${escapeSql(request.gtdFilter)}')`
    );
  }
  const q = request.search?.trim();
  if (q) {
    const like = `%${escapeSql(q.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_"))}%`;
    clauses.push(
      `(${alias}.title LIKE '${like}' ESCAPE '\\' COLLATE NOCASE
        OR ${alias}.user_title LIKE '${like}' ESCAPE '\\' COLLATE NOCASE
        OR ${alias}.session_summary LIKE '${like}' ESCAPE '\\' COLLATE NOCASE
        OR ${alias}.provider LIKE '${like}' ESCAPE '\\' COLLATE NOCASE
        OR ${alias}.project_path LIKE '${like}' ESCAPE '\\' COLLATE NOCASE
        OR ${alias}.branch LIKE '${like}' ESCAPE '\\' COLLATE NOCASE
        OR ${alias}.agent_session_id LIKE '${like}' ESCAPE '\\' COLLATE NOCASE)`
    );
  }
  return clauses.join(" AND ");
}

function buildSessionKindSqlWhere(alias: string, kind?: SessionKindFilter): string {
  if (kind === "acp") {
    return ` AND ${alias}.provider = 'chat' AND COALESCE(${alias}.source, '') != 'long-chat'`;
  }
  if (kind === "cli") {
    return ` AND ${alias}.provider != 'chat'`;
  }
  return ` AND NOT (${alias}.provider = 'chat' AND COALESCE(${alias}.source, '') = 'long-chat')`;
}

function escapeSql(value: string): string {
  return value.replaceAll("'", "''");
}