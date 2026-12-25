import * as path from "node:path";
import { parseStringListJson } from "../notes/work";
import { expandHome } from "../pathUtils";
import { providerRegistry } from "../providers/registry";
import { runSqliteJsonRaw } from "../sqlite";
import {
  deleteSearchDocsByKeys,
  ensureSearchIndexSchema,
  querySearchSqlRaw,
  upsertSearchDocsBatch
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
import type { SearchDocRowInput, SearchIndexSyncStats, SyncSearchIndexOptions } from "./types";

interface CatalogSessionSyncRow {
  provider: string;
  agent_session_id: string;
  title: string;
  user_title: string | null;
  project_path: string;
  project_id: string | null;
  updated_at_ms: number;
  archived: number;
  branch: string | null;
  acp_provider: string | null;
  transcript_kind: string | null;
  transcript_refs: string | null;
  session_summary: string | null;
  gtd_status: string | null;
  message_count: number | null;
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

  const [sessionRows, noteRows, existingSigs] = await Promise.all([
    loadCatalogSessionsForIndex(options.catalogDbPath),
    loadCatalogNotesForIndex(options.catalogDbPath),
    loadExistingSignatures(options.indexDbPath)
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
      entries: Array<{ row: CatalogSessionSyncRow; docKey: string; sig: string }>;
    }
  >();
  const searchHookCache = new Map<string, unknown>();

  // Process sessions & ACP chats with bounded concurrency
  await mapWithConcurrency(sessionRows, CONCURRENCY, async (row) => {
    const isAcp = row.provider === "chat";
    const docType = isAcp ? "acp" : "session";
    const docKey = `${docType}:${row.provider}:${row.agent_session_id}`;
    activeKeys.add(docKey);
    if (isAcp) indexedAcp++;
    else indexedSessions++;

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
      row.updated_at_ms
    ]);

    const plugin = providerRegistry.get(row.provider);
    const searchHook = plugin?.hooks.search;
    let fileSig = "";
    let hookFiles: string[] = [];
    let jsonlPaths: string[] = [];

    if (searchHook?.resolveFiles || searchHook?.fallbackBody) {
      hookFiles = searchHook.resolveFiles
        ? await searchHook.resolveFiles({
            sessionId: row.agent_session_id,
            homePath: homeFor(row.provider)
          })
        : [];
      fileSig =
        hookFiles.length > 0
          ? await statSignature(hookFiles)
          : `hook-fallback:${row.updated_at_ms}`;
    } else if (refs?.kind === "sqlite" && refs.dbPath) {
      fileSig = `sqlite:${refs.dbPath}:${row.updated_at_ms}:${row.message_count ?? ""}`;
    } else if (refs?.kind === "jsonl" && Array.isArray(refs.paths)) {
      jsonlPaths = refs.paths;
      fileSig = await statSignature(jsonlPaths);
    } else if ((refs?.kind === "acp" || refs?.kind === "proxy") && refs.threadPath) {
      jsonlPaths = [refs.threadPath];
      fileSig = await statSignature(jsonlPaths);
    } else {
      fileSig = "meta-only";
    }

    const fullSig = JSON.stringify([metaSig, fileSig]);
    if (existingSigs.get(docKey) === fullSig) {
      skippedDocs++;
      return;
    }

    if (refs?.kind === "sqlite" && refs.dbPath) {
      const dialect = refs.dialect === "alma" ? "alma" : "opencode";
      const mapKey = `${dialect}\0${refs.dbPath}`;
      const bucket = dirtySqliteByDb.get(mapKey) ?? { dialect, dbPath: refs.dbPath, entries: [] };
      bucket.entries.push({ row, docKey, sig: fullSig });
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
    } else if (hookFiles.length === 0 && searchHook?.fallbackBody) {
      body = (
        await searchHook.fallbackBody({
          sessionId: row.agent_session_id,
          homePath: homeFor(row.provider),
          maxBodyChars,
          cache: searchHookCache
        })
      ).slice(0, maxBodyChars);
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
    }

    const cjkBigrams = extractUniqueCjkBigrams(
      [displayTitle, nativeTitle, summary, branch, body].filter(Boolean).join("\n")
    );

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
      cjkBigrams,
      lastAssistantSnippet,
      turnCount,
      createdAtMs: createdAtMs || Number(row.updated_at_ms) || 0,
      updatedAtMs: Number(row.updated_at_ms) || 0,
      archived: row.archived ? 1 : 0,
      sourceSig: fullSig
    });
  });

  // Batch extract dirty SQLite sessions (OpenCode & Alma)
  for (const { dialect, dbPath, entries } of dirtySqliteByDb.values()) {
    const ids = entries.map((e) => e.row.agent_session_id);
    const turnsMap: Map<string, SessionTurn[]> =
      dialect === "alma"
        ? await extractAlmaTurnsMap(dbPath, ids)
        : await extractOpenCodeTurnsMap(dbPath, ids);
    for (const { row, docKey, sig } of entries) {
      const displayTitle = (row.user_title?.trim() || row.title || row.agent_session_id).trim();
      const rawNativeTitle = (row.title ?? "").trim();
      const nativeTitle = rawNativeTitle && rawNativeTitle !== displayTitle ? rawNativeTitle : "";
      const summary = (row.session_summary ?? "").trim();
      const branch = (row.branch ?? "").trim();
      const turns = turnsMap.get(row.agent_session_id) ?? [];
      const body = turnsToBodyText(turns, maxBodyChars);
      const lastAssistantSnippet = extractLastAssistantSnippet(turns);
      const createdAtMs = extractEarliestTurnTimestampMs(turns) || Number(row.updated_at_ms) || 0;
      const cjkBigrams = extractUniqueCjkBigrams(
        [displayTitle, nativeTitle, summary, branch, body].filter(Boolean).join("\n")
      );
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
        cjkBigrams,
        lastAssistantSnippet,
        turnCount: turns.length,
        createdAtMs,
        updatedAtMs: Number(row.updated_at_ms) || 0,
        archived: row.archived ? 1 : 0,
        sourceSig: sig
      });
    }
  }

  // Process Notes
  await mapWithConcurrency(noteRows, CONCURRENCY, async (note) => {
    const docKey = `note:${note.note_id}`;
    activeKeys.add(docKey);
    indexedNotes++;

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
    const fileSig = await statSignature([absPath]);
    const fullSig = JSON.stringify([
      title,
      summary,
      resolvedProjectPath,
      resolvedProjectId,
      projectsText,
      gtdStatus,
      note.updated_at_ms,
      note.archived_at_ms ?? "",
      fileSig
    ]);

    if (existingSigs.get(docKey) === fullSig) {
      skippedDocs++;
      return;
    }

    const body = await extractNoteBodyText(absPath, maxBodyChars);
    const cjkBigrams = extractUniqueCjkBigrams(
      [title, summary, note.filename, body].filter(Boolean).join("\n")
    );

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
      cjkBigrams,
      lastAssistantSnippet: "",
      turnCount: 0,
      createdAtMs: Number(note.created_at_ms) || Number(note.updated_at_ms) || 0,
      updatedAtMs: Number(note.updated_at_ms) || 0,
      archived: note.archived_at_ms != null ? 1 : 0,
      sourceSig: fullSig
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
  if (pendingUpserts.length > 0) {
    await upsertSearchDocsBatch(options.indexDbPath, pendingUpserts);
  }

  return {
    totalDocs: activeKeys.size,
    indexedSessions,
    indexedAcp,
    indexedNotes,
    updatedDocs: pendingUpserts.length,
    deletedDocs: staleKeys.length,
    skippedDocs,
    durationMs: Date.now() - startMs
  };
}

async function loadCatalogSessionsForIndex(catalogDbPath: string): Promise<CatalogSessionSyncRow[]> {
  try {
    return await runSqliteJsonRaw<CatalogSessionSyncRow>(
      catalogDbPath,
      `SELECT s.provider, s.agent_session_id, s.title, s.user_title, s.project_path, s.project_id,
              s.updated_at_ms, s.archived, s.branch, s.acp_provider, s.transcript_kind,
              s.transcript_refs, s.session_summary, s.message_count, g.status AS gtd_status
       FROM sessions s
       LEFT JOIN projects p ON p.project_id = s.project_id
       LEFT JOIN session_gtd g ON g.provider = s.provider AND g.agent_session_id = s.agent_session_id
       WHERE s.hidden = 0 AND COALESCE(p.hidden, 0) = 0;`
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

async function loadExistingSignatures(indexDbPath: string): Promise<Map<string, string>> {
  const rows = await querySearchSqlRaw<{ doc_key: string; source_sig: string }>(
    indexDbPath,
    "SELECT doc_key, source_sig FROM search_docs;"
  );
  const map = new Map<string, string>();
  for (const row of rows) {
    map.set(row.doc_key, row.source_sig || "");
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
