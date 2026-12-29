import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseStringListJson } from "../notes/work";
import { expandHome } from "../pathUtils";
import { providerRegistry } from "../providers/registry";
import { runSqliteJsonRaw } from "../sqlite";
import {
  deleteSearchDocsByKeys,
  ensureSearchIndexSchema,
  querySearchSqlRaw,
  updateSearchDocsMetaBatch,
  upsertSearchDocsBatch,
  writeSearchIndexSyncMeta
} from "./db";
import {
  DEFAULT_MAX_BODY_CHARS,
  extractAlmaTurnsMap,
  extractEarliestTurnTimestampMs,
  extractJsonlTurnArtifacts,
  extractLastAssistantSnippet,
  extractNoteBodyText,
  extractOpenCodeTurnsMap,
  extractUniqueCjkBigrams,
  parseTranscriptRefsJson,
  statSignature,
  turnsToBodyText,
  type SessionTurn
} from "./extract";
import type {
  SearchDocMetaUpdateInput,
  SearchDocRowInput,
  SearchIndexSyncStats,
  SyncSearchIndexOptions
} from "./types";

export const MAX_CJK_META_BIGRAMS = 2_000;
export const MAX_CJK_BODY_BIGRAMS = 12_000;

interface CatalogSessionSyncRow {
  provider: string;
  agent_session_id: string;
  title: string;
  user_title: string | null;
  project_path: string;
  project_id: string | null;
  updated_at_ms: number;
  archived: number;
  session_hidden: number;
  project_hidden: number;
  branch: string | null;
  acp_provider: string | null;
  transcript_kind: string | null;
  transcript_refs: string | null;
  session_summary: string | null;
  gtd_status: string | null;
  message_count: number | null;
}

interface ExistingDocSig {
  metaSig: string;
  bodySig: string;
}

interface CatalogNoteSyncRow {
  note_id: string;
  scope: string;
  provider: string | null;
  agent_session_id: string | null;
  project_path: string | null;
  filename: string;
  rel_md_path: string;
  title: string | null;
  content_preview: string | null;
  created_at_ms: number | null;
  updated_at_ms: number;
  gtd_status: string | null;
  next_action: string | null;
  decision: string | null;
  projects_json: string | null;
  primary_project: string | null;
  archived_at_ms: number | null;
}

const syncInFlight = new Map<string, Promise<SearchIndexSyncStats>>();
const CONCURRENCY = 16;

export function syncSearchIndex(options: SyncSearchIndexOptions): Promise<SearchIndexSyncStats> {
  const key = `${path.resolve(options.catalogDbPath)}\0${path.resolve(options.indexDbPath)}`;
  const existing = syncInFlight.get(key);
  if (existing) {
    return existing;
  }
  const task = performSyncSearchIndex(options).finally(() => {
    syncInFlight.delete(key);
  });
  syncInFlight.set(key, task);
  return task;
}

async function performSyncSearchIndex(
  options: SyncSearchIndexOptions
): Promise<SearchIndexSyncStats> {
  const startMs = Date.now();
  const maxBodyChars = options.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS;
  const homeFor = (provider: string): string | undefined =>
    options.homes?.[provider] ? expandHome(options.homes[provider]) : undefined;

  await ensureSearchIndexSchema(options.indexDbPath);

  const [sessionRows, noteRows, existingSigs, catalogMtimeMs] = await Promise.all([
    loadCatalogSessionsForIndex(options.catalogDbPath),
    loadCatalogNotesForIndex(options.catalogDbPath),
    loadExistingSignatures(options.indexDbPath),
    statMtimeSafe(options.catalogDbPath)
  ]);

  const sessionMetaByKey = new Map<string, { projectPath: string; projectId: string }>();
  for (const s of sessionRows) {
    sessionMetaByKey.set(`${s.provider}:${s.agent_session_id}`, {
      projectPath: s.project_path || "",
      projectId: s.project_id || ""
    });
  }

  const activeKeys = new Set<string>();
  const pendingUpserts: SearchDocRowInput[] = [];
  const pendingMetaUpdates: SearchDocMetaUpdateInput[] = [];
  let skippedDocs = 0;

  let indexedSessions = 0;
  let indexedAcp = 0;
  let indexedNotes = 0;

  // Group dirty SQLite sessions so we query each external DB in one batched pass.
  const dirtySqliteByDb = new Map<
    string,
    {
      dialect: "opencode" | "alma";
      dbPath: string;
      entries: Array<{ row: CatalogSessionSyncRow; docKey: string; metaSig: string; bodySig: string; panelArchived: number }>;
    }
  >();
  const searchHookCache = new Map<string, unknown>();

  // Process sessions & ACP chats with bounded concurrency
  await mapWithConcurrency(sessionRows, CONCURRENCY, async (row) => {
    const isAcp = row.provider === "chat";
    const docType = isAcp ? "acp" : "session";
    const docKey = `${docType}:${row.provider}:${row.agent_session_id}`;
    const panelArchived = row.session_hidden || row.project_hidden ? 1 : 0;
    activeKeys.add(docKey);
    if (!panelArchived) {
      if (isAcp) indexedAcp++;
      else indexedSessions++;
    }

    const displayTitle = (row.user_title?.trim() || row.title || row.agent_session_id).trim();
    const rawNativeTitle = (row.title ?? "").trim();
    const nativeTitle = rawNativeTitle && rawNativeTitle !== displayTitle ? rawNativeTitle : "";
    const summary = (row.session_summary ?? "").trim();
    const projectPath = (row.project_path ?? "").trim();
    const projectId = (row.project_id ?? "").trim();
    const branch = (row.branch ?? "").trim();
    const gtdStatus = (row.gtd_status ?? "").trim();
    const acpProvider = isAcp ? (row.acp_provider ?? "").trim() : "";

    const refs = parseTranscriptRefsJson(row.transcript_refs);
    const metaSig = JSON.stringify([
      displayTitle,
      nativeTitle,
      summary,
      projectPath,
      projectId,
      branch,
      gtdStatus,
      acpProvider,
      row.archived ? 1 : 0,
      panelArchived,
      row.updated_at_ms
    ]);

    const plugin = providerRegistry.get(row.provider);
    const searchHook = plugin?.hooks.search;
    let bodySig = "";
    let hookFiles: string[] = [];
    let jsonlPaths: string[] = [];
    let useFallbackHook = false;

    if (searchHook?.resolveFiles) {
      hookFiles = await searchHook.resolveFiles({
        sessionId: row.agent_session_id,
        homePath: homeFor(row.provider)
      });
    }

    if (hookFiles.length > 0) {
      bodySig = await statSignature(hookFiles);
    } else if (refs?.kind === "sqlite" && refs.dbPath) {
      bodySig = `sqlite:${refs.dbPath}:${row.updated_at_ms}:${row.message_count ?? ""}`;
    } else if (refs?.kind === "jsonl" && Array.isArray(refs.paths) && refs.paths.length > 0) {
      jsonlPaths = refs.paths;
      bodySig = await statSignature(jsonlPaths);
    } else if ((refs?.kind === "acp" || refs?.kind === "proxy") && refs.threadPath) {
      jsonlPaths = [refs.threadPath];
      bodySig = await statSignature(jsonlPaths);
    } else if (searchHook?.fallbackBody) {
      useFallbackHook = true;
      bodySig = `hook-fallback:${row.updated_at_ms}`;
    } else {
      bodySig = "meta-only";
    }

    const existing = existingSigs.get(docKey);
    if (existing && existing.metaSig === metaSig && existing.bodySig === bodySig) {
      skippedDocs++;
      return;
    }

    const cjkMeta = extractUniqueCjkBigrams(
      [displayTitle, nativeTitle, summary, branch].filter(Boolean).join("\n"),
      MAX_CJK_META_BIGRAMS
    );

    // Fast path: transcript body signature unchanged, only catalog metadata changed.
    // Skip file I/O, transcript parsing, CJK body extraction, and FTS5 body rewrites.
    if (existing && existing.bodySig === bodySig) {
      pendingMetaUpdates.push({
        docKey,
        provider: row.provider,
        acpProvider,
        title: displayTitle,
        nativeTitle,
        summary,
        projectPath,
        projectId,
        projectsText: "",
        branch,
        gtdStatus,
        scope: "",
        relMdPath: "",
        filename: "",
        linkedSessionKey: "",
        cjkMeta,
        updatedAtMs: Number(row.updated_at_ms) || 0,
        archived: row.archived ? 1 : 0,
        panelArchived,
        metaSig
      });
      return;
    }

    if (refs?.kind === "sqlite" && refs.dbPath && hookFiles.length === 0) {
      const dialect = refs.dialect === "alma" ? "alma" : "opencode";
      const mapKey = `${dialect}\0${refs.dbPath}`;
      const bucket = dirtySqliteByDb.get(mapKey) ?? { dialect, dbPath: refs.dbPath, entries: [] };
      bucket.entries.push({ row, docKey, metaSig, bodySig, panelArchived });
      dirtySqliteByDb.set(mapKey, bucket);
      return;
    }

    let body = "";
    let lastAssistantSnippet = "";
    let turnCount = 0;
    let createdAtMs = 0;

    if (hookFiles.length > 0 && searchHook?.extractFromFiles) {
      const extracted = await searchHook.extractFromFiles({
        files: hookFiles,
        maxBodyChars
      });
      body = extracted.body;
      lastAssistantSnippet = extracted.lastAssistantSnippet;
      turnCount = extracted.turnCount;
      createdAtMs = extracted.createdAtMs;
    } else if (jsonlPaths.length > 0) {
      // Incremental extraction: appends since the previous sync are the common
      // case for active sessions; the cache resumes from the last byte offset.
      const artifacts = await extractJsonlTurnArtifacts(
        jsonlPaths,
        plugin?.manifest.turnSchema,
        maxBodyChars
      );
      body = artifacts.body;
      lastAssistantSnippet = artifacts.lastAssistantSnippet;
      turnCount = artifacts.turnCount;
      createdAtMs = artifacts.createdAtMs;
      if (!body && searchHook?.fallbackBody) {
        body = (
          await searchHook.fallbackBody({
            sessionId: row.agent_session_id,
            homePath: homeFor(row.provider),
            maxBodyChars,
            cache: searchHookCache
          })
        ).slice(0, maxBodyChars);
      }
    } else if (useFallbackHook && searchHook?.fallbackBody) {
      body = (
        await searchHook.fallbackBody({
          sessionId: row.agent_session_id,
          homePath: homeFor(row.provider),
          maxBodyChars,
          cache: searchHookCache
        })
      ).slice(0, maxBodyChars);
    }

    const cjkBody = extractUniqueCjkBigrams(body, MAX_CJK_BODY_BIGRAMS);

    pendingUpserts.push({
      docType,
      docKey,
      provider: row.provider,
      acpProvider,
      itemId: row.agent_session_id,
      title: displayTitle,
      nativeTitle,
      summary,
      projectPath,
      projectId,
      projectsText: "",
      branch,
      gtdStatus,
      scope: "",
      relMdPath: "",
      filename: "",
      linkedSessionKey: "",
      body,
      bodyLen: body.length,
      cjkMeta,
      cjkBody,
      lastAssistantSnippet,
      turnCount,
      createdAtMs: createdAtMs || Number(row.updated_at_ms) || 0,
      updatedAtMs: Number(row.updated_at_ms) || 0,
      archived: row.archived ? 1 : 0,
      panelArchived,
      metaSig,
      bodySig
    });
  });

  // Batch extract dirty SQLite sessions (OpenCode & Alma)
  for (const { dialect, dbPath, entries } of dirtySqliteByDb.values()) {
    const ids = entries.map((e) => e.row.agent_session_id);
    const turnsMap: Map<string, SessionTurn[]> =
      dialect === "alma"
        ? await extractAlmaTurnsMap(dbPath, ids)
        : await extractOpenCodeTurnsMap(dbPath, ids);
    for (const { row, docKey, metaSig, bodySig, panelArchived } of entries) {
      const displayTitle = (row.user_title?.trim() || row.title || row.agent_session_id).trim();
      const rawNativeTitle = (row.title ?? "").trim();
      const nativeTitle = rawNativeTitle && rawNativeTitle !== displayTitle ? rawNativeTitle : "";
      const summary = (row.session_summary ?? "").trim();
      const branch = (row.branch ?? "").trim();
      const turns = turnsMap.get(row.agent_session_id) ?? [];
      const body = turnsToBodyText(turns, maxBodyChars);
      const lastAssistantSnippet = extractLastAssistantSnippet(turns);
      const createdAtMs = extractEarliestTurnTimestampMs(turns) || Number(row.updated_at_ms) || 0;
      const cjkMeta = extractUniqueCjkBigrams(
        [displayTitle, nativeTitle, summary, branch].filter(Boolean).join("\n"),
        MAX_CJK_META_BIGRAMS
      );
      const cjkBody = extractUniqueCjkBigrams(body, MAX_CJK_BODY_BIGRAMS);
      pendingUpserts.push({
        docType: "session",
        docKey,
        provider: row.provider,
        acpProvider: "",
        itemId: row.agent_session_id,
        title: displayTitle,
        nativeTitle,
        summary,
        projectPath: (row.project_path ?? "").trim(),
        projectId: (row.project_id ?? "").trim(),
        projectsText: "",
        branch,
        gtdStatus: (row.gtd_status ?? "").trim(),
        scope: "",
        relMdPath: "",
        filename: "",
        linkedSessionKey: "",
        body,
        bodyLen: body.length,
        cjkMeta,
        cjkBody,
        lastAssistantSnippet,
        turnCount: turns.length,
        createdAtMs,
        updatedAtMs: Number(row.updated_at_ms) || 0,
        archived: row.archived ? 1 : 0,
        panelArchived,
        metaSig,
        bodySig
      });
    }
  }

  // Process Notes
  await mapWithConcurrency(noteRows, CONCURRENCY, async (note) => {
    const docKey = `note:${note.note_id}`;
    const noteArchived = note.archived_at_ms != null ? 1 : 0;
    activeKeys.add(docKey);
    if (!noteArchived) {
      indexedNotes++;
    }

    const linkedKey =
      note.provider && note.agent_session_id ? `${note.provider}:${note.agent_session_id}` : "";
    const linkedSession = linkedKey ? sessionMetaByKey.get(linkedKey) : undefined;
    const resolvedProjectPath = (
      note.project_path?.trim() ||
      linkedSession?.projectPath ||
      note.primary_project?.trim() ||
      ""
    ).trim();
    const resolvedProjectId = linkedSession?.projectId ?? "";
    const extraProjects = parseStringListJson(note.projects_json) ?? [];
    const projectsText = [resolvedProjectPath, ...extraProjects].filter(Boolean).join("\n");

    const title = (note.title?.trim() || note.filename).trim();
    const summary = [
      note.content_preview?.trim(),
      note.next_action?.trim() ? `Next: ${note.next_action.trim()}` : "",
      note.decision?.trim() ? `Decision: ${note.decision.trim()}` : ""
    ]
      .filter(Boolean)
      .join(" · ");
    const gtdStatus = (note.gtd_status ?? "").trim();

    const absPath = path.join(options.panelHome, note.rel_md_path);
    const bodySig = await statSignature([absPath]);
    const metaSig = JSON.stringify([
      title,
      summary,
      resolvedProjectPath,
      resolvedProjectId,
      projectsText,
      gtdStatus,
      note.updated_at_ms,
      note.archived_at_ms ?? ""
    ]);

    const existing = existingSigs.get(docKey);
    if (existing && existing.metaSig === metaSig && existing.bodySig === bodySig) {
      skippedDocs++;
      return;
    }

    const cjkMeta = extractUniqueCjkBigrams(
      [title, summary, note.filename].filter(Boolean).join("\n"),
      MAX_CJK_META_BIGRAMS
    );

    if (existing && existing.bodySig === bodySig) {
      pendingMetaUpdates.push({
        docKey,
        provider: note.provider ?? "",
        acpProvider: "",
        title,
        summary,
        projectPath: resolvedProjectPath,
        projectId: resolvedProjectId,
        projectsText,
        branch: "",
        gtdStatus,
        scope: note.scope,
        relMdPath: note.rel_md_path,
        filename: note.filename,
        linkedSessionKey: linkedKey,
        cjkMeta,
        updatedAtMs: Number(note.updated_at_ms) || 0,
        archived: noteArchived,
        panelArchived: noteArchived,
        metaSig
      });
      return;
    }

    const body = await extractNoteBodyText(absPath, maxBodyChars);
    const cjkBody = extractUniqueCjkBigrams(body, MAX_CJK_BODY_BIGRAMS);

    pendingUpserts.push({
      docType: "note",
      docKey,
      provider: note.provider ?? "",
      acpProvider: "",
      itemId: note.note_id,
      title,
      summary,
      projectPath: resolvedProjectPath,
      projectId: resolvedProjectId,
      projectsText,
      branch: "",
      gtdStatus,
      scope: note.scope,
      relMdPath: note.rel_md_path,
      filename: note.filename,
      linkedSessionKey: linkedKey,
      body,
      bodyLen: body.length,
      cjkMeta,
      cjkBody,
      lastAssistantSnippet: "",
      turnCount: 0,
      createdAtMs: Number(note.created_at_ms) || Number(note.updated_at_ms) || 0,
      updatedAtMs: Number(note.updated_at_ms) || 0,
      archived: noteArchived,
      panelArchived: noteArchived,
      metaSig,
      bodySig
    });
  });

  // Delete stale docs no longer in catalog
  const staleKeys: string[] = [];
  for (const key of existingSigs.keys()) {
    if (!activeKeys.has(key)) {
      staleKeys.push(key);
    }
  }

  if (staleKeys.length > 0) {
    await deleteSearchDocsByKeys(options.indexDbPath, staleKeys);
  }
  if (pendingMetaUpdates.length > 0) {
    await updateSearchDocsMetaBatch(options.indexDbPath, pendingMetaUpdates);
  }
  if (pendingUpserts.length > 0) {
    await upsertSearchDocsBatch(options.indexDbPath, pendingUpserts);
  }

  const updatedDocs = pendingUpserts.length + pendingMetaUpdates.length;
  const mutatedCount = pendingUpserts.length + pendingMetaUpdates.length + staleKeys.length;
  await writeSearchIndexSyncMeta(options.indexDbPath, {
    lastSyncedAtMs: Date.now(),
    lastCatalogMtimeMs: catalogMtimeMs,
    mutatedCount
  });

  return {
    totalDocs: activeKeys.size,
    indexedSessions,
    indexedAcp,
    indexedNotes,
    updatedDocs,
    deletedDocs: staleKeys.length,
    skippedDocs,
    durationMs: Date.now() - startMs
  };
}

async function statMtimeSafe(filePath: string): Promise<number> {
  const mtimeOf = async (p: string): Promise<number> => {
    try {
      const st = await fs.stat(p);
      return Math.floor(st.mtimeMs);
    } catch {
      return 0;
    }
  };
  const [mainMs, walMs] = await Promise.all([mtimeOf(filePath), mtimeOf(`${filePath}-wal`)]);
  return Math.max(mainMs, walMs);
}

async function loadCatalogSessionsForIndex(catalogDbPath: string): Promise<CatalogSessionSyncRow[]> {
  try {
    return await runSqliteJsonRaw<CatalogSessionSyncRow>(
      catalogDbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.user_title, s.project_path, s.project_id,
              s.updated_at_ms, s.archived, s.hidden AS session_hidden, COALESCE(p.hidden, 0) AS project_hidden,
              s.branch, s.acp_provider, s.transcript_kind,
              s.transcript_refs, s.session_summary, s.message_count, g.status AS gtd_status
       FROM sessions s
       LEFT JOIN projects p ON p.project_id = s.project_id
       LEFT JOIN session_gtd g ON g.provider = s.provider AND g.agent_session_id = s.agent_session_id;`
    );
  } catch {
    return [];
  }
}

async function loadCatalogNotesForIndex(catalogDbPath: string): Promise<CatalogNoteSyncRow[]> {
  try {
    return await runSqliteJsonRaw<CatalogNoteSyncRow>(
      catalogDbPath,
      `SELECT n.note_id, n.scope, n.provider, n.agent_session_id, n.project_path,
              n.filename, n.rel_md_path, n.title, n.content_preview, n.created_at_ms, n.updated_at_ms,
              g.status AS gtd_status, w.next_action, w.decision, w.projects_json,
              w.primary_project, a.archived_at_ms
       FROM notes n
       LEFT JOIN note_gtd g ON g.note_id = n.note_id
       LEFT JOIN note_work w ON w.note_id = n.note_id
       LEFT JOIN note_archive a ON a.note_id = n.note_id;`
    );
  } catch {
    return [];
  }
}

async function loadExistingSignatures(indexDbPath: string): Promise<Map<string, ExistingDocSig>> {
  const rows = await querySearchSqlRaw<{ doc_key: string; meta_sig: string; body_sig: string }>(
    indexDbPath,
    "SELECT doc_key, meta_sig, body_sig FROM search_docs;"
  );
  const map = new Map<string, ExistingDocSig>();
  for (const row of rows) {
    map.set(row.doc_key, {
      metaSig: row.meta_sig || "",
      bodySig: row.body_sig || ""
    });
  }
  return map;
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}
