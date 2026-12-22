import * as fs from "node:fs/promises";
import * as path from "node:path";
import { acpThreadPath } from "../acp/store";
import { isGtdStatus, type GtdStatus } from "../gtd/types";
import { normalizeProjectPath, toPortableKey } from "../pathUtils";
import { providerRegistry } from "../providers/registry";
import {
  extractAlmaTurnsMap,
  extractJsonlFilesTurns,
  extractJsonlTurnWindow,
  getCachedJsonlTurnCount,
  extractOpenCodeTurnsMap,
  parseTranscriptRefsJson,
  turnsToBodyText,
  type SessionTurn
} from "../search/extract";
import { escapeSqlLiteral, runSqliteReadOnlyJson } from "../sqlite";
import type { LlmOutputLanguage } from "../llm/languages";
import {
  type AgentProvider,
  type AgentSession,
  type CatalogSessionRow,
  toAgentSession
} from "./types";

export interface CatalogSessionWithMeta extends AgentSession {
  gtdStatus?: GtdStatus;
}

export type CatalogArchiveScope = "active" | "archived" | "all";

export interface CatalogSessionQueryOptions {
  provider?: AgentProvider;
  projectPath?: string;
  gtdStatus?: GtdStatus | "untagged" | "any-tagged";
  search?: string;
  includeHidden?: boolean;
  archiveScope?: CatalogArchiveScope;
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
}

export interface CatalogSessionQueryResult {
  sessions: CatalogSessionWithMeta[];
  total: number;
  hasMore: boolean;
}

export interface CatalogSessionDetail {
  session: CatalogSessionWithMeta;
  transcriptKind?: string;
  transcriptRefsRaw?: string;
}

export type SessionTranscriptView = "head" | "tail" | "around" | "range";

export interface SessionTranscriptSliceOptions {
  panelHome: string;
  antigravityHome?: string;
  provider: AgentProvider;
  sessionId: string;
  transcriptRefsRaw?: string;
  view?: SessionTranscriptView;
  maxChars?: number;
  maxTurns?: number;
  fromTurn?: number;
  toTurn?: number;
  aroundQuery?: string;
  contextTurns?: number;
}

export interface FormattedSessionTurn {
  index: number;
  role: "user" | "assistant";
  timestamp?: string;
  text: string;
}

export interface SessionTranscriptSliceResult {
  transcript: string;
  view: SessionTranscriptView;
  totalTurns: number;
  returnedTurns: number;
  startTurn: number;
  endTurn: number;
  truncated: boolean;
  matchedTurnIndices?: number[];
  turns: FormattedSessionTurn[];
}

interface SessionQueryRow extends CatalogSessionRow {
  gtd_status: string | null;
  transcript_kind?: string | null;
  transcript_refs?: string | null;
}

/**
 * LRU of fully parsed JSONL transcripts for get_session reads. Reading a tail
 * or range view previously re-read and re-parsed the entire file on every call;
 * repeat reads of the same (unmodified) transcript now hit this cache, keyed by
 * provider + paths and invalidated by (mtimeMs, size) of each file.
 */
interface CachedTranscriptTurns {
  sig: string;
  turns: SessionTurn[];
  chars: number;
}
const turnsCache = new Map<string, CachedTranscriptTurns>();
const TURNS_CACHE_MAX_ENTRIES = 16;
const TURNS_CACHE_MAX_CHARS = 32_000_000;
let turnsCacheChars = 0;

function transcriptSig(filePaths: string[]): Promise<string> {
  return Promise.all(
    filePaths.map(async (p) => {
      try {
        const st = await fs.stat(p);
        return `${Math.floor(st.mtimeMs)}:${st.size}`;
      } catch {
        return "missing";
      }
    })
  ).then((parts) => parts.join("|"));
}

function touchTurnsCache(key: string, entry: CachedTranscriptTurns): void {
  turnsCache.delete(key);
  turnsCache.set(key, entry);
}

function evictTurnsCache(): void {
  while (
    turnsCache.size > TURNS_CACHE_MAX_ENTRIES ||
    (turnsCacheChars > TURNS_CACHE_MAX_CHARS && turnsCache.size > 0)
  ) {
    const oldest = turnsCache.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    turnsCacheChars -= turnsCache.get(oldest)!.chars;
    turnsCache.delete(oldest);
  }
}

function turnSchemaFor(provider: string) {
  return providerRegistry.get(provider)?.manifest.turnSchema ?? "generic";
}

async function loadJsonlTurnsCached(
  filePaths: string[],
  provider: string
): Promise<SessionTurn[]> {
  const schema = turnSchemaFor(provider);
  const key = `${JSON.stringify(schema)}\0${filePaths.join("|")}`;
  const sig = await transcriptSig(filePaths);
  const cached = turnsCache.get(key);
  if (cached && cached.sig === sig) {
    touchTurnsCache(key, cached);
    return cached.turns;
  }
  const turns = await extractJsonlFilesTurns(filePaths, schema);
  const existing = turnsCache.get(key);
  if (existing) {
    turnsCacheChars -= existing.chars;
    turnsCache.delete(key);
  }
  const chars = turns.reduce((total, turn) => total + turn.text.length, 0);
  turnsCacheChars += chars;
  turnsCache.set(key, { sig, turns, chars });
  evictTurnsCache();
  return turns;
}

const DEFAULT_QUERY_LIMIT = 30;
const MAX_QUERY_LIMIT = 200;
const DEFAULT_TRANSCRIPT_MAX_CHARS = 32_000;

function sqlLikeContains(columnExpr: string, term: string): string {
  const escaped = escapeSqlLiteral(
    term.toLowerCase().replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_")
  );
  return `LOWER(COALESCE(${columnExpr}, '')) LIKE '%${escaped}%' ESCAPE '\\'`;
}

function resolveArchiveScope(options: Pick<CatalogSessionQueryOptions, "includeHidden" | "archiveScope">): CatalogArchiveScope {
  if (options.archiveScope) {
    return options.archiveScope;
  }
  return options.includeHidden ? "all" : "active";
}

function buildSessionWhereClauses(options: CatalogSessionQueryOptions): string[] {
  const clauses: string[] = [];
  const archiveScope = resolveArchiveScope(options);

  if (archiveScope === "active") {
    clauses.push("s.hidden = 0");
    clauses.push("COALESCE(p.hidden, 0) = 0");
  } else if (archiveScope === "archived") {
    clauses.push("(s.hidden = 1 OR COALESCE(p.hidden, 0) = 1)");
  }
  if (options.includeArchived === false) {
    clauses.push("s.archived = 0");
  }
  if (options.provider) {
    clauses.push(`s.provider = '${escapeSqlLiteral(options.provider)}'`);
  }
  if (options.projectPath?.trim()) {
    const normalized = normalizeProjectPath(options.projectPath.trim());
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
    clauses.push(`(${projectMatches.join(" OR ")})`);
  }

  if (options.gtdStatus === "untagged") {
    clauses.push("(g.status IS NULL OR g.status = '')");
  } else if (options.gtdStatus === "any-tagged") {
    clauses.push("(g.status IS NOT NULL AND g.status != '')");
  } else if (options.gtdStatus) {
    clauses.push(`g.status = '${escapeSqlLiteral(options.gtdStatus)}'`);
  }

  if (options.search?.trim()) {
    const terms = options.search.trim().split(/\s+/).filter(Boolean);
    for (const term of terms) {
      clauses.push(
        `(${[
          sqlLikeContains("s.user_title", term),
          sqlLikeContains("s.title", term),
          sqlLikeContains("s.session_summary", term),
          sqlLikeContains("s.project_path", term),
          sqlLikeContains("s.branch", term),
          sqlLikeContains("s.agent_session_id", term)
        ].join(" OR ")})`
      );
    }
  }

  return clauses;
}

function mapSessionQueryRow(row: SessionQueryRow): CatalogSessionWithMeta {
  const session: CatalogSessionWithMeta = toAgentSession(row);
  if (row.gtd_status && isGtdStatus(row.gtd_status)) {
    session.gtdStatus = row.gtd_status;
  }
  return session;
}

export async function queryCatalogSessions(
  dbPath: string,
  options: CatalogSessionQueryOptions = {}
): Promise<CatalogSessionQueryResult> {
  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? DEFAULT_QUERY_LIMIT), MAX_QUERY_LIMIT));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const clauses = buildSessionWhereClauses(options);
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const countRows = await runSqliteReadOnlyJson<{ total: number }>(
    dbPath,
    `SELECT COUNT(*) AS total
     FROM sessions s
     LEFT JOIN projects p
       ON p.project_id = s.project_id
     LEFT JOIN session_gtd g
       ON g.provider = s.provider AND g.agent_session_id = s.agent_session_id
     ${whereSql};`
  );
  const total = Number(countRows[0]?.total) || 0;
  if (offset >= total) {
    return { sessions: [], total, hasMore: false };
  }

  const rows = await runSqliteReadOnlyJson<SessionQueryRow>(
    dbPath,
    `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
            s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title,
            CASE WHEN s.hidden = 1 OR COALESCE(p.hidden, 0) = 1 THEN 1 ELSE 0 END AS hidden,
            s.panel_archived_at_ms,
            s.last_synced_at_ms, s.session_summary, s.session_summary_language,
            s.session_summary_at_ms, s.project_id, s.native_project_path, s.last_exit_waiting,
            g.status AS gtd_status
     FROM sessions s
     LEFT JOIN projects p
       ON p.project_id = s.project_id
     LEFT JOIN session_gtd g
       ON g.provider = s.provider AND g.agent_session_id = s.agent_session_id
     ${whereSql}
     ORDER BY s.updated_at_ms DESC, s.provider ASC, s.agent_session_id ASC
     LIMIT ${limit} OFFSET ${offset};`
  );

  const sessions = rows.map(mapSessionQueryRow);
  return {
    sessions,
    total,
    hasMore: offset + sessions.length < total
  };
}

export async function findExistingCatalogSessionKeys(
  dbPath: string,
  keys: ReadonlyArray<{ provider: AgentProvider; id: string }>
): Promise<Array<{ provider: AgentProvider; id: string }>> {
  if (!keys.length) {
    return [];
  }
  const clauses = keys.map(
    (item) =>
      `(provider = '${escapeSqlLiteral(item.provider)}' AND agent_session_id = '${escapeSqlLiteral(item.id)}')`
  );
  const rows = await runSqliteReadOnlyJson<{ provider: AgentProvider; agent_session_id: string }>(
    dbPath,
    `SELECT provider, agent_session_id FROM sessions WHERE ${clauses.join(" OR ")};`
  );
  return rows.map((row) => ({ provider: row.provider, id: row.agent_session_id }));
}

export async function getCatalogSessionDetail(
  dbPath: string,
  provider: AgentProvider,
  sessionId: string
): Promise<CatalogSessionDetail | undefined> {
  const rows = await runSqliteReadOnlyJson<SessionQueryRow>(
    dbPath,
    `SELECT s.provider, s.agent_session_id, s.title, s.project_path, s.updated_at_ms, s.archived,
            s.message_count, s.model, s.branch, s.source, s.acp_provider, s.user_title, s.hidden,
            s.panel_archived_at_ms,
            s.last_synced_at_ms, s.session_summary, s.session_summary_language,
            s.session_summary_at_ms, s.project_id, s.native_project_path, s.last_exit_waiting,
            s.transcript_kind, s.transcript_refs,
            g.status AS gtd_status
     FROM sessions s
     LEFT JOIN session_gtd g
       ON g.provider = s.provider AND g.agent_session_id = s.agent_session_id
     WHERE s.provider = '${escapeSqlLiteral(provider)}'
       AND s.agent_session_id = '${escapeSqlLiteral(sessionId)}'
     LIMIT 1;`
  );
  const row = rows[0];
  if (!row) {
    return undefined;
  }
  return {
    session: mapSessionQueryRow(row),
    transcriptKind: row.transcript_kind ?? undefined,
    transcriptRefsRaw: row.transcript_refs ?? undefined
  };
}

export async function getSessionSummaryFromCatalog(
  dbPath: string,
  provider: AgentProvider,
  sessionId: string,
  language: LlmOutputLanguage
): Promise<string | undefined> {
  const rows = await runSqliteReadOnlyJson<{
    session_summary?: string | null;
    session_summary_language?: string | null;
  }>(
    dbPath,
    `SELECT session_summary, session_summary_language
     FROM sessions
     WHERE provider = '${escapeSqlLiteral(provider)}'
       AND agent_session_id = '${escapeSqlLiteral(sessionId)}'
     LIMIT 1;`
  );
  const row = rows[0];
  if (!row?.session_summary?.trim() || row.session_summary_language !== language) {
    return undefined;
  }
  return row.session_summary.trim();
}

async function loadSessionTurns(options: {
  panelHome: string;
  antigravityHome?: string;
  provider: AgentProvider;
  sessionId: string;
  transcriptRefsRaw?: string;
}): Promise<SessionTurn[]> {
  const refs = parseTranscriptRefsJson(options.transcriptRefsRaw);

  if (options.provider === "chat") {
    const threadFile = refs?.threadPath || acpThreadPath(options.panelHome, options.sessionId);
    try {
      await fs.access(threadFile);
      return await loadJsonlTurnsCached([threadFile], "chat");
    } catch {
      return [];
    }
  }

  if (refs?.kind === "sqlite" && refs.dbPath) {
    const isAlma = refs.dialect === "alma";
    const map = isAlma
      ? await extractAlmaTurnsMap(refs.dbPath, [options.sessionId])
      : await extractOpenCodeTurnsMap(refs.dbPath, [options.sessionId]);
    return map.get(options.sessionId) ?? [];
  }

  const loadTurns = providerRegistry.get(options.provider)?.hooks.search?.loadTurns;
  if (loadTurns) {
    return await loadTurns({
      sessionId: options.sessionId,
      panelHome: options.panelHome,
      homePath: options.antigravityHome ?? providerRegistry.resolveHome(options.provider),
      refs
    });
  }

  if (refs?.paths && refs.paths.length > 0) {
    return loadJsonlTurnsCached(refs.paths, options.provider);
  }

  return [];
}

/**
 * Turns for a transcript slice. When the incremental extraction cache already
 * holds the file (populated by any prior search sync or slice), head/tail/range
 * views only parse the needed byte window instead of the whole transcript;
 * totalTurns still comes from the cache's exact count.
 */
async function loadSessionTurnsForSlice(
  options: {
    panelHome: string;
    antigravityHome?: string;
    provider: AgentProvider;
    sessionId: string;
    transcriptRefsRaw?: string;
  },
  view: SessionTranscriptView,
  maxTurns: number,
  fromTurn: number | undefined,
  toTurn: number | undefined
): Promise<{
  turns: SessionTurn[];
  totalTurns: number;
  windowed: boolean;
  rangeStart: number;
  rangeEnd: number;
}> {
  const full = async (): Promise<{
    turns: SessionTurn[];
    totalTurns: number;
    windowed: boolean;
    rangeStart: number;
    rangeEnd: number;
  }> => {
    const turns = await loadSessionTurns(options);
    return { turns, totalTurns: turns.length, windowed: false, rangeStart: 0, rangeEnd: 0 };
  };

  if (view !== "head" && view !== "tail" && view !== "range") {
    return full();
  }

  const refs = parseTranscriptRefsJson(options.transcriptRefsRaw);
  const provider = options.provider === "chat" ? "chat" : options.provider;
  const hasCustomTurns = Boolean(providerRegistry.get(options.provider)?.hooks.search?.loadTurns);
  const singleFile =
    options.provider === "chat"
      ? (refs?.threadPath as string | undefined) ?? acpThreadPath(options.panelHome, options.sessionId)
      : !hasCustomTurns &&
          refs?.kind === "jsonl" &&
          Array.isArray(refs.paths) &&
          refs.paths.length === 1
        ? refs.paths[0]
        : undefined;
  if (!singleFile) {
    return full();
  }

  const turnSchema = turnSchemaFor(provider);
  const total = await getCachedJsonlTurnCount(singleFile, turnSchema);
  if (total === undefined) {
    return full();
  }

  if (view === "head") {
    const turns =
      total === 0
        ? []
        : await extractJsonlTurnWindow(singleFile, turnSchema, { head: maxTurns });
    return { turns, totalTurns: total, windowed: true, rangeStart: 1, rangeEnd: turns.length };
  }

  if (view === "tail") {
    const turns =
      total === 0
        ? []
        : await extractJsonlTurnWindow(singleFile, turnSchema, { tail: maxTurns, totalTurns: total });
    return {
      turns,
      totalTurns: total,
      windowed: true,
      rangeStart: Math.max(1, total - turns.length + 1),
      rangeEnd: total
    };
  }

  // range
  const startTurn = Math.max(1, Math.min(Math.floor(fromTurn ?? 1), total));
  const requestedEnd =
    toTurn !== undefined
      ? Math.max(startTurn, Math.min(Math.floor(toTurn), total))
      : Math.min(total, startTurn + maxTurns - 1);
  const cappedEnd = Math.min(requestedEnd, startTurn + maxTurns - 1);
  const turns =
    cappedEnd < startTurn
      ? []
      : await extractJsonlTurnWindow(singleFile, turnSchema, {
          rangeFrom: startTurn,
          rangeTo: cappedEnd
        });
  return { turns, totalTurns: total, windowed: true, rangeStart: startTurn, rangeEnd: cappedEnd };
}

export async function readSessionTranscriptText(options: {
  panelHome: string;
  antigravityHome?: string;
  provider: AgentProvider;
  sessionId: string;
  transcriptRefsRaw?: string;
  maxChars?: number;
}): Promise<string> {
  const maxChars = Math.max(500, Math.min(options.maxChars ?? DEFAULT_TRANSCRIPT_MAX_CHARS, 512_000));
  const turns = await loadSessionTurns(options);
  return turnsToBodyText(turns, maxChars);
}

function formatTurnHeader(turn: FormattedSessionTurn): string {
  return turn.timestamp
    ? `[Turn #${turn.index} | ${turn.timestamp} | ${turn.role}]`
    : `[Turn #${turn.index} | ${turn.role}]`;
}

function formatTurnList(turns: readonly FormattedSessionTurn[]): string {
  return turns.map((t) => `${formatTurnHeader(t)}\n${t.text}`).join("\n\n");
}

function toFormattedTurn(turn: SessionTurn, textOverride?: string): FormattedSessionTurn {
  return {
    index: turn.index,
    role: turn.role,
    ...(turn.timestampMs ? { timestamp: new Date(turn.timestampMs).toISOString() } : {}),
    text: textOverride ?? turn.text
  };
}

export async function readSessionTranscriptSlice(
  options: SessionTranscriptSliceOptions
): Promise<SessionTranscriptSliceResult> {
  const effectiveView: SessionTranscriptView =
    options.view ??
    (options.aroundQuery?.trim()
      ? "around"
      : options.fromTurn !== undefined || options.toTurn !== undefined
        ? "range"
        : "head");

  const maxChars = Math.max(500, Math.min(options.maxChars ?? DEFAULT_TRANSCRIPT_MAX_CHARS, 512_000));
  const maxTurns = Math.max(1, Math.min(Math.floor(options.maxTurns ?? 40), 200));

  const loaded = await loadSessionTurnsForSlice(
    options,
    effectiveView,
    maxTurns,
    options.fromTurn,
    options.toTurn
  );
  const allTurns = loaded.turns;
  const totalTurns = loaded.totalTurns;
  if (totalTurns === 0) {
    return {
      transcript: "",
      view: effectiveView,
      totalTurns: 0,
      returnedTurns: 0,
      startTurn: 0,
      endTurn: 0,
      truncated: false,
      ...(effectiveView === "around" ? { matchedTurnIndices: [] } : {}),
      turns: []
    };
  }

  let selectedRaw: SessionTurn[] = [];
  let matchedTurnIndices: number[] | undefined;
  let truncatedByTurns = false;

  if (effectiveView === "head") {
    selectedRaw = loaded.windowed ? allTurns : allTurns.slice(0, maxTurns);
    truncatedByTurns = totalTurns > selectedRaw.length;
  } else if (effectiveView === "tail") {
    if (loaded.windowed) {
      selectedRaw = allTurns;
    } else {
      const startIdx = Math.max(0, totalTurns - maxTurns);
      selectedRaw = allTurns.slice(startIdx);
    }
    truncatedByTurns = totalTurns > selectedRaw.length;
  } else if (effectiveView === "range") {
    if (loaded.windowed) {
      selectedRaw = allTurns;
      truncatedByTurns = loaded.rangeStart > 1 || loaded.rangeEnd < totalTurns;
    } else {
      const startTurn = Math.max(1, Math.min(Math.floor(options.fromTurn ?? 1), totalTurns));
      const requestedEnd =
        options.toTurn !== undefined
          ? Math.max(startTurn, Math.min(Math.floor(options.toTurn), totalTurns))
          : Math.min(totalTurns, startTurn + maxTurns - 1);
      const cappedEnd = Math.min(requestedEnd, startTurn + maxTurns - 1);
      selectedRaw = allTurns.slice(startTurn - 1, cappedEnd);
      truncatedByTurns = startTurn > 1 || cappedEnd < totalTurns;
    }
  } else {
    // view === "around"
    const rawQuery = options.aroundQuery?.trim() ?? "";
    const terms = [...new Set(rawQuery.toLowerCase().split(/\s+/).filter(Boolean))];
    const contextTurns = Math.max(0, Math.min(Math.floor(options.contextTurns ?? 3), 20));
    const matches: Array<{ idx: number; hitCount: number }> = [];

    if (terms.length > 0) {
      for (let i = 0; i < allTurns.length; i++) {
        const lower = allTurns[i].text.toLowerCase();
        let hitCount = 0;
        for (const t of terms) {
          if (lower.includes(t)) hitCount++;
        }
        if (hitCount > 0) {
          matches.push({ idx: i, hitCount });
        }
      }
    }

    matches.sort((a, b) => b.hitCount - a.hitCount || a.idx - b.idx);
    matchedTurnIndices = matches.map((m) => allTurns[m.idx].index);

    if (matches.length === 0) {
      return {
        transcript: "",
        view: "around",
        totalTurns,
        returnedTurns: 0,
        startTurn: 0,
        endTurn: 0,
        truncated: false,
        matchedTurnIndices: [],
        turns: []
      };
    }

    const picked = new Set<number>();
    for (const m of matches) {
      const from = Math.max(0, m.idx - contextTurns);
      const to = Math.min(totalTurns - 1, m.idx + contextTurns);
      for (let i = from; i <= to; i++) {
        if (picked.size >= maxTurns) break;
        picked.add(i);
      }
      if (picked.size >= maxTurns) break;
    }

    const sortedIndices = [...picked].sort((a, b) => a - b);
    selectedRaw = sortedIndices.map((i) => allTurns[i]);
    truncatedByTurns = selectedRaw.length < totalTurns;
  }

  // Apply maxChars budget (for tail view, keep the newest turns first so the ending is never cut off)
  const formatted: FormattedSessionTurn[] = [];
  let truncatedByChars = false;
  let usedChars = 0;

  if (effectiveView === "tail") {
    const rev: FormattedSessionTurn[] = [];
    for (let i = selectedRaw.length - 1; i >= 0; i--) {
      const turn = selectedRaw[i];
      const f = toFormattedTurn(turn);
      const overhead = formatTurnHeader(f).length + 3;
      const remaining = maxChars - usedChars - overhead;
      if (remaining <= 0) {
        truncatedByChars = true;
        break;
      }
      if (f.text.length > remaining) {
        const keepLen = Math.max(80, remaining);
        rev.push(toFormattedTurn(turn, `…${f.text.slice(-keepLen)}`));
        usedChars = maxChars;
        truncatedByChars = true;
        break;
      }
      rev.push(f);
      usedChars += overhead + f.text.length;
    }
    formatted.push(...rev.reverse());
  } else {
    for (const turn of selectedRaw) {
      const f = toFormattedTurn(turn);
      const overhead = formatTurnHeader(f).length + 3;
      const remaining = maxChars - usedChars - overhead;
      if (remaining <= 0) {
        truncatedByChars = true;
        break;
      }
      if (f.text.length > remaining) {
        const keepLen = Math.max(80, remaining);
        formatted.push(toFormattedTurn(turn, `${f.text.slice(0, keepLen)}…`));
        usedChars = maxChars;
        truncatedByChars = true;
        break;
      }
      formatted.push(f);
      usedChars += overhead + f.text.length;
    }
  }

  const startTurn = formatted.length > 0 ? formatted[0].index : 0;
  const endTurn = formatted.length > 0 ? formatted[formatted.length - 1].index : 0;

  return {
    transcript: formatTurnList(formatted),
    view: effectiveView,
    totalTurns,
    returnedTurns: formatted.length,
    startTurn,
    endTurn,
    truncated: truncatedByTurns || truncatedByChars,
    ...(matchedTurnIndices ? { matchedTurnIndices } : {}),
    turns: formatted
  };
}
