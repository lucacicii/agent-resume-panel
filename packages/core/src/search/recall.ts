import * as fs from "node:fs";
import * as path from "node:path";
import { SEARCH_SCHEMA_VERSION } from "./db";
import { isCjkBigramTerm } from "./extract";
import { extractBestSnippet } from "./query";
import { isRecallEntityTerm, isRecallStopword, type RecallTerm } from "./recallTerms";
import { isPureCjkTerm } from "./tokenize";

const BUSY_TIMEOUT_MS = 200;
const RARE_MAX_DF = 5;
const VERY_RARE_MAX_DF = 2;
const DF_COUNT_LIMIT = RARE_MAX_DF + 1;
const CANDIDATES_PER_TERM = 40;
const BODY_READ_LIMIT = 3;
const AND_TERM_LIMIT = 5;
const AND_CANDIDATE_LIMIT = 50;
const RARE_CJK_MIN_LENGTH = 4;
const ENTITY_RECENCY_MAX_BONUS = 1.5;
const ENTITY_RECENCY_SCALE_MS = 60 * 24 * 60 * 60 * 1000;

type NodeDatabaseSyncType = {
  new (
    location: string,
    options?: { readOnly?: boolean; open?: boolean }
  ): {
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
    };
    close(): void;
  };
};

let NodeDatabaseSync: NodeDatabaseSyncType | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeSqlite = require("node:sqlite");
  if (typeof nodeSqlite?.DatabaseSync === "function") {
    NodeDatabaseSync = nodeSqlite.DatabaseSync;
  }
} catch {
  NodeDatabaseSync = null;
}

export interface SessionRecallOptions {
  /** Maximum document frequency for an ordinary term to be accepted (default 5). */
  rareMaxDf?: number;
  /** Maximum document frequency for a very-rare term (default 2). */
  veryRareMaxDf?: number;
  /** Maximum recency bonus for equal-entity ties (default 1.5). */
  entityRecencyBonus?: number;
  /** Recency decay scale in milliseconds (default 60 days). */
  entityRecencyScaleMs?: number;
  /** Disable the entity-term bypass of the concept-count gate. */
  disableEntityGate?: boolean;
  /** Disable the bounded recency boost. */
  disableRecencyBoost?: boolean;
}

export interface SessionRecallRequest {
  indexDbPath: string;
  /** Candidate terms extracted from the prompt (already stopword/short-term filtered). */
  terms: Array<string | RecallTerm>;
  limit?: number;
  /** Current prompt session; excluded only when its provider matches (or provider is unknown). */
  currentSessionId?: string;
  currentProvider?: string;
  /** Current working directory; same-project sessions win ties against other repositories. */
  cwd?: string;
  /** Trust an ordinary single moderately-rare term when the prompt has a recall cue. */
  allowSingleRare?: boolean;
  /** Only consider documents updated at or before this timestamp (ms). Used for time-sliced evaluation. */
  asOfMs?: number;
  /** Optional tuning knobs for ablations; defaults match production behavior. */
  options?: SessionRecallOptions;
}

export interface SessionRecallHit {
  provider: string;
  id: string;
  docKey: string;
  title: string;
  projectPath: string;
  branch?: string;
  summary?: string;
  bodyLen: number;
  turnCount?: number;
  updatedAt: number;
  lastAssistantSnippet?: string;
  snippet?: string;
  matchedTerms: string[];
  sameProject: boolean;
}

export interface SessionRecallResult {
  acceptedTerms: Array<{ term: string; df: number }>;
  hits: SessionRecallHit[];
}

interface SessionDocRow {
  id: number;
  doc_type: string;
  doc_key: string;
  provider: string;
  acp_provider: string | null;
  item_id: string;
  title: string;
  summary: string;
  project_path: string;
  branch: string;
  body_len: number;
  turn_count: number;
  updated_at_ms: number;
  last_assistant_snippet: string;
  fts_rank: number;
}

interface TermStat {
  term: string;
  isEntity: boolean;
  kind?: "trigram" | "cjk";
  df: number;
}

interface RankedCandidate {
  row: SessionDocRow;
  matchedTerms: Set<string>;
  bestRank: number;
  titleContainsAll: boolean;
  entityCount: number;
  conceptCount: number;
  sameProject: boolean;
}

function resolveTermKind(term: string): "trigram" | "cjk" | undefined {
  if (isCjkBigramTerm(term)) {
    return "cjk";
  }
  if ([...term].length >= 3) {
    return "trigram";
  }
  return undefined;
}

function escapeFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function isCjkTextTerm(term: string): boolean {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(term) && !/[A-Za-z0-9]/.test(term);
}

function matchedConceptCount(matchedTerms: Iterable<string>, promptTerms: string[]): number {
  const cjkRoots = promptTerms
    .filter(isCjkTextTerm)
    .sort((a, b) => b.length - a.length);
  const concepts = new Set<string>();
  for (const term of matchedTerms) {
    if (!isCjkTextTerm(term)) {
      concepts.add(term);
      continue;
    }
    concepts.add(cjkRoots.find((root) => root.includes(term)) ?? term);
  }
  return concepts.size;
}

function normalizeTitle(title: string | null | undefined): string {
  return (title ?? "").replace(/\s+/g, " ").trim();
}

function titleContainsAllTerms(title: string | null | undefined, terms: readonly string[]): boolean {
  const normalized = normalizeTitle(title);
  if (!normalized || terms.length === 0) {
    return false;
  }
  const lowerTitle = normalized.toLowerCase();
  return terms.every((term) => lowerTitle.includes(term.toLowerCase()));
}

function isRareCjkTerm(term: string, df: number, veryRareMaxDf: number): boolean {
  if (df > veryRareMaxDf || isRecallStopword(term)) {
    return false;
  }
  return [...term].length >= RARE_CJK_MIN_LENGTH && isPureCjkTerm(term);
}

function resolveSameProject(projectPath: string, cwd: string | undefined): boolean {
  if (!projectPath.trim() || !cwd?.trim()) {
    return false;
  }
  const normalize = (value: string): string => {
    let resolved = path.resolve(value);
    try {
      resolved = fs.realpathSync(resolved);
    } catch {
      // Missing paths keep their resolved form.
    }
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const a = normalize(projectPath);
  const b = normalize(cwd);
  return a === b || b.startsWith(`${a}${path.sep}`) || a.startsWith(`${b}${path.sep}`);
}

function isCurrentSession(row: SessionDocRow, request: SessionRecallRequest): boolean {
  if (!request.currentSessionId || row.item_id !== request.currentSessionId) {
    return false;
  }
  if (row.doc_type === "acp") {
    return true;
  }
  if (!request.currentProvider) {
    return true;
  }
  return row.provider === request.currentProvider || row.acp_provider === request.currentProvider;
}

function normalizeRequestTerms(terms: Array<string | RecallTerm>): RecallTerm[] {
  const seen = new Map<string, RecallTerm>();
  for (const raw of terms) {
    const term = (typeof raw === "string" ? raw : raw?.term ?? "").trim();
    if (!term || term.length > 80) {
      continue;
    }
    const key = term.toLowerCase();
    const isEntity = typeof raw === "string" ? isRecallEntityTerm(term) : raw.isEntity;
    const existing = seen.get(key);
    if (existing) {
      if (isEntity) {
        existing.isEntity = true;
      }
      continue;
    }
    seen.set(key, { term, isEntity });
  }
  return [...seen.values()];
}

function dedupeIdenticalTitles<T extends { row: SessionDocRow }>(ranked: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const candidate of ranked) {
    const rawTitle = (candidate.row.title ?? "").trim();
    if (!rawTitle) {
      // Empty titles fall back to item_id; they do not participate in title dedupe.
      result.push(candidate);
      continue;
    }
    const normalized = rawTitle.replace(/\s+/g, " ");
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(candidate);
  }
  return result;
}

/**
 * Read-only, FTS-only session recall for prompt hooks.
 *
 * Deliberately avoids LIKE scans over message bodies, fuzzy subsequence matching,
 * schema writes, and the shared 15s-busy_timeout connection cache: the hook runs
 * synchronously inside the user's prompt submission path and must fail fast.
 */
export function querySessionRecall(request: SessionRecallRequest): SessionRecallResult | undefined {
  const inputTerms = normalizeRequestTerms(request.terms);
  if (!NodeDatabaseSync || inputTerms.length === 0) {
    return undefined;
  }
  let db: InstanceType<NodeDatabaseSyncType>;
  try {
    db = new NodeDatabaseSync(request.indexDbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA query_only = ON;`);
  } catch {
    return undefined;
  }
  try {
    const metaStmt = db.prepare("SELECT value FROM search_meta WHERE key = 'schema_version';");
    const metaRow = metaStmt.get() as { value?: unknown } | undefined;
    if (String(metaRow?.value ?? "") !== SEARCH_SCHEMA_VERSION) {
      return undefined;
    }

    const uniqueTerms = inputTerms.map((entry) => entry.term);
    const currentSessionFilter = request.currentSessionId
      ? " AND NOT ((d.doc_type = 'session' AND d.item_id = ? AND (d.provider = ? OR ? IS NULL)) OR (d.doc_type = 'acp' AND d.item_id = ?))"
      : "";
    const currentSessionParams = request.currentSessionId
      ? [request.currentSessionId, request.currentProvider ?? null, request.currentProvider ?? null, request.currentSessionId]
      : [];
    const asOfMs =
      typeof request.asOfMs === "number" && Number.isFinite(request.asOfMs)
        ? request.asOfMs
        : undefined;
    const timeFilter = asOfMs !== undefined ? " AND d.updated_at_ms <= ?" : "";
    const timeParams = asOfMs !== undefined ? [asOfMs] : [];
    const extraFilter = `${currentSessionFilter}${timeFilter}`;
    const extraParams = [...currentSessionParams, ...timeParams];

    const options = request.options ?? {};
    const rareMaxDf =
      typeof options.rareMaxDf === "number" && Number.isFinite(options.rareMaxDf) && options.rareMaxDf >= 1
        ? Math.floor(options.rareMaxDf)
        : RARE_MAX_DF;
    const veryRareMaxDf =
      typeof options.veryRareMaxDf === "number" &&
      Number.isFinite(options.veryRareMaxDf) &&
      options.veryRareMaxDf >= 1
        ? Math.floor(options.veryRareMaxDf)
        : VERY_RARE_MAX_DF;
    const entityRecencyBonus =
      typeof options.entityRecencyBonus === "number" &&
      Number.isFinite(options.entityRecencyBonus) &&
      options.entityRecencyBonus >= 0
        ? options.entityRecencyBonus
        : ENTITY_RECENCY_MAX_BONUS;
    const entityRecencyScaleMs =
      typeof options.entityRecencyScaleMs === "number" &&
      Number.isFinite(options.entityRecencyScaleMs) &&
      options.entityRecencyScaleMs > 0
        ? options.entityRecencyScaleMs
        : ENTITY_RECENCY_SCALE_MS;
    const disableEntityGate = options.disableEntityGate === true;
    const disableRecencyBoost = options.disableRecencyBoost === true;
    const dfCountLimit = rareMaxDf + 1;

    const countFtsTrigramStmt = db.prepare(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT 1
         FROM search_docs_fts CROSS JOIN search_docs d ON d.id = search_docs_fts.rowid
         WHERE search_docs_fts MATCH ? AND d.doc_type IN ('session', 'acp') AND d.panel_archived = 0${extraFilter}
         LIMIT ${dfCountLimit}
       );`
    );
    const countFtsCjkStmt = db.prepare(
      `SELECT COUNT(*) AS cnt FROM (
         SELECT 1
         FROM search_docs_cjk_fts CROSS JOIN search_docs d ON d.id = search_docs_cjk_fts.rowid
         WHERE search_docs_cjk_fts MATCH ? AND d.doc_type IN ('session', 'acp') AND d.panel_archived = 0${extraFilter}
         LIMIT ${dfCountLimit}
       );`
    );

    const stats: TermStat[] = [];
    for (const entry of inputTerms) {
      const kind = resolveTermKind(entry.term);
      const stat: TermStat = { term: entry.term, isEntity: entry.isEntity, df: 0, ...(kind ? { kind } : {}) };
      if (kind) {
        try {
          const row = (kind === "cjk" ? countFtsCjkStmt : countFtsTrigramStmt).get(
            escapeFtsTerm(entry.term),
            ...extraParams
          ) as { cnt?: unknown } | undefined;
          stat.df = Number(row?.cnt) || 0;
        } catch {
          // Malformed/unsupported FTS term: skip rather than escalating noise.
          stat.df = 0;
        }
      }
      stats.push(stat);
    }
    const statsByTerm = new Map(stats.map((stat) => [stat.term, stat]));
    const searchableStats = stats.filter((stat) => stat.kind);
    const accepted = searchableStats.filter(
      (stat) => stat.df >= 1 && stat.df <= rareMaxDf
    );
    const acceptedTerms = accepted.map(({ term, df }) => ({ term, df }));

    const candidateTrigramStmt = db.prepare(
      `SELECT d.id, d.doc_type, d.doc_key, d.provider, d.acp_provider, d.item_id, d.title, d.summary,
              d.project_path, d.branch, d.body_len, d.turn_count, d.updated_at_ms, d.last_assistant_snippet,
              bm25(search_docs_fts, 10.0, 8.0, 5.0, 2.0, 2.0, 5.0, 1.0) AS fts_rank
       FROM search_docs_fts CROSS JOIN search_docs d ON d.id = search_docs_fts.rowid
       WHERE search_docs_fts MATCH ? AND d.doc_type IN ('session', 'acp') AND d.panel_archived = 0${extraFilter}
       ORDER BY fts_rank ASC, d.updated_at_ms DESC
       LIMIT ${CANDIDATES_PER_TERM};`
    );
    const candidateCjkStmt = db.prepare(
      `SELECT d.id, d.doc_type, d.doc_key, d.provider, d.acp_provider, d.item_id, d.title, d.summary,
              d.project_path, d.branch, d.body_len, d.turn_count, d.updated_at_ms, d.last_assistant_snippet,
              bm25(search_docs_cjk_fts, 8.0, 1.0) AS fts_rank
       FROM search_docs_cjk_fts CROSS JOIN search_docs d ON d.id = search_docs_cjk_fts.rowid
       WHERE search_docs_cjk_fts MATCH ? AND d.doc_type IN ('session', 'acp') AND d.panel_archived = 0${extraFilter}
       ORDER BY fts_rank ASC, d.updated_at_ms DESC
       LIMIT ${CANDIDATES_PER_TERM};`
    );

    const rareCandidates = new Map<string, RankedCandidate>();
    for (const entry of accepted) {
      if (!entry.kind) continue;
      const stmt = entry.kind === "cjk" ? candidateCjkStmt : candidateTrigramStmt;
      let rows: SessionDocRow[];
      try {
        rows = stmt.all(escapeFtsTerm(entry.term), ...extraParams) as SessionDocRow[];
      } catch {
        continue;
      }
      for (const row of rows) {
        if (isCurrentSession(row, request)) continue;
        let candidate = rareCandidates.get(row.doc_key);
        if (!candidate) {
          candidate = {
            row,
            matchedTerms: new Set(),
            bestRank: Number(row.fts_rank) || 0,
            titleContainsAll: false,
            entityCount: 0,
            conceptCount: 0,
            sameProject: false
          };
          rareCandidates.set(row.doc_key, candidate);
        }
        candidate.matchedTerms.add(entry.term);
        candidate.bestRank = Math.min(candidate.bestRank, Number(row.fts_rank) || 0);
      }
    }

    const rareRanked: RankedCandidate[] = [];
    for (const candidate of rareCandidates.values()) {
      candidate.conceptCount = matchedConceptCount(candidate.matchedTerms, uniqueTerms);
      const matchedStats = [...candidate.matchedTerms]
        .map((term) => statsByTerm.get(term))
        .filter((stat): stat is TermStat => Boolean(stat));
      const matchesEntity = matchedStats.some((stat) => stat.isEntity);
      const matchesRareCjk = matchedStats.some((stat) =>
        isRareCjkTerm(stat.term, stat.df, veryRareMaxDf)
      );
      const matchesCueRare =
        request.allowSingleRare === true &&
        matchedStats.some((stat) => stat.df <= veryRareMaxDf);
      const keep =
        candidate.conceptCount >= 2 ||
        (!disableEntityGate && matchesEntity) ||
        matchesRareCjk ||
        matchesCueRare;
      if (!keep) continue;
      candidate.titleContainsAll = titleContainsAllTerms(candidate.row.title, uniqueTerms);
      candidate.entityCount = matchedStats.filter((stat) => stat.isEntity).length;
      candidate.sameProject = resolveSameProject(candidate.row.project_path, request.cwd);
      rareRanked.push(candidate);
    }

    const andTrigger = (() => {
      const andTerms = searchableStats.slice(0, AND_TERM_LIMIT);
      if (andTerms.length < 2) {
        return false;
      }
      const entityCount = searchableStats.filter((stat) => stat.isEntity).length;
      const eligibleCount = searchableStats.filter(
        (stat) => stat.isEntity || isPureCjkTerm(stat.term)
      ).length;
      return (
        (eligibleCount >= 2 && (searchableStats.length >= 3 || entityCount >= 1)) ||
        (entityCount === 0 && searchableStats.length >= 4)
      );
    })();

    const buildAndCandidates = (): RankedCandidate[] => {
      if (rareRanked.length > 0 || !andTrigger) {
        return [];
      }
      const runAndQuery = (
        andTerms: readonly TermStat[]
      ): { rows: SessionDocRow[]; matchedTerms: string[] } | undefined => {
        const trigramTerms = andTerms.filter((stat) => stat.kind === "trigram");
        const cjkTerms = andTerms.filter((stat) => stat.kind === "cjk");
        if (trigramTerms.length === 0 && cjkTerms.length === 0) {
          return undefined;
        }
        const params: unknown[] = [];
        let fromClause: string;
        let whereFts: string;
        let rankExpr: string;
        if (trigramTerms.length > 0 && cjkTerms.length > 0) {
          fromClause =
            "search_docs_fts CROSS JOIN search_docs d ON d.id = search_docs_fts.rowid JOIN search_docs_cjk_fts ON search_docs_cjk_fts.rowid = d.id";
          whereFts = "search_docs_fts MATCH ? AND search_docs_cjk_fts MATCH ?";
          params.push(
            trigramTerms.map((stat) => escapeFtsTerm(stat.term)).join(" "),
            cjkTerms.map((stat) => escapeFtsTerm(stat.term)).join(" ")
          );
          rankExpr = "bm25(search_docs_fts, 10.0, 8.0, 5.0, 2.0, 2.0, 5.0, 1.0)";
        } else if (trigramTerms.length > 0) {
          fromClause = "search_docs_fts CROSS JOIN search_docs d ON d.id = search_docs_fts.rowid";
          whereFts = "search_docs_fts MATCH ?";
          params.push(trigramTerms.map((stat) => escapeFtsTerm(stat.term)).join(" "));
          rankExpr = "bm25(search_docs_fts, 10.0, 8.0, 5.0, 2.0, 2.0, 5.0, 1.0)";
        } else {
          fromClause = "search_docs_cjk_fts CROSS JOIN search_docs d ON d.id = search_docs_cjk_fts.rowid";
          whereFts = "search_docs_cjk_fts MATCH ?";
          params.push(cjkTerms.map((stat) => escapeFtsTerm(stat.term)).join(" "));
          rankExpr = "bm25(search_docs_cjk_fts, 8.0, 1.0)";
        }
        params.push(...extraParams);
        const sql =
          `SELECT d.id, d.doc_type, d.doc_key, d.provider, d.acp_provider, d.item_id, d.title, d.summary,
                  d.project_path, d.branch, d.body_len, d.turn_count, d.updated_at_ms, d.last_assistant_snippet,
                  ${rankExpr} AS fts_rank
           FROM ${fromClause}
           WHERE ${whereFts} AND d.doc_type IN ('session', 'acp') AND d.panel_archived = 0${extraFilter}
           ORDER BY fts_rank ASC, d.updated_at_ms DESC
           LIMIT ${AND_CANDIDATE_LIMIT};`;
        try {
          return {
            rows: db.prepare(sql).all(...params) as SessionDocRow[],
            matchedTerms: andTerms.map((stat) => stat.term)
          };
        } catch {
          return undefined;
        }
      };

      let andTerms = searchableStats.slice(0, AND_TERM_LIMIT);
      let result = runAndQuery(andTerms);
      let usedFallback = false;
      if (
        (!result || result.rows.length === 0) &&
        andTerms.length >= 4
      ) {
        let dropIndex = -1;
        for (let i = 0; i < andTerms.length; i++) {
          if (!andTerms[i].isEntity && andTerms[i].df === 0) {
            dropIndex = i;
            break;
          }
        }
        if (dropIndex < 0) {
          let highestDf = -1;
          for (let i = andTerms.length - 1; i >= 0; i--) {
            if (!andTerms[i].isEntity && andTerms[i].df > highestDf) {
              highestDf = andTerms[i].df;
              dropIndex = i;
            }
          }
        }
        if (dropIndex >= 0) {
          const fallbackTerms = andTerms.filter((_, index) => index !== dropIndex);
          const fallbackResult = runAndQuery(fallbackTerms);
          if (fallbackResult) {
            andTerms = fallbackTerms;
            result = fallbackResult;
            usedFallback = true;
          }
        }
      }
      if (!result) {
        return [];
      }
      const rows = result.rows.filter((row) => !isCurrentSession(row, request));
      const rowCount = rows.length;
      const titleTerms = andTerms.map((stat) => stat.term);
      const entityCount = andTerms.filter((stat) => stat.isEntity).length;
      const conceptCount = matchedConceptCount(new Set(titleTerms), uniqueTerms);
      const out: RankedCandidate[] = [];
      for (const row of rows) {
        const titleMatch = titleContainsAllTerms(row.title, titleTerms);
        const singleEntityPass = rowCount <= 1 && entityCount > 0;
        const cuePass =
          request.allowSingleRare === true && rowCount <= 3 && conceptCount >= 2;
        let keep = titleMatch || singleEntityPass || cuePass;
        if (usedFallback && !titleMatch && entityCount === 0) {
          keep = false;
        }
        if (!keep) continue;
        out.push({
          row,
          matchedTerms: new Set(titleTerms),
          bestRank: Number(row.fts_rank) || 0,
          titleContainsAll: titleMatch,
          entityCount,
          conceptCount,
          sameProject: resolveSameProject(row.project_path, request.cwd)
        });
      }
      return out;
    };

    const andRanked = buildAndCandidates();
    const combined = new Map<string, RankedCandidate>();
    for (const candidate of rareRanked) {
      combined.set(candidate.row.doc_key, candidate);
    }
    for (const candidate of andRanked) {
      if (!combined.has(candidate.row.doc_key)) {
        combined.set(candidate.row.doc_key, candidate);
      }
    }

    const limit = Math.max(1, Math.min(request.limit ?? 3, 5));
    const entries = [...combined.values()];
    const maxUpdatedAtMs = entries.reduce(
      (max, candidate) => Math.max(max, Number(candidate.row.updated_at_ms) || 0),
      0
    );
    const sortRankByKey = new Map<string, number>();
    for (const candidate of entries) {
      let rank = candidate.bestRank;
      // Bounded recency boost for equal-entity ties: breaks near-tied BM25 length
      // differences in favor of newer updates without letting tangential recent hits
      // override strongly focused older sessions.
      if (!disableRecencyBoost && candidate.entityCount > 0 && maxUpdatedAtMs > 0) {
        const ageMs = Math.max(0, maxUpdatedAtMs - (Number(candidate.row.updated_at_ms) || 0));
        rank -= entityRecencyBonus * Math.exp(-ageMs / entityRecencyScaleMs);
      }
      sortRankByKey.set(candidate.row.doc_key, rank);
    }
    const ranked = dedupeIdenticalTitles(
      entries.sort(
        (a, b) =>
          Number(b.titleContainsAll) - Number(a.titleContainsAll) ||
          b.entityCount - a.entityCount ||
          b.conceptCount - a.conceptCount ||
          Number(b.sameProject) - Number(a.sameProject) ||
          Number(b.row.body_len > 0) - Number(a.row.body_len > 0) ||
          (sortRankByKey.get(a.row.doc_key) ?? a.bestRank) -
            (sortRankByKey.get(b.row.doc_key) ?? b.bestRank) ||
          b.row.updated_at_ms - a.row.updated_at_ms
      )
    ).slice(0, limit);

    if (ranked.length === 0) {
      return { acceptedTerms, hits: [] };
    }

    const bodyIds = ranked.slice(0, BODY_READ_LIMIT).map((entry) => entry.row.id);
    const bodyById = new Map<number, string>();
    if (bodyIds.length > 0) {
      const placeholders = bodyIds.map(() => "?").join(", ");
      const bodyRows = db
        .prepare(`SELECT id, body FROM search_docs WHERE id IN (${placeholders});`)
        .all(...bodyIds) as Array<{ id: number; body?: unknown }>;
      for (const row of bodyRows) {
        bodyById.set(row.id, typeof row.body === "string" ? row.body : "");
      }
    }

    const hits: SessionRecallHit[] = ranked.map((entry) => {
      const row = entry.row;
      const matchedTerms = [...entry.matchedTerms];
      const body = bodyById.get(row.id) ?? "";
      const snippet = extractBestSnippet(body, matchedTerms, 40);
      return {
        provider: row.provider,
        id: row.item_id,
        docKey: row.doc_key,
        title: row.title || row.item_id,
        projectPath: row.project_path || "",
        ...(row.branch ? { branch: row.branch } : {}),
        ...(row.summary ? { summary: row.summary } : {}),
        bodyLen: Number(row.body_len) || 0,
        ...(Number(row.turn_count) > 0 ? { turnCount: Number(row.turn_count) } : {}),
        updatedAt: Number(row.updated_at_ms) || 0,
        ...(row.last_assistant_snippet ? { lastAssistantSnippet: row.last_assistant_snippet } : {}),
        ...(snippet ? { snippet } : {}),
        matchedTerms,
        sameProject: entry.sameProject
      };
    });
    return { acceptedTerms, hits };
  } catch {
    return undefined;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}
