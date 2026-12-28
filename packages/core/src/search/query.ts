import * as fs from "node:fs";
import * as path from "node:path";
import type { GtdStatus } from "../gtd/types";
import { isGtdStatus } from "../gtd/types";
import type { NoteScope } from "../notes/paths";
import { ensureSearchIndexSchema, querySearchSql } from "./db";
import { isCjkBigramTerm } from "./extract";
import {
  extractMatchTermsForSnippet,
  isPureCjkTerm,
  segmentCjkTermForFallback,
  splitQueryIntoTerms
} from "./tokenize";
import type {
  SearchArchiveScope,
  SearchDocType,
  SearchProjectScopeInput,
  UnifiedSearchColumnResult,
  UnifiedSearchHit,
  UnifiedSearchRequest,
  UnifiedSearchResult
} from "./types";

interface SearchDocMetaRow {
  id: number;
  doc_type: SearchDocType;
  doc_key: string;
  provider: string;
  acp_provider: string;
  item_id: string;
  title: string;
  native_title: string;
  summary: string;
  project_path: string;
  project_id: string;
  projects_text: string;
  branch: string;
  gtd_status: string;
  scope: string;
  rel_md_path: string;
  filename: string;
  linked_session_key: string;
  last_assistant_snippet: string;
  turn_count: number;
  body_len: number;
  created_at_ms: number;
  updated_at_ms: number;
  archived: number;
  panel_archived: number;
  fts_rank?: number;
}

interface SearchDocBodyRow {
  id: number;
  body: string;
}

/** Narrow row for the fuzzy pool scan — only the columns fuzzy scoring reads. */
interface FuzzyPoolRow {
  id: number;
  title: string;
  native_title: string;
  filename: string;
  branch: string;
  project_path: string;
  provider: string;
  acp_provider: string;
  updated_at_ms: number;
}

interface ColumnQueryOptions {
  projectScope?: SearchProjectScopeInput;
  providers?: string[];
  gtdFilter?: string | null;
  sinceMs?: number;
  untilMs?: number;
  archiveScope?: SearchArchiveScope;
  snippetChars: number;
  maxSnippets: number;
  allowFuzzy?: boolean;
}

const DEFAULT_PAGE_LIMIT = 40;
const FUZZY_SCAN_CAP = 2_500;
const MAX_MULTI_QUERIES = 6;
const RRF_K = 60;
const DEFAULT_SNIPPET_CHARS = 140;
const DEFAULT_MAX_SNIPPETS = 2;
const EMPTY_BODY_SQL_BM25_PENALTY = 1.5;
const EMPTY_BODY_JS_SCORE_FACTOR = 0.82;

const META_SELECT_COLUMNS = `d.id, d.doc_type, d.doc_key, d.provider, d.acp_provider, d.item_id,
  d.title, d.native_title, d.summary, d.project_path, d.project_id, d.projects_text,
  d.branch, d.gtd_status, d.scope, d.rel_md_path, d.filename,
  d.linked_session_key, d.last_assistant_snippet, d.turn_count, d.body_len,
  d.created_at_ms, d.updated_at_ms, d.archived, d.panel_archived`;

export async function queryUnifiedSearch(
  request: UnifiedSearchRequest
): Promise<UnifiedSearchResult> {
  const t0 = Date.now();
  const columns: SearchDocType[] = request.columns?.length
    ? request.columns
    : ["session", "acp", "note"];

  await ensureSearchIndexSchema(request.indexDbPath);

  const countRows = await querySearchSql<{ doc_type: SearchDocType; cnt: number }>(
    request.indexDbPath,
    "SELECT doc_type, COUNT(*) AS cnt FROM search_docs WHERE panel_archived = 0 GROUP BY doc_type;"
  );
  const indexedCounts = { sessions: 0, acp: 0, notes: 0 };
  for (const r of countRows) {
    if (r.doc_type === "session") indexedCounts.sessions = Number(r.cnt) || 0;
    else if (r.doc_type === "acp") indexedCounts.acp = Number(r.cnt) || 0;
    else if (r.doc_type === "note") indexedCounts.notes = Number(r.cnt) || 0;
  }

  const effectiveQueries = normalizeEffectiveQueries(request.query, request.queries);
  const colOptions: ColumnQueryOptions = {
    projectScope: request.projectScope,
    providers: normalizeProviders(request.providers),
    gtdFilter: request.gtdFilter,
    sinceMs: request.sinceMs,
    untilMs: request.untilMs,
    archiveScope: request.archiveScope,
    snippetChars: Math.max(80, Math.min(Math.floor(request.snippetChars ?? DEFAULT_SNIPPET_CHARS), 800)),
    maxSnippets: Math.max(1, Math.min(Math.floor(request.maxSnippets ?? DEFAULT_MAX_SNIPPETS), 5))
  };

  const emptyCol: UnifiedSearchColumnResult = { items: [], total: 0, hasMore: false };

  if (request.mergeColumns) {
    const mergedOffset = Math.max(0, Math.floor(request.mergedPage?.offset ?? 0));
    const mergedLimit = Math.max(1, Math.min(Math.floor(request.mergedPage?.limit ?? DEFAULT_PAGE_LIMIT), 200));
    const mergedResult = await queryMergedColumns(
      request.indexDbPath,
      columns,
      effectiveQueries,
      colOptions,
      mergedOffset,
      mergedLimit
    );
    return {
      sessions: emptyCol,
      acp: emptyCol,
      notes: emptyCol,
      merged: mergedResult,
      indexedCounts,
      queryTimeMs: Date.now() - t0
    };
  }

  const results = await Promise.all(
    columns.map(async (docType) => {
      const page =
        docType === "session"
          ? request.sessionsPage
          : docType === "acp"
            ? request.acpPage
            : request.notesPage;
      const offset = Math.max(0, Math.floor(page?.offset ?? 0));
      const limit = Math.max(1, Math.min(Math.floor(page?.limit ?? DEFAULT_PAGE_LIMIT), 200));

      const res =
        effectiveQueries.length <= 1
          ? await querySingleColumn(
              request.indexDbPath,
              docType,
              effectiveQueries[0] ?? "",
              colOptions,
              offset,
              limit
            )
          : await queryMultiQueriesForColumn(
              request.indexDbPath,
              docType,
              effectiveQueries,
              colOptions,
              offset,
              limit
            );
      return [docType, res] as const;
    })
  );

  const byType = new Map<SearchDocType, UnifiedSearchColumnResult>(results);
  return {
    sessions: byType.get("session") ?? emptyCol,
    acp: byType.get("acp") ?? emptyCol,
    notes: byType.get("note") ?? emptyCol,
    indexedCounts,
    queryTimeMs: Date.now() - t0
  };
}

function normalizeEffectiveQueries(query?: string, queries?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  add(query);
  for (const q of queries ?? []) {
    add(q);
    if (out.length >= MAX_MULTI_QUERIES) break;
  }
  return out;
}

function normalizeProviders(providers?: string[]): string[] | undefined {
  if (!providers?.length) return undefined;
  const cleaned = [...new Set(providers.map((p) => p.trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : undefined;
}

async function runFuzzyOnlyForQueries(
  indexDbPath: string,
  docType: SearchDocType,
  queries: readonly string[],
  options: ColumnQueryOptions,
  perQueryLimit: number
): Promise<UnifiedSearchColumnResult[]> {
  const { clauses: baseClauses, params: baseParams } = buildBaseFilters("d", docType, options);
  const baseWhere = baseClauses.join(" AND ");
  const nowMs = Date.now();

  const fuzzyPool = await querySearchSql<FuzzyPoolRow>(
    indexDbPath,
    `SELECT d.id, d.title, d.native_title, d.filename, d.branch, d.project_path,
            d.provider, d.acp_provider, d.updated_at_ms
     FROM search_docs d
     WHERE ${baseWhere}
     ORDER BY d.updated_at_ms DESC
     LIMIT ?;`,
    [...baseParams, FUZZY_SCAN_CAP]
  );

  const perQueryRanked: Array<Array<{ id: number; score: number; updatedAtMs: number }>> = [];
  const neededIds = new Set<number>();

  for (const rawQuery of queries) {
    const compactQuery = rawQuery.replace(/\s+/g, "").toLowerCase();
    if (compactQuery.length < 2) {
      perQueryRanked.push([]);
      continue;
    }
    const matches: Array<{ id: number; score: number; updatedAtMs: number }> = [];
    for (const row of fuzzyPool) {
      const bestFz = bestFuzzyFieldScore(compactQuery, row);
      if (bestFz > 0) {
        matches.push({
          id: row.id,
          score: Number((10 + bestFz + recencyBonus(row.updated_at_ms, nowMs) * 0.5).toFixed(3)),
          updatedAtMs: row.updated_at_ms
        });
      }
    }
    matches.sort((a, b) => b.score - a.score || b.updatedAtMs - a.updatedAtMs);
    const sliced = matches.slice(0, perQueryLimit);
    for (const m of sliced) neededIds.add(m.id);
    perQueryRanked.push(sliced);
  }

  const fullById = new Map<number, SearchDocMetaRow>();
  if (neededIds.size > 0) {
    const ids = [...neededIds];
    const placeholders = ids.map(() => "?").join(",");
    const fullRows = await querySearchSql<SearchDocMetaRow>(
      indexDbPath,
      `SELECT ${META_SELECT_COLUMNS}
       FROM search_docs d
       WHERE d.id IN (${placeholders});`,
      ids
    );
    for (const row of fullRows) fullById.set(row.id, row);
  }

  return perQueryRanked.map((entries) => {
    const items: UnifiedSearchHit[] = [];
    for (const entry of entries) {
      const full = fullById.get(entry.id);
      if (!full) continue;
      const snippet = full.summary
        ? truncateCompactText(full.summary, Math.max(options.snippetChars, 240))
        : undefined;
      items.push(toSearchHit(full, entry.score, "fuzzy", snippet, undefined));
    }
    return { items, total: items.length, hasMore: false };
  });
}

function fuseRankedHitListsRrf(
  queries: readonly string[],
  perQueryItems: readonly (readonly UnifiedSearchHit[])[],
  maxSnippets: number,
  offset: number,
  limit: number
): UnifiedSearchColumnResult {
  const fused = new Map<
    string,
    {
      hit: UnifiedSearchHit;
      rrfScore: number;
      bestBaseScore: number;
      matchedQueries: string[];
      snippets: string[];
    }
  >();

  for (let qi = 0; qi < queries.length; qi++) {
    const q = queries[qi];
    const list = perQueryItems[qi] ?? [];
    for (let rank = 0; rank < list.length; rank++) {
      const item = list[rank];
      const contribution = 1 / (RRF_K + rank + 1);
      const existing = fused.get(item.docKey);
      if (!existing) {
        const initSnippets = item.snippets?.length
          ? [...item.snippets]
          : item.snippet
            ? [item.snippet]
            : [];
        fused.set(item.docKey, {
          hit: item,
          rrfScore: contribution,
          bestBaseScore: item.score,
          matchedQueries: [q],
          snippets: initSnippets
        });
      } else {
        existing.rrfScore += contribution;
        if (!existing.matchedQueries.includes(q)) {
          existing.matchedQueries.push(q);
        }
        if (item.score > existing.bestBaseScore) {
          existing.bestBaseScore = item.score;
          if (item.matchSource && item.matchSource !== "fuzzy") {
            existing.hit = { ...existing.hit, matchSource: item.matchSource };
          }
        }
        const incoming = item.snippets?.length ? item.snippets : item.snippet ? [item.snippet] : [];
        for (const s of incoming) {
          if (existing.snippets.length >= maxSnippets) break;
          if (!existing.snippets.includes(s)) {
            existing.snippets.push(s);
          }
        }
      }
    }
  }

  const ranked = [...fused.values()]
    .map((entry) => {
      const multiBonus = entry.matchedQueries.length > 1 ? entry.matchedQueries.length * 0.008 : 0;
      const finalScore = Number(
        ((entry.rrfScore + multiBonus) * 1000 + Math.min(entry.bestBaseScore, 300) * 0.01).toFixed(4)
      );
      const mergedSnippets = entry.snippets.slice(0, maxSnippets);
      return {
        ...entry.hit,
        score: finalScore,
        matchedQueries: entry.matchedQueries,
        ...(mergedSnippets.length > 0
          ? { snippet: mergedSnippets[0], snippets: mergedSnippets }
          : {})
      };
    })
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);

  const total = ranked.length;
  if (offset >= total) {
    return { items: [], total, hasMore: false };
  }
  const items = ranked.slice(offset, offset + limit);
  return {
    items,
    total,
    hasMore: offset + items.length < total
  };
}

async function queryMergedColumns(
  indexDbPath: string,
  columns: readonly SearchDocType[],
  queries: readonly string[],
  options: ColumnQueryOptions,
  offset: number,
  limit: number
): Promise<UnifiedSearchColumnResult> {
  if (queries.length <= 1) {
    const rawQuery = queries[0] ?? "";
    const perColFetch = Math.min(500, offset + limit);
    const colResults = await Promise.all(
      columns.map((docType) =>
        querySingleColumn(indexDbPath, docType, rawQuery, options, 0, perColFetch)
      )
    );
    const combined = colResults
      .flatMap((c) => c.items)
      .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    const total = colResults.reduce((sum, c) => sum + c.total, 0);
    if (offset >= combined.length) {
      return { items: [], total, hasMore: false };
    }
    const items = combined.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    const anyColHasMore = colResults.some((c) => c.hasMore);
    const canFetchMore = nextOffset < combined.length || (anyColHasMore && nextOffset < 500);
    return {
      items,
      total,
      hasMore: items.length > 0 && nextOffset < total && canFetchMore
    };
  }

  // Multi-query merged mode: compute a single global ranking across all requested
  // columns per sub-query BEFORE applying RRF so small columns (e.g. notes) never
  // inflate rank #0 above stronger hits in larger columns (e.g. sessions).
  const perQueryColLimit = Math.min(500, Math.max(offset + limit, 40) * 2);
  let perQueryLists: UnifiedSearchHit[][] = await Promise.all(
    queries.map(async (q) => {
      const cols = await Promise.all(
        columns.map((docType) =>
          querySingleColumn(indexDbPath, docType, q, { ...options, allowFuzzy: false }, 0, perQueryColLimit)
        )
      );
      return cols
        .flatMap((c) => c.items)
        .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    })
  );

  const totalExactHits = perQueryLists.reduce((sum, list) => sum + list.length, 0);
  if (totalExactHits === 0) {
    const fuzzyPerCol = await Promise.all(
      columns.map((docType) =>
        runFuzzyOnlyForQueries(indexDbPath, docType, queries, options, perQueryColLimit)
      )
    );
    perQueryLists = queries.map((_, qi) =>
      fuzzyPerCol
        .flatMap((colResults) => colResults[qi]?.items ?? [])
        .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    );
  }

  return fuseRankedHitListsRrf(queries, perQueryLists, options.maxSnippets, offset, limit);
}

async function queryMultiQueriesForColumn(
  indexDbPath: string,
  docType: SearchDocType,
  queries: string[],
  options: ColumnQueryOptions,
  offset: number,
  limit: number
): Promise<UnifiedSearchColumnResult> {
  const perQueryLimit = Math.min(200, Math.max(offset + limit, 40) * 2);
  // First pass: exact/FTS/CJK/relaxed-OR across all synonym queries without noisy fuzzy subsequence expansion
  let subResults = await Promise.all(
    queries.map((q) =>
      querySingleColumn(indexDbPath, docType, q, { ...options, allowFuzzy: false }, 0, perQueryLimit)
    )
  );

  // If no synonym matched, run a single fuzzy pool scan across all queries instead
  // of re-executing Pass 1 + Pass 2 + Pass 3 per query.
  const totalExactHits = subResults.reduce((sum, col) => sum + col.items.length, 0);
  if (totalExactHits === 0) {
    subResults = await runFuzzyOnlyForQueries(indexDbPath, docType, queries, options, perQueryLimit);
  }

  return fuseRankedHitListsRrf(
    queries,
    subResults.map((c) => c.items),
    options.maxSnippets,
    offset,
    limit
  );
}

async function querySingleColumn(
  indexDbPath: string,
  docType: SearchDocType,
  rawQuery: string,
  options: ColumnQueryOptions,
  offset: number,
  limit: number
): Promise<UnifiedSearchColumnResult> {
  const { clauses: baseClauses, params: baseParams } = buildBaseFilters("d", docType, options);
  const baseWhere = baseClauses.join(" AND ");
  const nowMs = Date.now();

  if (!rawQuery) {
    const countRows = await querySearchSql<{ total: number }>(
      indexDbPath,
      `SELECT COUNT(*) AS total FROM search_docs d WHERE ${baseWhere};`,
      baseParams
    );
    const total = Number(countRows[0]?.total) || 0;
    if (offset >= total) {
      return { items: [], total, hasMore: false };
    }

    const rows = await querySearchSql<SearchDocMetaRow>(
      indexDbPath,
      `SELECT ${META_SELECT_COLUMNS}
       FROM search_docs d
       WHERE ${baseWhere}
       ORDER BY d.updated_at_ms DESC, d.doc_key ASC
       LIMIT ? OFFSET ?;`,
      [...baseParams, limit, offset]
    );

    const items = rows.map((row) => toSearchHit(row, 0, undefined, undefined, undefined));
    return {
      items,
      total,
      hasMore: offset + items.length < total
    };
  }

  const terms = splitQueryIntoTerms(rawQuery);
  const trigramTerms = terms.filter((t) => [...t].length >= 3);
  const cjkBigramTerms = terms.filter((t) => isCjkBigramTerm(t));
  const shortLikeTerms = terms.filter((t) => [...t].length < 3 && !isCjkBigramTerm(t));
  const longCjkTerms = terms.filter((t) => isPureCjkTerm(t) && [...t].length >= 3);
  const needCount = offset + limit;
  const snippetTerms = extractMatchTermsForSnippet(rawQuery);

  // Pass 1: Strict AND using FTS5 trigram BM25 + CJK 2-gram FTS + short-term LIKE.
  // Keep full metadata+body recall for short terms so body-only hits and mixed
  // meta+body multi-term hits are never silently dropped.
  const strictRows = await runCandidateSql(indexDbPath, baseClauses, baseParams, {
    trigramTerms,
    cjkBigramTerms,
    shortLikeTerms,
    operator: "AND",
    limit: 500
  });

  const scoredCandidates = new Map<
    number,
    {
      row: SearchDocMetaRow;
      score: number;
      matchSource: UnifiedSearchHit["matchSource"];
      needsBodySnippet: boolean;
      /** Row only carries fuzzy-pool columns; hydrate full meta before output. */
      fuzzyOnly?: boolean;
    }
  >();

  for (const row of strictRows) {
    const scored = scoreCandidateHit(row, rawQuery, terms, {
      bm25Raw: row.fts_rank,
      relaxed: false,
      nowMs
    });
    scoredCandidates.set(row.id, {
      row,
      score: scored.score,
      matchSource: scored.matchSource,
      needsBodySnippet: scored.matchSource === "body"
    });
  }

  // Pass 1.5: Segmented CJK AND fallback for >=3-char unspaced CJK phrases
  // (e.g. "分红奶牛榜单" matching "分红奶牛的榜单").
  const segTrigramTerms: string[] = [];
  const segCjkBigrams: string[] = [];
  if (longCjkTerms.length > 0 && scoredCandidates.size < Math.max(needCount, 10)) {
    const nonLongTrigram = trigramTerms.filter((t) => !longCjkTerms.includes(t));
    for (const t of longCjkTerms) {
      const exp = segmentCjkTermForFallback(t);
      segTrigramTerms.push(...exp.trigramTerms);
      segCjkBigrams.push(...exp.cjkBigramTerms);
    }
    const combinedSegTri = deduplicateTerms([...nonLongTrigram, ...segTrigramTerms]);
    const combinedSegCjk = deduplicateTerms([...cjkBigramTerms, ...segCjkBigrams]);
    if (combinedSegTri.length > 0 || combinedSegCjk.length > 0) {
      const segRows = await runCandidateSql(indexDbPath, baseClauses, baseParams, {
        trigramTerms: combinedSegTri,
        cjkBigramTerms: combinedSegCjk,
        shortLikeTerms,
        operator: "AND",
        limit: 300
      });
      const segScoreTerms = deduplicateTerms([...terms, ...combinedSegTri, ...combinedSegCjk]);
      for (const row of segRows) {
        if (scoredCandidates.has(row.id)) continue;
        const scored = scoreCandidateHit(row, rawQuery, segScoreTerms, {
          bm25Raw: row.fts_rank,
          relaxed: false,
          cjkSegmented: true,
          nowMs
        });
        scoredCandidates.set(row.id, {
          row,
          score: scored.score,
          matchSource: scored.matchSource,
          needsBodySnippet: scored.matchSource === "body"
        });
      }
    }
  }

  // Pass 2: Multi-term relaxed OR fallback when strict AND yields sparse hits
  const relaxedTriTerms = deduplicateTerms([...trigramTerms, ...segTrigramTerms]);
  const relaxedCjkTerms = deduplicateTerms([...cjkBigramTerms, ...segCjkBigrams]);
  const hasMultipleEffectiveTerms =
    terms.length >= 2 || relaxedTriTerms.length + relaxedCjkTerms.length >= 2;
  if (hasMultipleEffectiveTerms && scoredCandidates.size < Math.max(needCount, 20)) {
    const relaxedBatches: SearchDocMetaRow[][] = [];
    if (relaxedTriTerms.length > 0) {
      relaxedBatches.push(
        await runCandidateSql(indexDbPath, baseClauses, baseParams, {
          trigramTerms: relaxedTriTerms,
          cjkBigramTerms: [],
          shortLikeTerms: [],
          operator: "OR",
          limit: 300
        })
      );
    }
    if (relaxedCjkTerms.length > 0) {
      relaxedBatches.push(
        await runCandidateSql(indexDbPath, baseClauses, baseParams, {
          trigramTerms: [],
          cjkBigramTerms: relaxedCjkTerms,
          shortLikeTerms: [],
          operator: "OR",
          limit: 300
        })
      );
    }
    if (shortLikeTerms.length > 0 && relaxedTriTerms.length === 0 && relaxedCjkTerms.length === 0) {
      relaxedBatches.push(
        await runCandidateSql(indexDbPath, baseClauses, baseParams, {
          trigramTerms: [],
          cjkBigramTerms: [],
          shortLikeTerms,
          operator: "OR",
          limit: 300
        })
      );
    }

    const relaxedScoreTerms = deduplicateTerms([...terms, ...relaxedTriTerms, ...relaxedCjkTerms]);
    for (const batch of relaxedBatches) {
      for (const row of batch) {
        if (scoredCandidates.has(row.id)) {
          continue;
        }
        const scored = scoreCandidateHit(row, rawQuery, relaxedScoreTerms, {
          bm25Raw: row.fts_rank,
          relaxed: true,
          nowMs
        });
        scoredCandidates.set(row.id, {
          row,
          score: scored.score,
          matchSource: scored.matchSource,
          needsBodySnippet: scored.matchSource === "body"
        });
      }
    }
  }

  // Pass 3: Tight fuzzy subsequence expansion on short identifier metadata only (excludes long summary text).
  // Only trigger when exact/FTS/CJK recall is empty or ultra-sparse (<3 on page 1) so real hits are never padded with fuzzy noise.
  const fuzzyThreshold = offset === 0 ? Math.min(3, needCount) : 1;
  if (options.allowFuzzy !== false && scoredCandidates.size < fuzzyThreshold) {
    const fuzzyPool = await querySearchSql<FuzzyPoolRow>(
      indexDbPath,
      `SELECT d.id, d.title, d.native_title, d.filename, d.branch, d.project_path,
              d.provider, d.acp_provider, d.updated_at_ms
       FROM search_docs d
       WHERE ${baseWhere}
       ORDER BY d.updated_at_ms DESC
       LIMIT ?;`,
      [...baseParams, FUZZY_SCAN_CAP]
    );

    const compactQuery = rawQuery.replace(/\s+/g, "").toLowerCase();
    if (compactQuery.length >= 2) {
      for (const row of fuzzyPool) {
        if (scoredCandidates.has(row.id)) {
          continue;
        }
        const bestFz = bestFuzzyFieldScore(compactQuery, row);
        if (bestFz > 0) {
          scoredCandidates.set(row.id, {
            row: row as unknown as SearchDocMetaRow,
            score: Number((10 + bestFz + recencyBonus(row.updated_at_ms, nowMs) * 0.5).toFixed(3)),
            matchSource: "fuzzy",
            needsBodySnippet: false,
            fuzzyOnly: true
          });
        }
      }
    }
  }

  const sorted = [...scoredCandidates.values()].sort(
    (a, b) => b.score - a.score || b.row.updated_at_ms - a.row.updated_at_ms
  );

  const total = sorted.length;
  if (offset >= total) {
    return { items: [], total, hasMore: false };
  }

  const pageSlice = sorted.slice(offset, offset + limit);

  // Hydrate full meta for fuzzy hits that reached the visible page (their pool
  // rows only carried the scoring columns).
  const fuzzyPageIds = pageSlice
    .filter((entry) => entry.fuzzyOnly)
    .map((entry) => entry.row.id);
  if (fuzzyPageIds.length > 0) {
    const placeholders = fuzzyPageIds.map(() => "?").join(",");
    const fullRows = await querySearchSql<SearchDocMetaRow>(
      indexDbPath,
      `SELECT ${META_SELECT_COLUMNS}
       FROM search_docs d
       WHERE d.id IN (${placeholders});`,
      fuzzyPageIds
    );
    const fullById = new Map(fullRows.map((row) => [row.id, row]));
    for (const entry of pageSlice) {
      if (entry.fuzzyOnly) {
        const full = fullById.get(entry.row.id);
        if (full) {
          entry.row = full;
          entry.fuzzyOnly = false;
        }
      }
    }
  }

  // Drop any fuzzy-only rows whose underlying doc was deleted between the fuzzy
  // pool scan and hydration so malformed partial rows are never emitted.
  const hydratedPage = pageSlice.filter((entry) => !entry.fuzzyOnly);

  // Fetch body text ONLY for visible page slice hits that need body snippets
  const bodyIds = hydratedPage
    .filter((entry) => entry.needsBodySnippet)
    .map((entry) => entry.row.id);

  const bodyById = new Map<number, string>();
  if (bodyIds.length > 0) {
    const placeholders = bodyIds.map(() => "?").join(",");
    const bodyRows = await querySearchSql<SearchDocBodyRow>(
      indexDbPath,
      `SELECT id, body FROM search_docs WHERE id IN (${placeholders});`,
      bodyIds
    );
    for (const br of bodyRows) {
      bodyById.set(br.id, br.body || "");
    }
  }

  const items = hydratedPage.map((entry) => {
    let snippets: string[] | undefined;
    let snippet: string | undefined;
    if (entry.needsBodySnippet) {
      const body = bodyById.get(entry.row.id) ?? "";
      snippets = extractTopSnippets(body, snippetTerms, options.maxSnippets, options.snippetChars);
      snippet = snippets[0];
    } else if (entry.row.summary) {
      snippet = truncateCompactText(entry.row.summary, Math.max(options.snippetChars, 240));
    }
    return toSearchHit(entry.row, entry.score, entry.matchSource, snippet, snippets);
  });

  return {
    items,
    total,
    hasMore: offset + items.length < total
  };
}

async function runCandidateSql(
  indexDbPath: string,
  baseClauses: string[],
  baseParams: unknown[],
  spec: {
    trigramTerms: string[];
    cjkBigramTerms: string[];
    shortLikeTerms: string[];
    operator: "AND" | "OR";
    limit: number;
  }
): Promise<SearchDocMetaRow[]> {
  const joins: string[] = [];
  const clauses = [...baseClauses];
  const params = [...baseParams];
  let from = "FROM search_docs d";
  let rankSelect = "";
  let orderBy = "ORDER BY d.updated_at_ms DESC";

  if (spec.trigramTerms.length > 0) {
    // CROSS JOIN is deliberate: it forces SQLite to drive the join from the
    // FTS table. A plain JOIN lets the planner scan search_docs (via the
    // type+updated index) and evaluate MATCH per row, which is ~150x slower
    // for ubiquitous trigram terms.
    from = "FROM search_docs_fts fts CROSS JOIN search_docs d ON d.id = fts.rowid";
    const joiner = spec.operator === "OR" ? " OR " : " ";
    const ftsExpr = spec.trigramTerms.map(escapeFtsTerm).join(joiner);
    clauses.push("search_docs_fts MATCH ?");
    params.push(ftsExpr);
    rankSelect = ", bm25(search_docs_fts, 10.0, 8.0, 5.0, 2.0, 2.0, 5.0, 1.0) AS fts_rank";
    orderBy = `ORDER BY (fts_rank + CASE WHEN d.doc_type != 'note' AND d.body_len = 0 THEN ${EMPTY_BODY_SQL_BM25_PENALTY} ELSE 0 END) ASC, d.updated_at_ms DESC`;
    if (spec.cjkBigramTerms.length > 0) {
      joins.push("JOIN search_docs_cjk_fts cjk ON cjk.rowid = d.id");
      const cjkExpr = spec.cjkBigramTerms.map(escapeFtsTerm).join(joiner);
      clauses.push("search_docs_cjk_fts MATCH ?");
      params.push(cjkExpr);
    }
  } else if (spec.cjkBigramTerms.length > 0) {
    from = "FROM search_docs_cjk_fts cjk CROSS JOIN search_docs d ON d.id = cjk.rowid";
    const joiner = spec.operator === "OR" ? " OR " : " ";
    const cjkExpr = spec.cjkBigramTerms.map(escapeFtsTerm).join(joiner);
    clauses.push("search_docs_cjk_fts MATCH ?");
    params.push(cjkExpr);
    rankSelect = ", bm25(search_docs_cjk_fts, 8.0, 1.0) AS fts_rank";
    orderBy = `ORDER BY (fts_rank + CASE WHEN d.doc_type != 'note' AND d.body_len = 0 THEN ${EMPTY_BODY_SQL_BM25_PENALTY} ELSE 0 END) ASC, d.updated_at_ms DESC`;
  }

  if (spec.shortLikeTerms.length > 0) {
    const termPredicates: string[] = [];
    for (const term of spec.shortLikeTerms) {
      const like = `%${escapeLike(term)}%`;
      termPredicates.push(
        `(d.title LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR d.native_title LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR d.summary LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR d.project_path LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR d.branch LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR d.filename LIKE ? ESCAPE '\\' COLLATE NOCASE
          OR d.body LIKE ? ESCAPE '\\' COLLATE NOCASE)`
      );
      params.push(like, like, like, like, like, like, like);
    }
    if (spec.operator === "OR") {
      clauses.push(`(${termPredicates.join(" OR ")})`);
    } else {
      clauses.push(...termPredicates);
    }
  }

  params.push(spec.limit);

  return querySearchSql<SearchDocMetaRow>(
    indexDbPath,
    `SELECT ${META_SELECT_COLUMNS}${rankSelect}
     ${from}
     ${joins.join("\n     ")}
     WHERE ${clauses.join(" AND ")}
     ${orderBy}
     LIMIT ?;`,
    params
  );
}

function buildBaseFilters(
  alias: string,
  docType: SearchDocType,
  options: ColumnQueryOptions
): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [`${alias}.doc_type = ?`];
  const params: unknown[] = [docType];

  if (options.archiveScope === "active") {
    clauses.push(`${alias}.panel_archived = 0`);
    clauses.push(`${alias}.archived = 0`);
  } else if (options.archiveScope === "archived") {
    clauses.push(`(${alias}.panel_archived = 1 OR ${alias}.archived = 1)`);
  } else if (!options.archiveScope) {
    // Default hides panel-archived sessions/ACP/notes while keeping native provider-archived sessions visible.
    clauses.push(`${alias}.panel_archived = 0`);
  }

  if (options.providers && options.providers.length > 0) {
    const placeholders = options.providers.map(() => "?").join(", ");
    if (docType === "acp") {
      clauses.push(
        `(${alias}.provider IN (${placeholders}) OR ${alias}.acp_provider IN (${placeholders}))`
      );
      params.push(...options.providers, ...options.providers);
    } else {
      clauses.push(`${alias}.provider IN (${placeholders})`);
      params.push(...options.providers);
    }
  }

  const projectScope = options.projectScope;
  if (projectScope?.projectPath?.trim() || projectScope?.projectId?.trim()) {
    const paths = new Set<string>();
    if (projectScope.projectPath?.trim()) {
      const trimmed = projectScope.projectPath.trim();
      paths.add(trimmed);
      paths.add(path.resolve(trimmed));
      try {
        const real = fs.realpathSync(trimmed);
        if (real) paths.add(real);
      } catch {
        // ignore realpath failures
      }
    }
    for (const p of projectScope.candidatePaths ?? []) {
      if (p?.trim()) paths.add(p.trim());
    }
    for (const p of projectScope.expandedRoots ?? []) {
      if (p?.trim()) paths.add(p.trim());
    }

    const cleanPaths = [...paths].filter(Boolean);
    const orParts: string[] = [];
    if (projectScope.projectId?.trim()) {
      orParts.push(`${alias}.project_id = ?`);
      params.push(projectScope.projectId.trim());
    }
    if (cleanPaths.length > 0) {
      const exactPlaceholders = cleanPaths.map(() => "?").join(", ");
      orParts.push(`${alias}.project_path IN (${exactPlaceholders})`);
      params.push(...cleanPaths);
      if (docType === "note") {
        for (const p of cleanPaths) {
          orParts.push(`${alias}.projects_text LIKE ? ESCAPE '\\' COLLATE NOCASE`);
          params.push(`%${escapeLike(p)}%`);
        }
      }
    }
    if (orParts.length > 0) {
      clauses.push(`(${orParts.join(" OR ")})`);
    }
  }

  if (options.gtdFilter === "untagged") {
    clauses.push(`${alias}.gtd_status = ''`);
  } else if (options.gtdFilter === "any-tagged") {
    clauses.push(`${alias}.gtd_status != ''`);
  } else if (options.gtdFilter && options.gtdFilter !== "all") {
    clauses.push(`${alias}.gtd_status = ?`);
    params.push(options.gtdFilter);
  }

  if (typeof options.sinceMs === "number" && Number.isFinite(options.sinceMs)) {
    clauses.push(`${alias}.updated_at_ms >= ?`);
    params.push(Math.floor(options.sinceMs));
  }
  if (typeof options.untilMs === "number" && Number.isFinite(options.untilMs)) {
    clauses.push(`${alias}.updated_at_ms <= ?`);
    params.push(Math.floor(options.untilMs));
  }

  return { clauses, params };
}

function bestFuzzyFieldScore(compactQuery: string, row: FuzzyPoolRow): number {
  const candidateFields = [
    row.title,
    row.native_title,
    row.filename,
    row.branch,
    path.basename(row.project_path || ""),
    row.provider,
    row.acp_provider
  ].filter(Boolean);

  let bestFz = 0;
  for (const field of candidateFields) {
    const fz = fuzzySubsequenceScore(compactQuery, field);
    if (fz > bestFz) {
      bestFz = fz;
    }
  }
  return bestFz;
}

function scoreCandidateHit(
  row: SearchDocMetaRow,
  rawQuery: string,
  terms: string[],
  ctx: { bm25Raw?: number; relaxed: boolean; cjkSegmented?: boolean; nowMs: number }
): { score: number; matchSource: UnifiedSearchHit["matchSource"] } {
  const qLower = rawQuery.toLowerCase();
  const titleLower = (row.title || "").toLowerCase();
  const nativeTitleLower = (row.native_title || "").toLowerCase();
  const filenameLower = (row.filename || "").toLowerCase();
  const summaryLower = (row.summary || "").toLowerCase();
  const branchLower = (row.branch || "").toLowerCase();
  const projectLower = (row.project_path || "").toLowerCase();
  const lowerTerms = terms.map((t) => t.toLowerCase());

  let score = 0;
  let matchSource: UnifiedSearchHit["matchSource"] = "body";

  if (titleLower === qLower || filenameLower === qLower) {
    score += 200;
    matchSource = titleLower === qLower ? "title" : "filename";
  } else if (nativeTitleLower && nativeTitleLower === qLower) {
    score += 185;
    matchSource = "title";
  } else if (titleLower.startsWith(qLower) || filenameLower.startsWith(qLower)) {
    score += 140;
    matchSource = titleLower.startsWith(qLower) ? "title" : "filename";
  } else if (nativeTitleLower && nativeTitleLower.startsWith(qLower)) {
    score += 130;
    matchSource = "title";
  } else if (titleLower.includes(qLower)) {
    score += 100;
    matchSource = "title";
  } else if (nativeTitleLower && nativeTitleLower.includes(qLower)) {
    score += 95;
    matchSource = "title";
  } else if (filenameLower.includes(qLower)) {
    score += 90;
    matchSource = "filename";
  } else if (lowerTerms.every((tl) => titleLower.includes(tl))) {
    score += 80;
    matchSource = "title";
  } else if (nativeTitleLower && lowerTerms.every((tl) => nativeTitleLower.includes(tl))) {
    score += 75;
    matchSource = "title";
  } else if (summaryLower.includes(qLower) || lowerTerms.every((tl) => summaryLower.includes(tl))) {
    score += 60;
    matchSource = "summary";
  } else if (branchLower.includes(qLower) || lowerTerms.every((tl) => branchLower.includes(tl))) {
    score += 48;
    matchSource = "branch";
  } else if (projectLower.includes(qLower)) {
    score += 40;
    matchSource = "project";
  } else {
    // Check partial metadata term match for relaxed OR hits
    const titleMatched = lowerTerms.filter((tl) => titleLower.includes(tl) || nativeTitleLower.includes(tl)).length;
    const summaryMatched = lowerTerms.filter((tl) => summaryLower.includes(tl)).length;
    const branchMatched = lowerTerms.filter((tl) => branchLower.includes(tl)).length;
    if (titleMatched > 0) {
      score += 36 + (titleMatched / Math.max(1, lowerTerms.length)) * 30;
      matchSource = "title";
    } else if (summaryMatched > 0) {
      score += 28 + (summaryMatched / Math.max(1, lowerTerms.length)) * 20;
      matchSource = "summary";
    } else if (branchMatched > 0) {
      score += 26 + (branchMatched / Math.max(1, lowerTerms.length)) * 16;
      matchSource = "branch";
    } else {
      score += ctx.relaxed ? 16 : 25;
      matchSource = "body";
    }
  }

  // Per-term metadata bonuses
  for (const tl of lowerTerms) {
    if (titleLower.includes(tl)) score += 12;
    else if (nativeTitleLower.includes(tl)) score += 10;
    if (summaryLower.includes(tl)) score += 6;
    if (branchLower.includes(tl)) score += 5;
  }

  // Bounded BM25 relevance boost (SQLite FTS5 bm25() is negative; more negative = better)
  if (typeof ctx.bm25Raw === "number" && Number.isFinite(ctx.bm25Raw)) {
    const mag = Math.max(0, -ctx.bm25Raw);
    const bm25Boost = 35 * (1 - Math.exp(-mag / 8));
    score += ctx.relaxed ? bm25Boost * 0.65 : bm25Boost;
  }

  // Penalty for relaxed OR hits so strict AND matches always rank above partial matches of equal field
  if (ctx.relaxed) {
    score *= 0.72;
  } else if (ctx.cjkSegmented) {
    score *= 0.9;
  }

  // Gentle penalty for metadata-only sessions/ACP threads without indexed body so
  // empty stubs don't crowd out rich multi-turn sessions on common terms.
  if (row.doc_type !== "note" && (Number(row.body_len) || 0) === 0) {
    score *= EMPTY_BODY_JS_SCORE_FACTOR;
  }

  // Mild recency tie-breaker (0..6)
  score += recencyBonus(row.updated_at_ms, ctx.nowMs);

  return { score: Number(score.toFixed(3)), matchSource };
}

function recencyBonus(updatedAtMs: number, nowMs: number): number {
  if (!updatedAtMs || updatedAtMs <= 0) return 0;
  const ageDays = Math.max(0, (nowMs - updatedAtMs) / 86_400_000);
  return 6 / (1 + Math.log1p(ageDays));
}

export function fuzzySubsequenceScore(needleLower: string, haystackRaw: string): number {
  if (!needleLower || !haystackRaw) {
    return 0;
  }
  const haystack = haystackRaw.toLowerCase();
  const nLen = needleLower.length;
  let ni = 0;
  let score = 0;
  let consecutive = 0;
  let consecutiveHits = 0;
  let boundaryHits = 0;
  let firstMatchIndex = -1;
  let lastMatchIndex = -1;
  let prevMatchIndex = -2;

  for (let hi = 0; hi < haystack.length && ni < nLen; hi++) {
    if (haystack[hi] === needleLower[ni]) {
      if (firstMatchIndex < 0) firstMatchIndex = hi;
      lastMatchIndex = hi;
      score += 2;
      if (hi === prevMatchIndex + 1) {
        consecutive++;
        consecutiveHits++;
        score += 3 + Math.min(consecutive, 5);
      } else {
        consecutive = 0;
      }
      if (hi === 0 || /[\s/_.\-:]/.test(haystack[hi - 1])) {
        boundaryHits++;
        score += 4;
      }
      prevMatchIndex = hi;
      ni++;
    }
  }

  if (ni < nLen) {
    return 0;
  }

  // Reject ultra-sparse scattered-character false positives (e.g. "herdr" matching scattered URL letters)
  const span = lastMatchIndex - firstMatchIndex + 1;
  if (nLen === 2) {
    if (span > 6) return 0;
  } else if (nLen >= 3) {
    if (span > nLen * 4) return 0;
    if (consecutiveHits + boundaryHits < Math.ceil(nLen / 3)) return 0;
  }

  return score;
}

function truncateCompactText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(20, maxChars - 1)).trimEnd()}…`;
}

export function extractTopSnippets(
  body: string,
  terms: string[],
  maxSnippets = DEFAULT_MAX_SNIPPETS,
  snippetChars = DEFAULT_SNIPPET_CHARS
): string[] {
  if (!body) {
    return [];
  }
  const normalized = body.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return [];
  }

  const lower = normalized.toLowerCase();
  const lowerTerms = deduplicateTerms(terms.map((t) => t.toLowerCase()).filter(Boolean));
  const cap = Math.max(1, Math.min(maxSnippets, 5));
  const windowSize = Math.max(80, Math.min(snippetChars, 800));
  const halfWindow = Math.floor(windowSize / 2);

  // Collect up to 200 occurrences per term so late-transcript co-occurrence
  // regions are never missed on long sessions.
  const hitsByTerm: Array<Array<{ pos: number; termIndex: number }>> = [];
  for (let ti = 0; ti < lowerTerms.length; ti++) {
    const term = lowerTerms[ti];
    const termHits: Array<{ pos: number; termIndex: number }> = [];
    let from = 0;
    while (termHits.length < 200) {
      const idx = lower.indexOf(term, from);
      if (idx < 0) break;
      termHits.push({ pos: idx, termIndex: ti });
      from = idx + Math.max(1, term.length);
    }
    if (termHits.length > 0) {
      hitsByTerm.push(termHits);
    }
  }

  const hits = hitsByTerm.flat();
  if (hits.length === 0) {
    const head =
      normalized.slice(0, windowSize) + (normalized.length > windowSize ? "…" : "");
    return [head];
  }

  // Prefer anchoring around the rarest matched terms first so dense multi-term
  // regions beat frequent single-term boilerplate.
  hitsByTerm.sort((a, b) => a.length - b.length);
  const anchorPool =
    hits.length <= 160
      ? hits
      : hitsByTerm.slice(0, Math.max(1, Math.min(3, hitsByTerm.length))).flat().slice(0, 200);

  const scoredAnchors = anchorPool.map((anchor) => {
    const start = Math.max(0, anchor.pos - Math.floor(halfWindow * 0.7));
    const end = Math.min(normalized.length, start + windowSize);
    const distinctTerms = new Set<number>();
    let totalInWindow = 0;
    for (const h of hits) {
      if (h.pos >= start && h.pos <= end) {
        distinctTerms.add(h.termIndex);
        totalInWindow++;
      }
    }
    return {
      pos: anchor.pos,
      start,
      end,
      densityScore: distinctTerms.size * 10 + totalInWindow * 2
    };
  });

  scoredAnchors.sort((a, b) => b.densityScore - a.densityScore || a.pos - b.pos);

  const selected: Array<{ start: number; end: number }> = [];
  const minSeparation = Math.floor(windowSize * 0.75);

  for (const cand of scoredAnchors) {
    if (selected.length >= cap) break;
    const overlaps = selected.some(
      (s) => Math.abs(s.start - cand.start) < minSeparation || (cand.start >= s.start && cand.start <= s.end)
    );
    if (overlaps) continue;
    selected.push({ start: cand.start, end: cand.end });
  }

  return selected.map(({ start, end }) => {
    let slice = normalized.slice(start, end).trim();
    if (start > 0) slice = `…${slice}`;
    if (end < normalized.length) slice = `${slice}…`;
    return slice;
  });
}

export function extractBestSnippet(body: string, terms: string[], windowRadius = 48): string | undefined {
  const snippets = extractTopSnippets(body, terms, 1, Math.max(80, windowRadius * 3));
  return snippets[0];
}

function toSearchHit(
  row: SearchDocMetaRow,
  score: number,
  matchSource: UnifiedSearchHit["matchSource"],
  snippet: string | undefined,
  snippets: string[] | undefined
): UnifiedSearchHit {
  const updatedAt = Number(row.updated_at_ms) || 0;
  const createdAt = Number(row.created_at_ms) || 0;
  const turnCount = Number(row.turn_count) || 0;
  const bodyLen = Number(row.body_len) || 0;
  const isPanelArchived = Boolean(row.panel_archived);
  const isArchived = Boolean(row.archived) || isPanelArchived;
  return {
    docType: row.doc_type,
    docKey: row.doc_key,
    provider: row.provider,
    ...(row.acp_provider ? { acpProvider: row.acp_provider } : {}),
    id: row.item_id,
    title: row.title || row.filename || row.item_id,
    ...(row.native_title && row.native_title !== (row.title || row.filename || row.item_id)
      ? { nativeTitle: row.native_title }
      : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    projectPath: row.project_path,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.gtd_status && isGtdStatus(row.gtd_status) ? { gtdStatus: row.gtd_status as GtdStatus } : {}),
    ...(row.scope ? { scope: row.scope as NoteScope } : {}),
    ...(row.rel_md_path ? { relMdPath: row.rel_md_path } : {}),
    ...(row.filename ? { filename: row.filename } : {}),
    ...(row.linked_session_key ? { linkedSessionKey: row.linked_session_key } : {}),
    ...(createdAt > 0 ? { createdAt } : {}),
    updatedAt,
    ...(updatedAt > 0 ? { updatedAtIso: new Date(updatedAt).toISOString() } : {}),
    ...(isArchived ? { archived: true } : {}),
    ...(isPanelArchived ? { panelArchived: true } : {}),
    ...(row.doc_type !== "note" && bodyLen === 0 ? { hasTranscript: false } : {}),
    ...(snippet ? { snippet } : {}),
    ...(snippets && snippets.length > 0 ? { snippets } : {}),
    ...(row.last_assistant_snippet ? { lastAssistantSnippet: row.last_assistant_snippet } : {}),
    ...(turnCount > 0 ? { turnCount } : {}),
    ...(matchSource ? { matchSource } : {}),
    score
  };
}

function deduplicateTerms(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of terms) {
    const key = t.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function escapeFtsTerm(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}
