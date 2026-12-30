import * as fs from "node:fs/promises";
import { providerRegistry } from "@agent-resume/core";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DISPATCH_CHAT_ENV, registerDispatchTools } from "./dispatchTools.js";
import { registerRecallTools } from "./recallTools.js";
import {
  type AgentProvider,
  type CatalogArchiveScope,
  GTD_STATUSES,
  type GtdStatus,
  type NoteFrontmatter,
  type NoteOwner,
  type NoteRecord,
  NotesStore,
  TASK_KNOWLEDGE_BEGIN,
  TASK_KNOWLEDGE_END,
  absFromRelMdPath,
  archiveNoteDirectories,
  archiveNotes,
  archiveProjectInCatalog,
  archiveSessionsInCatalog,
  buildNoteDocument,
  clearNotesGtdByStatus,
  clearNotesGtdStatus,
  clearSessionGtdByStatus,
  clearSessionsGtdStatus,
  ensureExtensionCatalogSchema,
  ensureOwnerDir,
  ensureTaskKnowledgeRegion,
  expandHome,
  fileMtimeMs,
  entryIdForPeriod,
  findExistingCatalogSessionKeys,
  generatePeriodReport,
  getCatalogSessionDetail,
  getNoteById,
  getReportEntry,
  getNoteByRelPath,
  getNoteSubtree,
  getParentLink,
  getProjectById,
  isArchivableRelDir,
  isTaskFrontmatter,
  legacyDesktopDbPath,
  listAllNoteDirectories,
  listAllNotes,
  listChildLinks,
  listLibraryNotes,
  listProjectNotes,
  listProjectPathVariants,
  listProjects,
  listReportEntriesInRange,
  listSessionNotes,
  listTasks,
  normalizeNoteFilename,
  normalizeProjectPath,
  normalizeRelDir,
  normalizeReportFormatConfig,
  normalizeTaskDocument,
  ownerRelDirWithSubPath,
  parseNoteDocument,
  queryCatalogSessions,
  queryUnifiedSearch,
  readNoteFile,
  readSearchIndexMeta,
  rangeForPeriod,
  reportLevelForPeriod,
  readSessionTranscriptSlice,
  reconcileNotesIndex,
  resetSearchIndexSchemaCache,
  resolveIndexedProjectId,
  runSqliteReadOnlyJson,
  SEARCH_SCHEMA_VERSION,
  setNotesGtdStatus,
  writeGeneratedExternalPlugin,
  setProjectAliasById,
  setProjectPinnedInCatalog,
  setSessionSummaryInCatalog,
  setSessionsGtdStatus,
  setUserTitleInCatalog,
  clearUserTitleInCatalog,
  syncAgentSessions,
  syncSearchIndex,
  unarchiveNoteDirectories,
  unarchiveNotesWithAncestors,
  unarchiveProjectInCatalog,
  unarchiveSessionsInCatalog,
  type SearchProjectScopeInput,
  type UnifiedSearchHit
} from "@agent-resume/core";
import { z } from "zod";
import type { McpResolvedPaths } from "./config.js";

export const MCP_SERVER_NAME = "agent-resume";
export const MCP_SERVER_VERSION = "0.1.0";

const GTD_FILTER_VALUES = [...GTD_STATUSES, "untagged", "any-tagged"] as const;
const ARCHIVE_SCOPE_VALUES = ["active", "archived", "all"] as const satisfies readonly CatalogArchiveScope[];

const ProviderIdSchema = z
  .string()
  .min(1)
  .transform((value) => value as AgentProvider)
  .describe(
    `Agent provider id (built-in or approved plugin; e.g. ${providerRegistry.ids().slice(0, 4).join(", ")}, chat, or an external plugin id).`
  );

const SessionTargetSchema = z.object({
  provider: ProviderIdSchema,
  sessionId: z.string().min(1).describe("Agent session ID.")
});

function collectSessionTargets(input: {
  provider?: AgentProvider;
  sessionId?: string;
  sessions?: Array<{ provider: AgentProvider; sessionId: string }>;
}): { keys: Array<{ provider: AgentProvider; id: string }>; error?: string } {
  const raw: Array<{ provider: AgentProvider; id: string }> = [];
  const hasProvider = input.provider !== undefined;
  const trimmedSessionId = input.sessionId?.trim();
  const hasSessionId = Boolean(trimmedSessionId);
  if (hasProvider !== hasSessionId) {
    return {
      keys: [],
      error: "Both provider and non-empty sessionId are required when specifying a single session."
    };
  }
  if (hasProvider && trimmedSessionId) {
    raw.push({ provider: input.provider!, id: trimmedSessionId });
  }
  for (const item of input.sessions ?? []) {
    const id = item.sessionId.trim();
    if (!id) {
      return { keys: [], error: "Each entry in sessions must include a non-empty sessionId." };
    }
    raw.push({ provider: item.provider, id });
  }
  const deduped = new Map<string, { provider: AgentProvider; id: string }>();
  for (const item of raw) {
    deduped.set(`${item.provider}:${item.id}`, item);
  }
  const keys = [...deduped.values()];
  if (keys.length === 0) {
    return {
      keys: [],
      error: "Provide either { provider, sessionId } or a non-empty sessions array."
    };
  }
  if (keys.length > 200) {
    return {
      keys: [],
      error: "At most 200 sessions can be updated in a single call."
    };
  }
  return { keys };
}

function resolveProjectTargetInput(input: { projectId?: string; projectPath?: string }): string | undefined {
  const id = input.projectId?.trim();
  if (id) {
    return id;
  }
  const dir = input.projectPath?.trim();
  return dir || undefined;
}

async function syncSearchIndexIfPresent(paths: McpResolvedPaths): Promise<void> {
  if (!(await fileExists(paths.searchIndexDbPath))) {
    return;
  }
  await syncSearchIndex({
    catalogDbPath: paths.catalogDbPath,
    indexDbPath: paths.searchIndexDbPath,
    panelHome: paths.panelHome,
    homes: paths.pluginSettings.homes
  });
}

const MCP_SEARCH_MAX_BYTES = 7_800;
const MCP_TITLE_MAX_CHARS = 240;
const MCP_SUMMARY_MAX_CHARS = 180;
const MCP_LAST_ASSISTANT_MAX_CHARS = 220;
const MCP_SNIPPET_DEFAULT_CHARS = 140;
const MCP_GET_SESSION_DEFAULT_MAX_CHARS = 5_500;

type McpCompactSearchHit = Omit<UnifiedSearchHit, "docKey" | "updatedAt" | "createdAt">;

function truncateInline(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(20, maxChars - 1)).trimEnd()}…`;
}

function compactSearchHitForMcp(hit: UnifiedSearchHit, tight = false): McpCompactSearchHit {
  const titleCap = tight ? 160 : MCP_TITLE_MAX_CHARS;
  const summaryCap = tight ? 110 : MCP_SUMMARY_MAX_CHARS;
  const lastCap = tight ? 130 : MCP_LAST_ASSISTANT_MAX_CHARS;
  const snippetCap = tight ? 120 : 160;

  const title = truncateInline(hit.title, titleCap);
  const nativeTitle = hit.nativeTitle ? truncateInline(hit.nativeTitle, titleCap) : undefined;
  const summary = hit.summary ? truncateInline(hit.summary, summaryCap) : undefined;
  const lastAssistantSnippet = hit.lastAssistantSnippet
    ? truncateInline(hit.lastAssistantSnippet, lastCap)
    : undefined;

  let snippets = hit.snippets?.length
    ? (tight ? hit.snippets.slice(0, 1) : hit.snippets).map((s) => truncateInline(s, snippetCap))
    : undefined;
  if (snippets && snippets.length === 0) {
    snippets = undefined;
  }

  const hasSnippetsArray = Boolean(snippets && snippets.length > 0);
  let snippet = hit.snippet;
  if (hasSnippetsArray) {
    snippet = undefined;
  } else if (snippet && summary) {
    const sn = truncateInline(snippet, summaryCap);
    if (summary.startsWith(sn.slice(0, Math.min(48, sn.length)))) {
      snippet = undefined;
    } else {
      snippet = sn;
    }
  } else if (snippet) {
    snippet = truncateInline(snippet, summaryCap);
  }

  const { docKey: _docKey, updatedAt: _updatedAt, createdAt: _createdAt, ...rest } = hit;
  const out: McpCompactSearchHit = {
    ...rest,
    title,
    ...(nativeTitle ? { nativeTitle } : { nativeTitle: undefined }),
    ...(summary ? { summary } : { summary: undefined }),
    ...(snippet ? { snippet } : { snippet: undefined }),
    ...(snippets ? { snippets } : { snippets: undefined }),
    ...(lastAssistantSnippet ? { lastAssistantSnippet } : { lastAssistantSnippet: undefined })
  };
  if (out.nativeTitle === undefined) delete out.nativeTitle;
  if (out.summary === undefined) delete out.summary;
  if (out.snippet === undefined) delete out.snippet;
  if (out.snippets === undefined) delete out.snippets;
  if (out.lastAssistantSnippet === undefined) delete out.lastAssistantSnippet;
  return out;
}

function fitMergedSearchBudget(
  rawItems: UnifiedSearchHit[],
  meta: {
    total: number;
    hasMore: boolean;
    offset: number;
    indexedCounts: { sessions: number; acp: number; notes: number };
    queryTimeMs: number;
    lastSyncedAt?: string;
  },
  maxBytes = MCP_SEARCH_MAX_BYTES
) {
  const build = (items: McpCompactSearchHit[], truncatedByBudget = false) => {
    const hasMore =
      items.length > 0 &&
      (truncatedByBudget || (meta.hasMore && meta.offset + items.length < meta.total));
    return {
      mode: "merged" as const,
      items,
      total: meta.total,
      hasMore,
      ...(hasMore ? { nextOffset: meta.offset + items.length } : {}),
      ...(truncatedByBudget ? { truncatedByBudget: true } : {}),
      indexedCounts: meta.indexedCounts,
      queryTimeMs: meta.queryTimeMs,
      ...(meta.lastSyncedAt ? { lastSyncedAt: meta.lastSyncedAt } : {})
    };
  };

  let payload = build(rawItems.map((h) => compactSearchHitForMcp(h, false)));
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= maxBytes) {
    return payload;
  }

  const tightItems = rawItems.map((h) => compactSearchHitForMcp(h, true));
  payload = build(tightItems);
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= maxBytes) {
    return payload;
  }

  const trimmed = [...tightItems];
  while (trimmed.length > 1) {
    trimmed.pop();
    const candidate = build(trimmed, true);
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes) {
      return candidate;
    }
  }
  const stillOverBudget =
    trimmed.length > 0 && Buffer.byteLength(JSON.stringify(build(trimmed, false)), "utf8") > maxBytes;
  return build(trimmed, trimmed.length < rawItems.length || stillOverBudget);
}

function fitColumnsSearchBudget(
  result: {
    sessions: { items: UnifiedSearchHit[]; total: number; hasMore: boolean };
    acp: { items: UnifiedSearchHit[]; total: number; hasMore: boolean };
    notes: { items: UnifiedSearchHit[]; total: number; hasMore: boolean };
    indexedCounts: { sessions: number; acp: number; notes: number };
    queryTimeMs: number;
  },
  offsets: { sessions: number; acp: number; notes: number },
  syncedAt: string | undefined,
  maxBytes = MCP_SEARCH_MAX_BYTES
) {
  type CompactCol = {
    items: McpCompactSearchHit[];
    total: number;
    hasMore: boolean;
    nextOffset?: number;
  };
  const withNextOffset = (col: CompactCol, offset: number): CompactCol => ({
    items: col.items,
    total: col.total,
    hasMore: col.hasMore,
    ...(col.hasMore ? { nextOffset: offset + col.items.length } : {})
  });
  const build = (
    cols: {
      sessions: CompactCol;
      acp: CompactCol;
      notes: CompactCol;
    },
    truncatedByBudget = false
  ) => ({
    sessions: withNextOffset(cols.sessions, offsets.sessions),
    acp: withNextOffset(cols.acp, offsets.acp),
    notes: withNextOffset(cols.notes, offsets.notes),
    ...(truncatedByBudget ? { truncatedByBudget: true } : {}),
    indexedCounts: result.indexedCounts,
    queryTimeMs: result.queryTimeMs,
    ...(syncedAt ? { lastSyncedAt: syncedAt } : {})
  });

  const makeCols = (tight: boolean) => ({
    sessions: { ...result.sessions, items: result.sessions.items.map((h) => compactSearchHitForMcp(h, tight)) },
    acp: { ...result.acp, items: result.acp.items.map((h) => compactSearchHitForMcp(h, tight)) },
    notes: { ...result.notes, items: result.notes.items.map((h) => compactSearchHitForMcp(h, tight)) }
  });

  let payload = build(makeCols(false));
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= maxBytes) {
    return payload;
  }

  const cols = makeCols(true);
  payload = build(cols);
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") <= maxBytes) {
    return payload;
  }

  let truncated = false;
  while (cols.sessions.items.length + cols.acp.items.length + cols.notes.items.length > 1) {
    const target = [cols.sessions, cols.acp, cols.notes].sort(
      (a, b) => b.items.length - a.items.length
    )[0];
    if (target.items.length <= 0) break;
    target.items.pop();
    target.hasMore = true;
    truncated = true;
    const candidate = build(cols, truncated);
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes) {
      return candidate;
    }
  }
  const stillOverBudget = Buffer.byteLength(JSON.stringify(build(cols, truncated)), "utf8") > maxBytes;
  return build(cols, truncated || stillOverBudget);
}

function jsonToolResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload)
      }
    ]
  };
}

const CATALOG_SYNC_TTL_MS = 60_000;
const CATALOG_MTIME_AVOID_MS = 30_000;
const SEARCH_SYNC_TTL_MS = 30_000;
const RELATIVE_TIME_RE = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d|w)$/i;

function parseTimeFilterMs(
  raw: string | undefined,
  nowMs = Date.now()
): { ms?: number; error?: string } {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return {};
  }
  const rel = RELATIVE_TIME_RE.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const unitMs =
      unit === "m" || unit === "min"
        ? 60_000
        : unit === "h" || unit === "hr"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 7 * 86_400_000;
    return { ms: Math.floor(nowMs - amount * unitMs) };
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0) {
      return { ms: num > 1e12 ? Math.floor(num) : Math.floor(num * 1000) };
    }
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed) && parsed > 0) {
    return { ms: Math.floor(parsed) };
  }
  return {
    error: `Invalid time filter '${raw}'. Use relative duration (e.g. '24h', '7d', '30m') or ISO-8601 date/timestamp.`
  };
}

async function fileMtimeMsSafe(filePath: string): Promise<number> {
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

function errorToolResult(message: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: message
      }
    ]
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function collectNoteIdTargets(input: {
  noteId?: string;
  noteIds?: string[];
}): { ids: string[]; error?: string } {
  const raw: string[] = [];
  if (input.noteId !== undefined) {
    const trimmed = input.noteId.trim();
    if (!trimmed) {
      return { ids: [], error: "noteId must be non-empty when provided." };
    }
    raw.push(trimmed);
  }
  for (const id of input.noteIds ?? []) {
    const trimmed = id.trim();
    if (!trimmed) {
      return { ids: [], error: "Each entry in noteIds must be non-empty." };
    }
    raw.push(trimmed);
  }
  const ids = [...new Set(raw)];
  if (ids.length === 0) {
    return { ids: [], error: "Provide either noteId or a non-empty noteIds array." };
  }
  if (ids.length > 200) {
    return { ids: [], error: "At most 200 notes can be updated in a single call." };
  }
  return { ids };
}

function resolveNoteDirectoryInput(input: {
  relDir?: string;
  scope?: "library" | "project" | "session";
  projectPath?: string;
  provider?: AgentProvider;
  sessionId?: string;
  subPath?: string;
}): { relDir?: string; owner?: NoteOwner; subPath?: string; error?: string } {
  if (input.relDir?.trim()) {
    try {
      return { relDir: normalizeRelDir(input.relDir.trim()) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!input.scope) {
    return { error: "Provide relDir or scope (library, project, session)." };
  }
  let owner: NoteOwner;
  if (input.scope === "library") {
    owner = { scope: "library" };
  } else if (input.scope === "project") {
    if (!input.projectPath?.trim()) {
      return { error: "projectPath is required when scope='project'." };
    }
    owner = { scope: "project", projectPath: input.projectPath.trim() };
  } else {
    if (!input.provider || !input.sessionId?.trim()) {
      return { error: "provider and sessionId are required when scope='session'." };
    }
    owner = {
      scope: "session",
      provider: input.provider,
      sessionId: input.sessionId.trim(),
      projectPath: input.projectPath?.trim() || undefined
    };
  }
  try {
    return {
      relDir: ownerRelDirWithSubPath(owner, input.subPath),
      owner,
      subPath: input.subPath?.trim() || undefined
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function filterNoteRecords(
  notes: NoteRecord[],
  options: {
    gtdStatus?: GtdStatus | "untagged" | "any-tagged";
    includeArchived?: boolean;
    archiveScope?: CatalogArchiveScope;
    relDir?: string;
    createdSinceMs?: number;
    createdUntilMs?: number;
    updatedSinceMs?: number;
    updatedUntilMs?: number;
    sortBy?: "updatedAt" | "createdAt";
    limit?: number;
  }
): NoteRecord[] {
  let filtered = notes;
  const effectiveScope: CatalogArchiveScope =
    options.archiveScope ?? (options.includeArchived ? "all" : "active");
  if (effectiveScope === "active") {
    filtered = filtered.filter((n) => n.archivedAtMs === undefined);
  } else if (effectiveScope === "archived") {
    filtered = filtered.filter((n) => n.archivedAtMs !== undefined);
  }
  if (options.relDir) {
    const cleanDir = normalizeRelDir(options.relDir);
    filtered = filtered.filter(
      (n) => n.relDir === cleanDir || n.relDir.startsWith(`${cleanDir}/`)
    );
  }
  if (options.gtdStatus === "untagged") {
    filtered = filtered.filter((n) => !n.gtdStatus);
  } else if (options.gtdStatus === "any-tagged") {
    filtered = filtered.filter((n) => Boolean(n.gtdStatus));
  } else if (options.gtdStatus) {
    filtered = filtered.filter((n) => n.gtdStatus === options.gtdStatus);
  }
  if (options.createdSinceMs !== undefined) {
    filtered = filtered.filter((n) => n.createdAtMs >= options.createdSinceMs!);
  }
  if (options.createdUntilMs !== undefined) {
    filtered = filtered.filter((n) => n.createdAtMs <= options.createdUntilMs!);
  }
  if (options.updatedSinceMs !== undefined) {
    filtered = filtered.filter((n) => n.updatedAtMs >= options.updatedSinceMs!);
  }
  if (options.updatedUntilMs !== undefined) {
    filtered = filtered.filter((n) => n.updatedAtMs <= options.updatedUntilMs!);
  }
  const sortKey = options.sortBy ?? "updatedAt";
  filtered = [...filtered].sort((a, b) =>
    sortKey === "createdAt"
      ? b.createdAtMs - a.createdAtMs || b.updatedAtMs - a.updatedAtMs
      : b.updatedAtMs - a.updatedAtMs || b.createdAtMs - a.createdAtMs
  );
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  return filtered.slice(0, limit);
}

function withAbsPath(panelHome: string, note: NoteRecord) {
  return {
    ...note,
    absPath: absFromRelMdPath(panelHome, note.relMdPath),
    createdAtIso: new Date(note.createdAtMs).toISOString(),
    updatedAtIso: new Date(note.updatedAtMs).toISOString()
  };
}

function applyTaskKnowledgeBody(
  existingBody: string,
  content: string,
  mode: "replace" | "append"
): string {
  const ensured = ensureTaskKnowledgeRegion(existingBody);
  const beginIdx = ensured.indexOf(TASK_KNOWLEDGE_BEGIN);
  const endIdx = ensured.indexOf(TASK_KNOWLEDGE_END);
  if (beginIdx < 0 || endIdx <= beginIdx) {
    return mode === "replace"
      ? content
      : existingBody.trim()
        ? `${existingBody.trimEnd()}\n\n${content}`
        : content;
  }
  const before = ensured.slice(0, beginIdx + TASK_KNOWLEDGE_BEGIN.length);
  const inner = ensured.slice(beginIdx + TASK_KNOWLEDGE_BEGIN.length, endIdx).trim();
  const after = ensured.slice(endIdx);
  const trimmedContent = content.trim();
  const nextInner =
    mode === "replace"
      ? trimmedContent
      : inner
        ? `${inner}\n\n${trimmedContent}`
        : trimmedContent;
  return nextInner ? `${before}\n\n${nextInner}\n\n${after}` : `${before}\n\n${after}`;
}

function applyBodyPatches(
  body: string,
  edits: Array<{ oldText: string; newText: string; replaceAll?: boolean }>
): { body?: string; error?: string } {
  let current = body;
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i];
    if (!edit.oldText) {
      return { error: `Patch edit #${i + 1} failed: oldText must be non-empty.` };
    }
    const occurrences = current.split(edit.oldText).length - 1;
    if (occurrences === 0) {
      return { error: `Patch edit #${i + 1} failed: oldText not found in note body.` };
    }
    if (occurrences > 1 && !edit.replaceAll) {
      return {
        error: `Patch edit #${i + 1} matched ${occurrences} occurrences; provide more surrounding context or set replaceAll=true.`
      };
    }
    current = edit.replaceAll
      ? current.split(edit.oldText).join(edit.newText)
      : current.replace(edit.oldText, () => edit.newText);
  }
  return { body: current };
}

export function createAgentResumeMcpServer(paths: McpResolvedPaths): McpServer {
  const server = new McpServer({
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION
  });

  const dispatchChatId = process.env[DISPATCH_CHAT_ENV]?.trim();
  if (dispatchChatId) {
    registerDispatchTools(server, { panelHome: paths.panelHome, chatId: dispatchChatId });
    registerRecallTools(server, { panelHome: paths.panelHome, chatId: dispatchChatId });
  }

  let lastCatalogSyncMs = 0;
  let lastSearchSyncMs = 0;
  let lastIndexedCatalogMtimeMs = 0;
  let lastSyncedAtIso: string | undefined;
  let persistedFreshnessLoaded = false;
  let activeFreshSync: Promise<void> | undefined;
  let notesStorePromise: Promise<NotesStore> | undefined;

  async function hydratePersistedSyncFreshness(catalogMtime: number, hasSearchIndex: boolean): Promise<void> {
    if (persistedFreshnessLoaded) {
      return;
    }
    persistedFreshnessLoaded = true;
    if (hasSearchIndex) {
      const meta = await readSearchIndexMeta(paths.searchIndexDbPath);
      if (meta.schemaVersion === SEARCH_SCHEMA_VERSION && meta.lastSyncedAtMs) {
        lastSearchSyncMs = Math.max(lastSearchSyncMs, meta.lastSyncedAtMs);
        lastIndexedCatalogMtimeMs = Math.max(
          lastIndexedCatalogMtimeMs,
          meta.lastCatalogMtimeMs ?? meta.lastSyncedAtMs
        );
        if (!lastSyncedAtIso) {
          lastSyncedAtIso = new Date(lastSearchSyncMs).toISOString();
        }
      }
    }
    if (catalogMtime > 0) {
      try {
        const rows = await runSqliteReadOnlyJson<{ ms?: number | null }>(
          paths.catalogDbPath,
          "SELECT MAX(last_sync_at_ms) AS ms FROM sync_state WHERE provider != 'catalog';"
        );
        const syncedMs = Number(rows[0]?.ms);
        if (Number.isFinite(syncedMs) && syncedMs > 0) {
          lastCatalogSyncMs = Math.max(lastCatalogSyncMs, Math.floor(syncedMs));
        }
      } catch {
        // ignore if sync_state table does not exist yet
      }
    }
  }

  async function getNotesStore(): Promise<NotesStore> {
    if (!notesStorePromise) {
      notesStorePromise = (async () => {
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        const store = new NotesStore(paths.catalogDbPath, paths.panelHome);
        await store.initialize();
        return store;
      })().catch((error) => {
        notesStorePromise = undefined;
        throw error;
      });
    }
    return notesStorePromise;
  }

  async function syncSearchIndexAfterWrite(): Promise<void> {
    if (!(await fileExists(paths.searchIndexDbPath))) {
      return;
    }
    await syncSearchIndexIfPresent(paths);
    lastSearchSyncMs = Date.now();
    lastIndexedCatalogMtimeMs = await fileMtimeMsSafe(paths.catalogDbPath);
    lastSyncedAtIso = new Date(lastSearchSyncMs).toISOString();
  }

  async function resolveNoteDestination(input: {
    relDir?: string;
    scope?: "library" | "project" | "session";
    projectId?: string;
    projectPath?: string;
    provider?: AgentProvider;
    sessionId?: string;
    subPath?: string;
  }): Promise<{ relDir?: string; owner?: NoteOwner; subPath?: string; error?: string }> {
    let projectPath = input.projectPath?.trim() || undefined;
    let scope = input.scope;
    const trimmedProjectId = input.projectId?.trim();
    if (trimmedProjectId && !projectPath) {
      if (!(await fileExists(paths.catalogDbPath))) {
        return {
          error: `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        };
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);
      const project = await getProjectById(paths.catalogDbPath, trimmedProjectId);
      if (!project) {
        return { error: `Indexed project not found for projectId '${trimmedProjectId}'.` };
      }
      let resolvedLocalPath = project.localPath?.trim() || undefined;
      if (!resolvedLocalPath) {
        const variants = await listProjectPathVariants(paths.catalogDbPath, project.projectId);
        resolvedLocalPath = variants[0]?.absolutePath?.trim() || undefined;
      }
      if (!resolvedLocalPath) {
        return { error: `Indexed project '${project.projectId}' has no localPath on this machine.` };
      }
      projectPath = resolvedLocalPath;
      if (!input.relDir?.trim() && !scope) {
        scope = "project";
      }
    }
    return resolveNoteDirectoryInput({
      relDir: input.relDir,
      scope,
      projectPath,
      provider: input.provider,
      sessionId: input.sessionId,
      subPath: input.subPath
    });
  }

  async function ensureFreshSearchIndex(forceRefresh = false): Promise<string | undefined> {
    const startSync = (mode: {
      force: boolean;
      needCatalog: boolean;
      needSearch: boolean;
    }): Promise<void> =>
      Promise.resolve().then(async () => {
        let catalogSynced = false;
        const doCatalog = mode.force ? Boolean(paths.catalogSyncOptions) : mode.needCatalog;
        // Refresh catalog from native agent homes when configured (skip if VS Code recently wrote catalog.db)
        if (paths.catalogSyncOptions && doCatalog) {
          try {
            await ensureExtensionCatalogSchema(paths.catalogDbPath);
            await syncAgentSessions({
              ...paths.catalogSyncOptions,
              dbPath: paths.catalogDbPath,
              panelHome: paths.panelHome,
              stalePolicy: "off"
            });
            lastCatalogSyncMs = Date.now();
            catalogSynced = true;
          } catch {
            // Keep serving existing catalog data if a provider directory is unavailable
          }
        }

        const missingIndexNow = !(await fileExists(paths.searchIndexDbPath));
        const catalogMtimeNow = await fileMtimeMsSafe(paths.catalogDbPath);
        const hasCatalogNow = catalogSynced || catalogMtimeNow !== 0;
        const doSearch = hasCatalogNow && (mode.force || mode.needSearch || catalogSynced || missingIndexNow);
        if (doSearch) {
          if (missingIndexNow) {
            resetSearchIndexSchemaCache(paths.searchIndexDbPath);
          }
          await ensureExtensionCatalogSchema(paths.catalogDbPath);
          await syncSearchIndex({
            catalogDbPath: paths.catalogDbPath,
            indexDbPath: paths.searchIndexDbPath,
            panelHome: paths.panelHome,
            homes: paths.pluginSettings.homes
          });
          lastSearchSyncMs = Date.now();
          lastIndexedCatalogMtimeMs = catalogMtimeNow || (await fileMtimeMsSafe(paths.catalogDbPath));
          lastSyncedAtIso = new Date(lastSearchSyncMs).toISOString();
        }
      });

    const now = Date.now();
    const catalogMtime = await fileMtimeMsSafe(paths.catalogDbPath);
    const hasSearchIndex = catalogMtime !== 0 && (await fileExists(paths.searchIndexDbPath));
    await hydratePersistedSyncFreshness(catalogMtime, hasSearchIndex);

    const catalogNewerThanIndex =
      catalogMtime > 0 && catalogMtime > Math.max(lastIndexedCatalogMtimeMs, lastSearchSyncMs);
    const needCatalog =
      !!paths.catalogSyncOptions &&
      (forceRefresh ||
        catalogMtime === 0 ||
        (now - lastCatalogSyncMs > CATALOG_SYNC_TTL_MS && now - catalogMtime > CATALOG_MTIME_AVOID_MS));
    const needSearch =
      catalogMtime !== 0 &&
      (forceRefresh ||
        !hasSearchIndex ||
        now - lastSearchSyncMs > SEARCH_SYNC_TTL_MS ||
        catalogNewerThanIndex);

    if (!needCatalog && !needSearch) {
      return lastSyncedAtIso;
    }

    // Wait inline only when:
    // - explicit forceRefresh
    // - no usable current-schema search index exists yet (cold DB or schema upgrade)
    // - catalog.db was modified after the search index's recorded catalog watermark
    //   (inline sync of search_index only, without blocking on full provider scan if
    //    catalog itself is already fresh enough)
    const mustBlockInline =
      forceRefresh || lastSyncedAtIso === undefined || !hasSearchIndex || catalogNewerThanIndex;
    if (mustBlockInline) {
      const inlineNeedCatalog =
        forceRefresh || lastSyncedAtIso === undefined || !hasSearchIndex ? needCatalog : false;
      if (activeFreshSync) {
        await activeFreshSync;
        if (
          !forceRefresh &&
          lastSyncedAtIso !== undefined &&
          (await fileExists(paths.searchIndexDbPath)) &&
          catalogMtime <= Math.max(lastIndexedCatalogMtimeMs, lastSearchSyncMs)
        ) {
          return lastSyncedAtIso;
        }
        const followUp: Promise<void> | undefined = activeFreshSync;
        if (followUp) {
          await followUp;
          return lastSyncedAtIso;
        }
      }
      let task: Promise<void> | undefined;
      task = startSync({ force: forceRefresh, needCatalog: inlineNeedCatalog, needSearch }).finally(() => {
        if (activeFreshSync === task) {
          activeFreshSync = undefined;
        }
      });
      activeFreshSync = task;
      await task;
      return lastSyncedAtIso;
    }

    if (!activeFreshSync) {
      // Background path has no caller awaiting it: catch rejections so a transient
      // DB/IO error can never become an unhandledRejection that crashes MCP.
      let task: Promise<void> | undefined;
      task = startSync({ force: false, needCatalog, needSearch })
        .catch((error) => {
          console.error(
            "[agent-resume-mcp] background index sync failed:",
            error instanceof Error ? error.message : String(error)
          );
        })
        .finally(() => {
          if (activeFreshSync === task) {
            activeFreshSync = undefined;
          }
        });
      activeFreshSync = task;
    }
    return lastSyncedAtIso;
  }

  async function resolveSearchProjectScope(
    rawProjectPath?: string
  ): Promise<SearchProjectScopeInput | undefined> {
    const trimmed = rawProjectPath?.trim();
    if (!trimmed) {
      return undefined;
    }
    try {
      const resolvedId = await resolveIndexedProjectId(paths.catalogDbPath, trimmed);
      if (resolvedId) {
        const variants = await listProjectPathVariants(paths.catalogDbPath, resolvedId);
        return {
          projectPath: trimmed,
          projectId: resolvedId,
          candidatePaths: variants.map((v) => v.absolutePath)
        };
      }
    } catch {
      // Fall back to raw path scope
    }
    return { projectPath: trimmed };
  }

  server.registerTool(
    "search_agent_resume",
    {
      title: "Search Notes & Agent Sessions",
      description:
        "Search the user's local coding-agent history (Claude, Codex, Antigravity, Pi, Alma, OpenCode, ACP chats) and Markdown notes/tasks. USE THIS FIRST whenever the user asks to recall past work ('我记得...', '之前/本周做过...', 'A做了没有', '什么时候改的/提交的', '哪个项目/分支', '最近跑了哪些任务'), locate which project/branch/session handled a topic, or check task conclusions — before scanning the filesystem. Pass 2-6 synonym/alias variants in `queries` for fuzzy topics. Returns compact leads (projectPath, branch, updatedAtIso, snippets, lastAssistantSnippet) so you can follow up with get_session or local git/code tools. Snippets are truncated leads only: before quoting, answering, or relying on a conclusion from an earlier session, call get_session with its provider and sessionId and read the original transcript.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Search keywords (empty returns most recently updated items)."),
        queries: z
          .array(z.string().min(1))
          .max(6)
          .optional()
          .describe(
            "Optional 2-6 synonym/alias keyword variants (e.g. ['导出', 'excel', 'xlsx', 'export']) fused via RRF for higher recall on fuzzy topics."
          ),
        types: z
          .array(z.enum(["session", "acp", "note"]))
          .optional()
          .describe("Document columns to search. Defaults to all: ['session', 'acp', 'note']."),
        providers: z
          .array(ProviderIdSchema)
          .optional()
          .describe("Optional agent provider filter (e.g. ['claude', 'codex', 'agy'])."),
        projectPath: z
          .string()
          .optional()
          .describe("Optional project directory path or logical projectId (automatically resolves aliases/worktrees)."),
        gtdStatus: z
          .enum(GTD_FILTER_VALUES)
          .optional()
          .describe("Optional GTD status filter (e.g. inbox, next, waiting, done, untagged, any-tagged)."),
        since: z
          .string()
          .optional()
          .describe("Filter items updated at or after this time (e.g. '24h', '7d', '2026-12-01', or ISO-8601)."),
        until: z
          .string()
          .optional()
          .describe("Filter items updated at or before this time (relative duration or ISO-8601)."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe(
            "Archive filter: omitted hides panel-archived items (default), 'active' excludes both panel-archived and provider-native archived items, 'archived' returns panel-archived or native-archived items, 'all' returns everything."
          ),
        mode: z
          .enum(["merged", "columns"])
          .optional()
          .describe("Result layout: 'merged' (default, single relevance-ranked Top-K list capped under 8KB) or 'columns' (split by sessions/acp/notes)."),
        snippetChars: z
          .number()
          .int()
          .min(80)
          .max(800)
          .optional()
          .describe("Max characters per context snippet (default 140)."),
        maxSnippets: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Max non-overlapping context snippets per body hit (default 2)."),
        refresh: z
          .boolean()
          .optional()
          .describe("Force incremental catalog & search index sync before querying (default false; auto-syncs on TTL)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max results in 'merged' mode (default 8), or per column in 'columns' mode (default 6). Response is automatically capped under 8KB."),
        offset: z.number().int().min(0).optional().describe("Pagination offset.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({
      query,
      queries,
      types,
      providers,
      projectPath,
      gtdStatus,
      since,
      until,
      archiveScope,
      mode,
      snippetChars,
      maxSnippets,
      refresh,
      limit,
      offset
    }) => {
      const nowMs = Date.now();
      const sinceParsed = parseTimeFilterMs(since, nowMs);
      if (sinceParsed.error) {
        return errorToolResult(sinceParsed.error);
      }
      const untilParsed = parseTimeFilterMs(until, nowMs);
      if (untilParsed.error) {
        return errorToolResult(untilParsed.error);
      }

      const syncedAt = await ensureFreshSearchIndex(Boolean(refresh));

      const effectiveMode = mode ?? "merged";
      const hasCatalog = await fileExists(paths.catalogDbPath);
      if (!hasCatalog) {
        const empty =
          effectiveMode === "merged"
            ? {
                mode: "merged" as const,
                warning: `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`,
                items: [],
                total: 0,
                hasMore: false
              }
            : {
                warning: `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`,
                sessions: { items: [], total: 0, hasMore: false },
                acp: { items: [], total: 0, hasMore: false },
                notes: { items: [], total: 0, hasMore: false }
              };
        return jsonToolResult(empty);
      }

      const projectScope = await resolveSearchProjectScope(projectPath);
      const safeOffset = Math.max(0, Math.floor(offset ?? 0));

      if (effectiveMode === "merged") {
        const mergedLimit = Math.max(1, Math.min(Math.floor(limit ?? 8), 100));
        const result = await queryUnifiedSearch({
          indexDbPath: paths.searchIndexDbPath,
          query: query ?? "",
          queries,
          columns: types,
          providers,
          projectScope,
          gtdFilter: gtdStatus ?? null,
          sinceMs: sinceParsed.ms,
          untilMs: untilParsed.ms,
          archiveScope,
          snippetChars: snippetChars ?? MCP_SNIPPET_DEFAULT_CHARS,
          maxSnippets: maxSnippets ?? 2,
          mergeColumns: true,
          mergedPage: { offset: safeOffset, limit: mergedLimit }
        });

        const merged = result.merged ?? { items: [], total: 0, hasMore: false };
        return jsonToolResult(
          fitMergedSearchBudget(merged.items, {
            total: merged.total,
            hasMore: merged.hasMore,
            offset: safeOffset,
            indexedCounts: result.indexedCounts,
            queryTimeMs: result.queryTimeMs,
            lastSyncedAt: syncedAt
          })
        );
      }

      const page = { limit: limit ?? 6, offset: safeOffset };
      const result = await queryUnifiedSearch({
        indexDbPath: paths.searchIndexDbPath,
        query: query ?? "",
        queries,
        columns: types,
        providers,
        projectScope,
        gtdFilter: gtdStatus ?? null,
        sinceMs: sinceParsed.ms,
        untilMs: untilParsed.ms,
        archiveScope,
        snippetChars: snippetChars ?? MCP_SNIPPET_DEFAULT_CHARS,
        maxSnippets: maxSnippets ?? 2,
        sessionsPage: page,
        acpPage: page,
        notesPage: page
      });

      return jsonToolResult(
        fitColumnsSearchBudget(
          result,
          { sessions: safeOffset, acp: safeOffset, notes: safeOffset },
          syncedAt
        )
      );
    }
  );

  server.registerTool(
    "list_notes",
    {
      title: "List Notes & Tasks",
      description:
        "List Agent Resume Panel Markdown notes or GTD tasks filtered by scope (library/project/session), projectId/projectPath, session, GTD status, or creation/update time (e.g. find notes created yesterday with createdSince/createdUntil + sortBy='createdAt'). Each returned note includes createdAtIso, updatedAtIso, and contentPreview.",
      inputSchema: {
        scope: z
          .enum(["all", "library", "project", "session"])
          .optional()
          .describe("Note scope filter (default 'all')."),
        projectId: z
          .string()
          .optional()
          .describe("Optional logical project ID (from list_projects) resolved to projectPath."),
        projectPath: z
          .string()
          .optional()
          .describe("Project path (required when scope='project' unless projectId is provided; optional filter otherwise)."),
        provider: ProviderIdSchema.optional().describe(
          "Session provider when querying session-scoped notes."
        ),
        sessionId: z
          .string()
          .optional()
          .describe("Session ID when querying session-scoped notes."),
        gtdStatus: z.enum(GTD_FILTER_VALUES).optional().describe("Optional GTD status filter."),
        tasksOnly: z
          .boolean()
          .optional()
          .describe("When true, return only task notes (frontmatter work: true)."),
        relDir: z
          .string()
          .optional()
          .describe("Optional relative directory prefix under notes/ (e.g. 'library/specs')."),
        createdSince: z
          .string()
          .optional()
          .describe("Filter notes created at or after this time (e.g. '24h', '48h', '2026-12-06T00:00:00+08:00', or ISO-8601)."),
        createdUntil: z
          .string()
          .optional()
          .describe("Filter notes created at or before this time (relative duration or ISO-8601)."),
        updatedSince: z
          .string()
          .optional()
          .describe("Filter notes updated at or after this time (relative duration or ISO-8601)."),
        updatedUntil: z
          .string()
          .optional()
          .describe("Filter notes updated at or before this time (relative duration or ISO-8601)."),
        sortBy: z
          .enum(["updatedAt", "createdAt"])
          .optional()
          .describe("Sort descending by 'updatedAt' (default) or 'createdAt'."),
        includeArchived: z
          .boolean()
          .optional()
          .describe("Legacy flag: when true and archiveScope is omitted, includes archived notes ('all')."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by note archive status: 'active' (default), 'archived', or 'all'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max notes to return (default 50).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({
      scope,
      projectId,
      projectPath,
      provider,
      sessionId,
      gtdStatus,
      tasksOnly,
      relDir,
      createdSince,
      createdUntil,
      updatedSince,
      updatedUntil,
      sortBy,
      includeArchived,
      archiveScope,
      limit
    }) => {
      const nowMs = Date.now();
      const createdSinceParsed = parseTimeFilterMs(createdSince, nowMs);
      if (createdSinceParsed.error) return errorToolResult(createdSinceParsed.error);
      const createdUntilParsed = parseTimeFilterMs(createdUntil, nowMs);
      if (createdUntilParsed.error) return errorToolResult(createdUntilParsed.error);
      const updatedSinceParsed = parseTimeFilterMs(updatedSince, nowMs);
      if (updatedSinceParsed.error) return errorToolResult(updatedSinceParsed.error);
      const updatedUntilParsed = parseTimeFilterMs(updatedUntil, nowMs);
      if (updatedUntilParsed.error) return errorToolResult(updatedUntilParsed.error);

      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ notes: [], total: 0 });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      let resolvedProjectPath = projectPath?.trim() || undefined;
      if (projectId?.trim() && !resolvedProjectPath) {
        const proj = await getProjectById(paths.catalogDbPath, projectId.trim());
        if (!proj) {
          return errorToolResult(`Indexed project not found for projectId '${projectId.trim()}'.`);
        }
        let projLocalPath = proj.localPath?.trim() || undefined;
        if (!projLocalPath) {
          const variants = await listProjectPathVariants(paths.catalogDbPath, proj.projectId);
          projLocalPath = variants[0]?.absolutePath?.trim() || undefined;
        }
        if (!projLocalPath) {
          return errorToolResult(`Indexed project '${proj.projectId}' has no localPath on this machine.`);
        }
        resolvedProjectPath = projLocalPath;
      }

      let notes: NoteRecord[];
      if (tasksOnly) {
        notes = await listTasks(paths.catalogDbPath);
        if (scope && scope !== "all") {
          notes = notes.filter((n) => n.scope === scope);
        }
        if (resolvedProjectPath) {
          notes = notes.filter(
            (n) =>
              n.projectPath === resolvedProjectPath ||
              n.work?.primaryProject === resolvedProjectPath ||
              Boolean(n.work?.projects?.includes(resolvedProjectPath!))
          );
        }
      } else if (scope === "library") {
        notes = await listLibraryNotes(paths.catalogDbPath);
      } else if (scope === "project") {
        if (!resolvedProjectPath) {
          return errorToolResult("projectPath or projectId is required when scope='project'.");
        }
        notes = await listProjectNotes(paths.catalogDbPath, resolvedProjectPath);
      } else if (scope === "session") {
        if (!provider || !sessionId?.trim()) {
          return errorToolResult("provider and sessionId are required when scope='session'.");
        }
        notes = await listSessionNotes(paths.catalogDbPath, provider, sessionId.trim());
      } else {
        notes = await listAllNotes(paths.catalogDbPath, 500);
        if (resolvedProjectPath) {
          notes = notes.filter(
            (n) =>
              n.projectPath === resolvedProjectPath ||
              n.projectPath?.startsWith(`${resolvedProjectPath}/`)
          );
        }
        if (provider) {
          notes = notes.filter((n) => n.provider === provider);
        }
        if (sessionId?.trim()) {
          notes = notes.filter((n) => n.agentSessionId === sessionId.trim());
        }
      }

      let normalizedRelDir: string | undefined;
      if (relDir?.trim()) {
        try {
          normalizedRelDir = normalizeRelDir(relDir.trim());
        } catch (error) {
          return errorToolResult(error instanceof Error ? error.message : String(error));
        }
      }

      const filtered = filterNoteRecords(notes, {
        gtdStatus,
        includeArchived,
        archiveScope,
        relDir: normalizedRelDir,
        createdSinceMs: createdSinceParsed.ms,
        createdUntilMs: createdUntilParsed.ms,
        updatedSinceMs: updatedSinceParsed.ms,
        updatedUntilMs: updatedUntilParsed.ms,
        sortBy,
        limit
      });
      return jsonToolResult({
        total: filtered.length,
        notes: filtered.map((note) => withAbsPath(paths.panelHome, note))
      });
    }
  );

  server.registerTool(
    "read_note",
    {
      title: "Read Note Content",
      description:
        "Read full Markdown content, parsed frontmatter, and parent/child note links for a note by noteId or relMdPath.",
      inputSchema: {
        noteId: z.string().optional().describe("Note UUID."),
        relMdPath: z
          .string()
          .optional()
          .describe("Relative Markdown path under panelHome (e.g. notes/library/xxx.md).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ noteId, relMdPath }) => {
      if (!noteId?.trim() && !relMdPath?.trim()) {
        return errorToolResult("Provide either noteId or relMdPath.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(`Catalog database not found at ${paths.catalogDbPath}.`);
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const note = noteId?.trim()
        ? await getNoteById(paths.catalogDbPath, noteId.trim())
        : await getNoteByRelPath(paths.catalogDbPath, relMdPath!.trim());
      if (!note) {
        return errorToolResult("Note not found.");
      }

      const absPath = absFromRelMdPath(paths.panelHome, note.relMdPath);
      const rawContent = await readNoteFile(absPath);
      const parsed = parseNoteDocument(rawContent);
      const [parentLink, childLinks, subtree] = await Promise.all([
        getParentLink(paths.catalogDbPath, note.noteId),
        listChildLinks(paths.catalogDbPath, note.noteId),
        getNoteSubtree(paths.catalogDbPath, note.noteId)
      ]);

      return jsonToolResult({
        note: withAbsPath(paths.panelHome, note),
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        rawContent,
        links: {
          parent: parentLink ?? null,
          children: childLinks,
          subtree
        }
      });
    }
  );

  server.registerTool(
    "list_sessions",
    {
      title: "List Agent Sessions",
      description:
        "Enumerate indexed coding agent sessions (Codex, Claude Code, Antigravity, Cursor, OpenCode, Grok, Pi, Prime, OMP, ACP Chat) ordered by updatedAt with metadata filtering (provider, projectId/projectPath, GTD status, time window, archiveScope). For full-text transcript search, synonym recall, or fuzzy topic lookup, use search_agent_resume instead.",
      inputSchema: {
        provider: ProviderIdSchema.optional().describe("Filter by agent provider."),
        projectId: z
          .string()
          .optional()
          .describe("Optional logical project ID (from list_projects) resolved to all path variants/worktrees."),
        projectPath: z
          .string()
          .optional()
          .describe("Filter by project directory path or logical projectId (automatically resolves aliases/worktrees)."),
        gtdStatus: z.enum(GTD_FILTER_VALUES).optional().describe("Filter by session GTD status."),
        search: z
          .string()
          .optional()
          .describe("Substring filter against session title, summary, project path, branch, or ID (metadata only; use search_agent_resume for full-text body search)."),
        since: z
          .string()
          .optional()
          .describe("Filter sessions updated at or after this time (e.g. '24h', '7d', '2026-12-01', or ISO-8601)."),
        until: z
          .string()
          .optional()
          .describe("Filter sessions updated at or before this time (relative duration or ISO-8601)."),
        includeArchived: z
          .boolean()
          .optional()
          .describe("Include provider-native archived sessions such as Codex/Cursor native archive flags (default true)."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by Agent Resume Panel archive status: 'active' (default), 'archived', or 'all'."),
        limit: z.number().int().min(1).max(200).optional().describe("Page size (default 30)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({
      provider,
      projectId,
      projectPath,
      gtdStatus,
      search,
      since,
      until,
      includeArchived,
      archiveScope,
      limit,
      offset
    }) => {
      const nowMs = Date.now();
      const sinceParsed = parseTimeFilterMs(since, nowMs);
      if (sinceParsed.error) {
        return errorToolResult(sinceParsed.error);
      }
      const untilParsed = parseTimeFilterMs(until, nowMs);
      if (untilParsed.error) {
        return errorToolResult(untilParsed.error);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ sessions: [], total: 0, hasMore: false });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const scopeTarget = resolveProjectTargetInput({ projectId, projectPath });
      const projectScope = scopeTarget ? await resolveSearchProjectScope(scopeTarget) : undefined;

      const result = await queryCatalogSessions(paths.catalogDbPath, {
        provider,
        projectPath: projectScope?.projectPath ?? projectPath,
        projectId: projectScope?.projectId,
        projectCandidatePaths: projectScope?.candidatePaths,
        gtdStatus,
        search,
        sinceMs: sinceParsed.ms,
        untilMs: untilParsed.ms,
        includeArchived,
        archiveScope: archiveScope ?? "active",
        limit,
        offset
      });
      return jsonToolResult(result);
    }
  );

  server.registerTool(
    "get_session",
    {
      title: "Get Session Detail & Transcript",
      description:
        "Read a specific coding-agent session's metadata, linked notes, and timestamped role-labeled conversation turns. Defaults to view='head' (5500 chars to stay inline under 8KB; pass larger maxChars if needed). Use view='tail' to check final outcome/completion status, view='around' with aroundQuery to jump straight to where a topic was discussed, or view='range' with fromTurn/toTurn to paginate. Set includeTurns=true only if you also need the structured turns array alongside formatted transcript text.",
      inputSchema: {
        provider: ProviderIdSchema.describe("Agent provider (e.g. codex, claude, agy, chat)."),
        sessionId: z.string().min(1).describe("Session ID."),
        includeTranscript: z
          .boolean()
          .optional()
          .describe("Whether to load conversation transcript text (default true)."),
        includeTurns: z
          .boolean()
          .optional()
          .describe("Whether to also include the structured turns array alongside formatted transcript (default false to avoid duplicate payload)."),
        view: z
          .enum(["head", "tail", "around", "range"])
          .optional()
          .describe(
            "Slice mode: 'head' (default, from start), 'tail' (latest turns/conclusion), 'around' (context around aroundQuery), or 'range' (fromTurn..toTurn)."
          ),
        maxTurns: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max conversation turns to return (default 40)."),
        fromTurn: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("1-based start turn index (used with view='range')."),
        toTurn: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("1-based inclusive end turn index (used with view='range')."),
        aroundQuery: z
          .string()
          .optional()
          .describe("Keyword(s) to locate matching turns when view='around'."),
        contextTurns: z
          .number()
          .int()
          .min(0)
          .max(20)
          .optional()
          .describe("Turns before and after each matched turn in view='around' (default 3)."),
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(512_000)
          .optional()
          .describe("Max transcript characters to return (default 5500 to fit inline under 8KB).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({
      provider,
      sessionId,
      includeTranscript,
      includeTurns,
      view,
      maxTurns,
      fromTurn,
      toTurn,
      aroundQuery,
      contextTurns,
      maxChars
    }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(`Catalog database not found at ${paths.catalogDbPath}.`);
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const detail = await getCatalogSessionDetail(paths.catalogDbPath, provider, sessionId);
      if (!detail) {
        return errorToolResult(`Session not found: ${provider}:${sessionId}`);
      }

      const linkedNotes = await listSessionNotes(paths.catalogDbPath, provider, sessionId);
      const slice =
        includeTranscript === false
          ? undefined
            : await readSessionTranscriptSlice({
                panelHome: paths.panelHome,
                antigravityHome: paths.pluginSettings.homes.agy ?? "",
                indexDbPath: paths.searchIndexDbPath,
                provider,
                sessionId,
                transcriptRefsRaw: detail.transcriptRefsRaw,
                view,
                maxTurns,
                fromTurn,
                toTurn,
                aroundQuery,
                contextTurns,
                maxChars: maxChars ?? MCP_GET_SESSION_DEFAULT_MAX_CHARS
              });

      return jsonToolResult({
        session: detail.session,
        transcriptKind: detail.transcriptKind,
        linkedNotes: linkedNotes.map((n) => withAbsPath(paths.panelHome, n)),
        ...(slice
          ? {
              transcript: slice.transcript,
              transcriptMeta: {
                view: slice.view,
                totalTurns: slice.totalTurns,
                returnedTurns: slice.returnedTurns,
                startTurn: slice.startTurn,
                endTurn: slice.endTurn,
                truncated: slice.truncated,
                ...(slice.matchedTurnIndices ? { matchedTurnIndices: slice.matchedTurnIndices } : {})
              },
              ...(includeTurns ? { turns: slice.turns } : {})
            }
          : {})
      });
    }
  );

  server.registerTool(
    "list_projects",
    {
      title: "List Indexed Projects",
      description:
        "List logical projects tracked by Agent Resume Panel along with aliases, paths, and session counts. Supports optional substring search and limit to keep output compact.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe("Optional case-insensitive substring filter on project alias, path, or ID."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max projects to return (default 50)."),
        includeHidden: z
          .boolean()
          .optional()
          .describe("Legacy flag: when true and archiveScope is omitted, lists all projects ('all')."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by panel project archive status: 'active' (default), 'archived', or 'all'.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ search, limit, includeHidden, archiveScope }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ total: 0, returned: 0, hasMore: false, projects: [] });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);
      const effectiveScope: CatalogArchiveScope = archiveScope ?? (includeHidden ? "all" : "active");
      let projects = await listProjects(paths.catalogDbPath, {
        includeHidden: includeHidden ?? false,
        archiveScope: effectiveScope
      });
      const kw = search?.trim().toLowerCase();
      if (kw) {
        projects = projects.filter((p) => {
          const hay = [p.projectId, p.alias, p.localPath, p.portableKey]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return hay.includes(kw);
        });
      }
      const total = projects.length;
      const cap = Math.max(1, Math.min(Math.floor(limit ?? 50), 200));
      const sliced = projects.slice(0, cap);
      return jsonToolResult({
        total,
        returned: sliced.length,
        hasMore: sliced.length < total,
        projects: sliced
      });
    }
  );

  async function resolveCatalogSessions(keys: Array<{ provider: AgentProvider; id: string }>) {
    const matched = await findExistingCatalogSessionKeys(paths.catalogDbPath, keys);
    const matchedSet = new Set(matched.map((item) => `${item.provider}:${item.id}`));
    const notFound = keys
      .filter((item) => !matchedSet.has(`${item.provider}:${item.id}`))
      .map((item) => ({ provider: item.provider, sessionId: item.id }));
    return { matched, notFound };
  }

  async function resolveCatalogNotes(ids: readonly string[]) {
    const existingIds: string[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const note = await getNoteById(paths.catalogDbPath, id);
      if (note) {
        existingIds.push(note.noteId);
      } else {
        notFound.push(id);
      }
    }
    return { existingIds, notFound };
  }

  async function runSessionArchiveMutation(
    mode: "archive" | "unarchive",
    input: {
      provider?: AgentProvider;
      sessionId?: string;
      sessions?: Array<{ provider: AgentProvider; sessionId: string }>;
    }
  ) {
    const collected = collectSessionTargets(input);
    if (collected.error) {
      return errorToolResult(collected.error);
    }
    if (!(await fileExists(paths.catalogDbPath))) {
      return errorToolResult(
        `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
      );
    }
    await ensureExtensionCatalogSchema(paths.catalogDbPath);

    const { matched, notFound } = await resolveCatalogSessions(collected.keys);

    const changedCount =
      matched.length === 0
        ? 0
        : mode === "archive"
          ? await archiveSessionsInCatalog(paths.catalogDbPath, matched)
          : await unarchiveSessionsInCatalog(paths.catalogDbPath, matched);

    if (matched.length > 0) {
      await syncSearchIndexIfPresent(paths);
    }

    if (mode === "archive") {
      return jsonToolResult({
        archivedCount: changedCount,
        matchedCount: matched.length,
        notFound,
        nativeHistoryDeleted: false
      });
    }
    return jsonToolResult({
      unarchivedCount: changedCount,
      matchedCount: matched.length,
      notFound
    });
  }

  server.registerTool(
    "archive_session",
    {
      title: "Archive Agent Sessions",
      description:
        "Hide one or more indexed sessions from recent session lists in Agent Resume Panel without deleting native agent transcripts or files.",
      inputSchema: {
        provider: ProviderIdSchema.optional().describe("Provider for single-session archive."),
        sessionId: z.string().optional().describe("Session ID for single-session archive."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to archive (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runSessionArchiveMutation("archive", input)
  );

  server.registerTool(
    "unarchive_session",
    {
      title: "Unarchive Agent Sessions",
      description:
        "Restore one or more archived sessions back to active session lists (also restores their parent project if archived).",
      inputSchema: {
        provider: ProviderIdSchema.optional().describe("Provider for single-session restore."),
        sessionId: z.string().optional().describe("Session ID for single-session restore."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to unarchive (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runSessionArchiveMutation("unarchive", input)
  );

  server.registerTool(
    "archive_project",
    {
      title: "Archive Indexed Project",
      description:
        "Archive an indexed project and its sessions in Agent Resume Panel without deleting any native history files. Automatically unarchives when a new session appears from the same project directory.",
      inputSchema: {
        projectId: z.string().optional().describe("Logical project ID (e.g. 'proj_...')."),
        projectPath: z.string().optional().describe("Indexed project directory path.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const target = resolveProjectTargetInput(input);
      if (!target) {
        return errorToolResult("Provide either projectId or projectPath.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const resolvedProjectId = await resolveIndexedProjectId(paths.catalogDbPath, target);
      if (!resolvedProjectId) {
        return errorToolResult(`Indexed project not found for '${target}'.`);
      }

      const result = await archiveProjectInCatalog(paths.catalogDbPath, resolvedProjectId);
      await syncSearchIndexIfPresent(paths);

      return jsonToolResult({
        projectId: result.projectId,
        archivedSessions: result.archivedSessions,
        nativeHistoryDeleted: false,
        autoUnarchiveOnNewSession: true
      });
    }
  );

  server.registerTool(
    "unarchive_project",
    {
      title: "Unarchive Indexed Project",
      description:
        "Restore an archived project in Agent Resume Panel and optionally restore its archived sessions.",
      inputSchema: {
        projectId: z.string().optional().describe("Logical project ID (e.g. 'proj_...')."),
        projectPath: z.string().optional().describe("Indexed project directory path."),
        restoreSessions: z
          .boolean()
          .optional()
          .describe("Also restore archived sessions under this project (default true).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const target = resolveProjectTargetInput(input);
      if (!target) {
        return errorToolResult("Provide either projectId or projectPath.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const resolvedProjectId = await resolveIndexedProjectId(paths.catalogDbPath, target);
      if (!resolvedProjectId) {
        return errorToolResult(`Indexed project not found for '${target}'.`);
      }

      const restoreSessions = input.restoreSessions ?? true;
      const result = await unarchiveProjectInCatalog(paths.catalogDbPath, resolvedProjectId, {
        restoreSessions
      });
      await syncSearchIndexIfPresent(paths);

      return jsonToolResult({
        projectId: result.projectId,
        unarchivedSessions: result.unarchivedSessions,
        restoreSessions
      });
    }
  );

  server.registerTool(
    "list_note_directories",
    {
      title: "List Note Directories",
      description:
        "List indexed note directories (project folders, session folders, and custom nested subdirectories) with archive state. Pair with list_projects and move_note when organizing notes into workspace/project or library folders.",
      inputSchema: {
        scope: z
          .enum(["all", "library", "project", "session"])
          .optional()
          .describe("Directory scope filter (default 'all')."),
        relDir: z
          .string()
          .optional()
          .describe("Filter to directories at or under a relative directory path under notes/."),
        projectPath: z.string().optional().describe("Filter by project path."),
        provider: ProviderIdSchema.optional().describe("Filter by session provider."),
        sessionId: z.string().optional().describe("Filter by session ID."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by directory archive status: 'active' (default), 'archived', or 'all'.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ scope, relDir, projectPath, provider, sessionId, archiveScope }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ total: 0, directories: [] });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      let dirs = await listAllNoteDirectories(paths.catalogDbPath);
      if (dirs.length === 0) {
        await reconcileNotesIndex(paths.catalogDbPath, paths.panelHome);
        dirs = await listAllNoteDirectories(paths.catalogDbPath);
      }

      const effectiveScope: CatalogArchiveScope = archiveScope ?? "active";
      if (effectiveScope === "active") {
        dirs = dirs.filter((d) => d.archivedAtMs === undefined);
      } else if (effectiveScope === "archived") {
        dirs = dirs.filter((d) => d.archivedAtMs !== undefined);
      }
      if (scope && scope !== "all") {
        dirs = dirs.filter((d) => d.scope === scope);
      }
      if (relDir?.trim()) {
        let clean: string;
        try {
          clean = normalizeRelDir(relDir.trim());
        } catch (error) {
          return errorToolResult(error instanceof Error ? error.message : String(error));
        }
        dirs = dirs.filter((d) => d.relDir === clean || d.relDir.startsWith(`${clean}/`));
      }
      if (projectPath?.trim()) {
        const target = projectPath.trim();
        dirs = dirs.filter((d) => d.projectPath === target || d.projectPath?.startsWith(`${target}/`));
      }
      if (provider) {
        dirs = dirs.filter((d) => d.provider === provider);
      }
      if (sessionId?.trim()) {
        dirs = dirs.filter((d) => d.agentSessionId === sessionId.trim());
      }

      return jsonToolResult({ total: dirs.length, directories: dirs });
    }
  );

  server.registerTool(
    "create_note_directory",
    {
      title: "Create Note Directory",
      description:
        "Create a custom nested subdirectory inside library, a project note directory, a session note directory, or an existing directory. Auto-unarchives archived ancestor directories.",
      inputSchema: {
        name: z.string().min(1).describe("New folder name (single directory segment)."),
        parentRelDir: z
          .string()
          .optional()
          .describe("Existing parent relative directory under notes/ (e.g. 'library', 'library/specs')."),
        scope: z
          .enum(["library", "project", "session"])
          .optional()
          .describe("Owner scope when parentRelDir is omitted."),
        projectId: z
          .string()
          .optional()
          .describe("Logical project ID (from list_projects) resolved to projectPath (defaults scope='project')."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: ProviderIdSchema.optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the owner directory.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async ({ name, parentRelDir: parentRelInput, scope, projectId, projectPath, provider, sessionId, subPath }) => {
      const resolved = await resolveNoteDestination({
        relDir: parentRelInput,
        scope,
        projectId,
        projectPath,
        provider,
        sessionId,
        subPath
      });
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid parent directory.");
      }

      try {
        const store = await getNotesStore();
        if (resolved.owner && resolved.subPath) {
          await ensureOwnerDir(paths.panelHome, resolved.owner);
        }
        const created = await store.createDirectory(
          resolved.owner && !resolved.subPath ? resolved.owner : { relDir: resolved.relDir },
          name
        );
        return jsonToolResult({ directory: created });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  async function runNoteArchiveMutation(
    mode: "archive" | "unarchive",
    input: { noteId?: string; noteIds?: string[] }
  ) {
    const collected = collectNoteIdTargets(input);
    if (collected.error) {
      return errorToolResult(collected.error);
    }
    if (!(await fileExists(paths.catalogDbPath))) {
      return errorToolResult(
        `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
      );
    }
    await ensureExtensionCatalogSchema(paths.catalogDbPath);

    const { existingIds, notFound } = await resolveCatalogNotes(collected.ids);

    if (mode === "archive") {
      if (existingIds.length > 0) {
        await archiveNotes(paths.catalogDbPath, existingIds);
        await syncSearchIndexIfPresent(paths);
      }
      return jsonToolResult({
        archivedCount: existingIds.length,
        notFound,
        markdownFilesDeleted: false
      });
    }

    let unarchivedDirs: string[] = [];
    if (existingIds.length > 0) {
      const res = await unarchiveNotesWithAncestors(paths.catalogDbPath, existingIds);
      unarchivedDirs = res.unarchivedDirs;
      await syncSearchIndexIfPresent(paths);
    }
    return jsonToolResult({
      unarchivedCount: existingIds.length,
      unarchivedDirectories: unarchivedDirs,
      notFound
    });
  }

  server.registerTool(
    "archive_note",
    {
      title: "Archive Notes",
      description:
        "Archive one or more Markdown notes by noteId without deleting files on disk. Archived notes are excluded from default lists and search.",
      inputSchema: {
        noteId: z.string().optional().describe("Single note UUID to archive."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to archive (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runNoteArchiveMutation("archive", input)
  );

  server.registerTool(
    "unarchive_note",
    {
      title: "Unarchive Notes",
      description:
        "Restore one or more archived notes back to active lists (also unarchives any archived ancestor note directories).",
      inputSchema: {
        noteId: z.string().optional().describe("Single note UUID to restore."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to restore (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runNoteArchiveMutation("unarchive", input)
  );

  server.registerTool(
    "archive_note_directory",
    {
      title: "Archive Note Directory",
      description:
        "Archive a note directory (project folder, session folder, or custom subdirectory) along with its nested subdirectories and existing notes without deleting files on disk.",
      inputSchema: {
        relDir: z.string().optional().describe("Relative directory under notes/ (e.g. 'library/specs')."),
        scope: z.enum(["library", "project", "session"]).optional().describe("Owner scope when relDir is omitted."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: ProviderIdSchema.optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the owner directory.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const resolved = resolveNoteDirectoryInput(input);
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid note directory.");
      }
      if (!isArchivableRelDir(resolved.relDir)) {
        return errorToolResult(`Directory '${resolved.relDir}' cannot be archived.`);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const res = await archiveNoteDirectories(paths.catalogDbPath, [resolved.relDir]);
      await syncSearchIndexIfPresent(paths);
      return jsonToolResult({
        relDir: resolved.relDir,
        archivedDirectories: res.archivedDirs,
        archivedNoteIds: res.archivedNoteIds,
        markdownFilesDeleted: false
      });
    }
  );

  server.registerTool(
    "unarchive_note_directory",
    {
      title: "Unarchive Note Directory",
      description:
        "Restore an archived note directory along with its archived ancestors, nested subdirectories, and archived notes inside it.",
      inputSchema: {
        relDir: z.string().optional().describe("Relative directory under notes/ (e.g. 'library/specs')."),
        scope: z.enum(["library", "project", "session"]).optional().describe("Owner scope when relDir is omitted."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: ProviderIdSchema.optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the owner directory.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const resolved = resolveNoteDirectoryInput(input);
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid note directory.");
      }
      if (!isArchivableRelDir(resolved.relDir)) {
        return errorToolResult(`Directory '${resolved.relDir}' cannot be unarchived.`);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const res = await unarchiveNoteDirectories(paths.catalogDbPath, [resolved.relDir]);
      await syncSearchIndexIfPresent(paths);
      return jsonToolResult({
        relDir: resolved.relDir,
        unarchivedDirectories: res.unarchivedDirs,
        unarchivedNoteIds: res.unarchivedNoteIds
      });
    }
  );

  server.registerTool(
    "set_session_gtd_status",
    {
      title: "Set Session GTD Status",
      description:
        "Assign a GTD status (inbox, next, waiting, someday, reference, done) to one or more CLI agent sessions without modifying native session transcripts. ACP chat sessions ('chat') are not supported.",
      inputSchema: {
        status: z.enum(GTD_STATUSES).describe("Target GTD status."),
        provider: ProviderIdSchema.optional().describe("Provider for single-session update."),
        sessionId: z.string().optional().describe("Session ID for single-session update."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to update (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, provider, sessionId, sessions }) => {
      const collected = collectSessionTargets({ provider, sessionId, sessions });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (collected.keys.some((item) => item.provider === "chat")) {
        return errorToolResult("ACP chat sessions ('chat') do not support GTD status tags.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { matched, notFound } = await resolveCatalogSessions(collected.keys);

      const updatedCount =
        matched.length > 0 ? await setSessionsGtdStatus(paths.catalogDbPath, matched, status) : 0;
      if (matched.length > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        status,
        updatedCount,
        matchedCount: matched.length,
        notFound
      });
    }
  );

  server.registerTool(
    "clear_session_gtd_status",
    {
      title: "Clear Session GTD Status",
      description:
        "Clear GTD status tags either on specific sessions ({ provider, sessionId } or sessions[]) or in bulk for all sessions with a given GTD status (e.g. status='done', optionally scoped to projectPath). Never deletes native sessions.",
      inputSchema: {
        status: z
          .enum(GTD_STATUSES)
          .optional()
          .describe("Bulk-clear all sessions with this GTD status (e.g. 'done'). Mutually exclusive with session targets."),
        projectPath: z
          .string()
          .optional()
          .describe("Optional project directory filter when clearing by status."),
        provider: ProviderIdSchema.optional().describe("Provider for single-session clear."),
        sessionId: z.string().optional().describe("Session ID for single-session clear."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to clear (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, projectPath, provider, sessionId, sessions }) => {
      const hasTargetInput =
        provider !== undefined || sessionId !== undefined || (sessions !== undefined && sessions.length > 0);
      if (status !== undefined && hasTargetInput) {
        return errorToolResult(
          "Provide either { status } (with optional projectPath) or { provider, sessionId } / sessions, not both."
        );
      }
      if (status === undefined && projectPath?.trim()) {
        return errorToolResult("projectPath can only be used together with status.");
      }

      if (status !== undefined) {
        if (!(await fileExists(paths.catalogDbPath))) {
          return errorToolResult(
            `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
          );
        }
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        const clearedCount = await clearSessionGtdByStatus(paths.catalogDbPath, status, projectPath);
        if (clearedCount > 0) {
          await syncSearchIndexIfPresent(paths);
        }
        return jsonToolResult({
          mode: "byStatus",
          status,
          projectPath: projectPath?.trim() || null,
          clearedCount
        });
      }

      const collected = collectSessionTargets({ provider, sessionId, sessions });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { matched, notFound } = await resolveCatalogSessions(collected.keys);

      const clearedCount =
        matched.length > 0 ? await clearSessionsGtdStatus(paths.catalogDbPath, matched) : 0;
      if (clearedCount > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        mode: "targets",
        clearedCount,
        matchedCount: matched.length,
        notFound
      });
    }
  );

  server.registerTool(
    "set_note_gtd_status",
    {
      title: "Set Note GTD Status",
      description:
        "Assign a GTD status (inbox, next, waiting, someday, reference, done) to one or more Markdown notes by noteId without modifying note files on disk.",
      inputSchema: {
        status: z.enum(GTD_STATUSES).describe("Target GTD status."),
        noteId: z.string().optional().describe("Single note UUID to update."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to update (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, noteId, noteIds }) => {
      const collected = collectNoteIdTargets({ noteId, noteIds });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { existingIds, notFound } = await resolveCatalogNotes(collected.ids);

      const updatedCount =
        existingIds.length > 0 ? await setNotesGtdStatus(paths.catalogDbPath, existingIds, status) : 0;
      if (existingIds.length > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        status,
        updatedCount,
        notFound
      });
    }
  );

  server.registerTool(
    "clear_note_gtd_status",
    {
      title: "Clear Note GTD Status",
      description:
        "Clear GTD status tags either on specific notes (noteId / noteIds) or in bulk for all notes with a given GTD status (e.g. status='done'). Never modifies Markdown files on disk.",
      inputSchema: {
        status: z
          .enum(GTD_STATUSES)
          .optional()
          .describe("Bulk-clear all notes with this GTD status (e.g. 'done'). Mutually exclusive with noteId/noteIds."),
        noteId: z.string().optional().describe("Single note UUID to clear."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to clear (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, noteId, noteIds }) => {
      const hasTargetInput = noteId !== undefined || (noteIds !== undefined && noteIds.length > 0);
      if (status !== undefined && hasTargetInput) {
        return errorToolResult("Provide either { status } or noteId / noteIds, not both.");
      }

      if (status !== undefined) {
        if (!(await fileExists(paths.catalogDbPath))) {
          return errorToolResult(
            `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
          );
        }
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        const clearedCount = await clearNotesGtdByStatus(paths.catalogDbPath, status);
        if (clearedCount > 0) {
          await syncSearchIndexIfPresent(paths);
        }
        return jsonToolResult({
          mode: "byStatus",
          status,
          clearedCount
        });
      }

      const collected = collectNoteIdTargets({ noteId, noteIds });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { existingIds, notFound } = await resolveCatalogNotes(collected.ids);

      const clearedCount =
        existingIds.length > 0 ? await clearNotesGtdStatus(paths.catalogDbPath, existingIds) : 0;
      if (clearedCount > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        mode: "targets",
        clearedCount,
        matchedCount: existingIds.length,
        notFound
      });
    }
  );

  server.registerTool(
    "create_note",
    {
      title: "Create Markdown Note",
      description:
        "Create a new Markdown note in library, a project directory, a session directory, an existing relDir, or as a linked child note under an existing project note or task.",
      inputSchema: {
        parentNoteId: z
          .string()
          .optional()
          .describe("Create as a linked child note under this project note or task. Mutually exclusive with relDir/scope."),
        relDir: z
          .string()
          .optional()
          .describe("Existing relative directory under notes/ (e.g. 'library', 'library/specs')."),
        scope: z
          .enum(["library", "project", "session"])
          .optional()
          .describe("Owner scope when relDir and parentNoteId are omitted."),
        projectId: z
          .string()
          .optional()
          .describe("Logical project ID (from list_projects) resolved to projectPath (defaults scope='project')."),
        projectPath: z.string().optional().describe("Project path when scope='project' (optional for scope='session')."),
        provider: ProviderIdSchema.optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the owner directory."),
        title: z
          .string()
          .optional()
          .describe("Optional note title. Prepended as an H1 heading if body does not already start with '# '."),
        filename: z
          .string()
          .optional()
          .describe("Optional custom Markdown filename (e.g. 'api-design.md')."),
        body: z.string().optional().describe("Markdown body content (without YAML frontmatter)."),
        gtdStatus: z.enum(GTD_STATUSES).optional().describe("Optional initial GTD status tag.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async ({
      parentNoteId,
      relDir,
      scope,
      projectId,
      projectPath,
      provider,
      sessionId,
      subPath,
      title,
      filename,
      body,
      gtdStatus
    }) => {
      const trimmedParentId = parentNoteId?.trim();
      if (trimmedParentId && (relDir?.trim() || scope !== undefined || projectId?.trim())) {
        return errorToolResult("parentNoteId is mutually exclusive with relDir, scope, and projectId.");
      }

      const trimmedFilename = filename?.trim();
      if (trimmedFilename && !normalizeNoteFilename(trimmedFilename)) {
        return errorToolResult(`Invalid note filename: '${filename}'.`);
      }

      let initialBody = body ?? "";
      const trimmedTitle = title?.trim();
      if (trimmedTitle && !/^\s*#\s+/.test(initialBody)) {
        initialBody = initialBody.trim() ? `# ${trimmedTitle}\n\n${initialBody}` : `# ${trimmedTitle}\n`;
      }

      try {
        const store = await getNotesStore();
        let record: NoteRecord;
        if (trimmedParentId) {
          record = await store.createLinkedChildNote(trimmedParentId, initialBody);
        } else {
          const resolved = await resolveNoteDestination({
            relDir,
            scope,
            projectId,
            projectPath,
            provider,
            sessionId,
            subPath
          });
          if (resolved.error || !resolved.relDir) {
            return errorToolResult(resolved.error ?? "Invalid note destination.");
          }
          record = resolved.owner
            ? await store.createNote(resolved.owner, initialBody, resolved.subPath)
            : await store.createNoteInDir(resolved.relDir, initialBody);
        }

        if (trimmedFilename) {
          try {
            record = await store.renameNote(record.noteId, trimmedFilename);
          } catch (renameError) {
            await store.deleteNote(record.noteId).catch(() => {});
            throw renameError;
          }
        }

        if (gtdStatus) {
          record = await store.setNoteGtdStatus(record.noteId, gtdStatus);
        }

        await syncSearchIndexAfterWrite();
        return jsonToolResult({
          note: withAbsPath(paths.panelHome, record),
          ...(trimmedParentId ? { parentNoteId: trimmedParentId } : {})
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "create_task",
    {
      title: "Create Task Note",
      description:
        "Create a library-scoped task note (work: true) with structured task frontmatter, filename synchronized to title, and a task-knowledge region.",
      inputSchema: {
        title: z.string().min(1).describe("Task title (also used for the heading and filename)."),
        body: z
          .string()
          .optional()
          .describe("Optional Markdown content placed inside the task-knowledge region."),
        next: z.string().optional().describe("Concrete next action for the task."),
        decision: z.string().optional().describe("Pending decision owed for this task."),
        sessions: z
          .array(z.string().min(1))
          .max(100)
          .optional()
          .describe("Linked catalog session keys (e.g. ['codex:sess-123'])."),
        projects: z
          .array(z.string().min(1))
          .max(100)
          .optional()
          .describe("Referenced project directory paths."),
        primaryProject: z.string().optional().describe("Default project path for new sessions on this task."),
        gtdStatus: z.enum(GTD_STATUSES).optional().describe("Optional initial GTD status tag.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async ({ title, body, next, decision, sessions, projects, primaryProject, gtdStatus }) => {
      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        return errorToolResult("Task title must be non-empty.");
      }
      try {
        const store = await getNotesStore();
        let record = await store.createTask({
          title: trimmedTitle,
          next: next?.trim() || undefined,
          decision: decision?.trim() || undefined,
          sessions,
          projects,
          primaryProject: primaryProject?.trim() || undefined
        });

        if (body !== undefined && body.trim() !== "") {
          const absPath = absFromRelMdPath(paths.panelHome, record.relMdPath);
          const raw = await readNoteFile(absPath);
          const doc = parseNoteDocument(raw);
          const nextBody = applyTaskKnowledgeBody(doc.body, body, "replace");
          record = await store.writeValidatedNoteContent(
            record.noteId,
            buildNoteDocument(doc.frontmatter, nextBody)
          );
        }

        if (gtdStatus) {
          record = await store.setNoteGtdStatus(record.noteId, gtdStatus);
        }

        await syncSearchIndexAfterWrite();
        return jsonToolResult({
          note: withAbsPath(paths.panelHome, record)
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "update_note",
    {
      title: "Update Note or Task",
      description:
        "Update a note or task's Markdown body (replace, append, or patch) and/or metadata while preserving system frontmatter. Supports optimistic concurrency via expectedUpdatedAtMs.",
      inputSchema: {
        noteId: z.string().optional().describe("Target note UUID."),
        relMdPath: z
          .string()
          .optional()
          .describe("Target relative Markdown path under panelHome (e.g. notes/library/xxx.md)."),
        mode: z
          .enum(["replace", "append", "patch"])
          .optional()
          .describe("Body edit mode: 'replace', 'append', or 'patch'."),
        body: z.string().optional().describe("Markdown body for mode='replace' or mode='append'."),
        appendTarget: z
          .enum(["knowledge", "end"])
          .optional()
          .describe("For mode='append' on task notes: 'knowledge' (default, inside task-knowledge markers) or 'end' (end of file)."),
        edits: z
          .array(
            z.object({
              oldText: z.string().min(1).describe("Exact substring to find in the note body."),
              newText: z.string().describe("Replacement text."),
              replaceAll: z.boolean().optional().describe("Replace all occurrences when true (default false).")
            })
          )
          .min(1)
          .max(50)
          .optional()
          .describe("Targeted text replacements for mode='patch'."),
        title: z
          .string()
          .nullable()
          .optional()
          .describe("Update title (syncs heading and filename for tasks; pass null to clear on normal notes)."),
        filename: z
          .string()
          .optional()
          .describe("Rename Markdown file (normal notes only; task filenames automatically follow title)."),
        gtdStatus: z
          .enum(GTD_STATUSES)
          .nullable()
          .optional()
          .describe("Set GTD status, or pass null to clear."),
        next: z.string().nullable().optional().describe("Task-only: set next action, or null to clear."),
        decision: z.string().nullable().optional().describe("Task-only: set pending decision, or null to clear."),
        sessions: z
          .array(z.string().min(1))
          .max(200)
          .optional()
          .describe("Task-only: replace linked session keys (mutually exclusive with addSessions/removeSessions)."),
        addSessions: z
          .array(z.string().min(1))
          .max(200)
          .optional()
          .describe("Task-only: append linked session keys."),
        removeSessions: z
          .array(z.string().min(1))
          .max(200)
          .optional()
          .describe("Task-only: remove linked session keys."),
        projects: z
          .array(z.string().min(1))
          .max(200)
          .optional()
          .describe("Task-only: replace referenced project paths."),
        primaryProject: z
          .string()
          .nullable()
          .optional()
          .describe("Task-only: set primary project path, or null to clear."),
        expectedUpdatedAtMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional optimistic concurrency guard (from read_note's note.updatedAtMs).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async ({
      noteId,
      relMdPath,
      mode,
      body,
      appendTarget,
      edits,
      title,
      filename,
      gtdStatus,
      next,
      decision,
      sessions,
      addSessions,
      removeSessions,
      projects,
      primaryProject,
      expectedUpdatedAtMs
    }) => {
      if (!noteId?.trim() && !relMdPath?.trim()) {
        return errorToolResult("Provide either noteId or relMdPath.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }

      const effectiveMode = mode ?? (edits !== undefined ? "patch" : undefined);
      if (effectiveMode === undefined && body !== undefined) {
        return errorToolResult("Specify mode ('replace' or 'append') when providing body.");
      }
      if (effectiveMode === "patch" && (!edits || edits.length === 0)) {
        return errorToolResult("edits is required when mode='patch'.");
      }
      if ((effectiveMode === "replace" || effectiveMode === "append") && body === undefined) {
        return errorToolResult(`body is required when mode='${effectiveMode}'.`);
      }
      if (sessions !== undefined && (addSessions !== undefined || removeSessions !== undefined)) {
        return errorToolResult("sessions is mutually exclusive with addSessions/removeSessions.");
      }

      const hasTaskFieldInput =
        next !== undefined ||
        decision !== undefined ||
        sessions !== undefined ||
        addSessions !== undefined ||
        removeSessions !== undefined ||
        projects !== undefined ||
        primaryProject !== undefined;
      const hasAnyMutation =
        effectiveMode !== undefined ||
        title !== undefined ||
        filename !== undefined ||
        gtdStatus !== undefined ||
        hasTaskFieldInput;
      if (!hasAnyMutation) {
        return errorToolResult("No update fields provided.");
      }

      try {
        const store = await getNotesStore();
        const note = noteId?.trim()
          ? await getNoteById(paths.catalogDbPath, noteId.trim())
          : await getNoteByRelPath(paths.catalogDbPath, relMdPath!.trim());
        if (!note) {
          return errorToolResult("Note not found.");
        }

        const absPath = absFromRelMdPath(paths.panelHome, note.relMdPath);
        if (expectedUpdatedAtMs !== undefined) {
          const currentFsMtimeMs = await fileMtimeMs(absPath);
          if (expectedUpdatedAtMs !== note.updatedAtMs && expectedUpdatedAtMs !== currentFsMtimeMs) {
            return errorToolResult(
              `Concurrency conflict: expectedUpdatedAtMs=${expectedUpdatedAtMs}, but note has updatedAtMs=${note.updatedAtMs} (fsMtimeMs=${currentFsMtimeMs}). Re-read the note before updating.`
            );
          }
        }

        const raw = await readNoteFile(absPath);
        const doc = parseNoteDocument(raw);
        const isTask = isTaskFrontmatter(doc.frontmatter);

        if (!isTask && hasTaskFieldInput) {
          return errorToolResult(
            "Task-only fields (next, decision, sessions, addSessions, removeSessions, projects, primaryProject) can only be updated on task notes (work: true)."
          );
        }
        if (isTask && filename !== undefined) {
          return errorToolResult(
            "Cannot set filename directly on a task note; update title instead and the filename will follow automatically."
          );
        }
        if (isTask && title === null) {
          return errorToolResult("Task title cannot be cleared to null.");
        }
        if (isTask && title !== undefined && title !== null && !title.trim()) {
          return errorToolResult("Task title must be non-empty.");
        }

        let nextFm: NoteFrontmatter = { ...doc.frontmatter };
        let nextBody = doc.body;
        let contentChanged = false;
        const updatedFields: string[] = [];

        if (effectiveMode === "replace") {
          nextBody = body!;
          contentChanged = true;
          updatedFields.push("body");
        } else if (effectiveMode === "append") {
          if (isTask && appendTarget !== "end") {
            nextBody = applyTaskKnowledgeBody(nextBody, body!, "append");
          } else {
            nextBody = nextBody.trim() ? `${nextBody.trimEnd()}\n\n${body!}` : body!;
          }
          contentChanged = true;
          updatedFields.push("body");
        } else if (effectiveMode === "patch") {
          const patched = applyBodyPatches(nextBody, edits!);
          if (patched.error || patched.body === undefined) {
            return errorToolResult(patched.error ?? "Failed to apply patch edits.");
          }
          nextBody = patched.body;
          contentChanged = true;
          updatedFields.push("body");
        }

        if (title !== undefined) {
          if (title === null || !title.trim()) {
            delete nextFm.title;
          } else {
            nextFm.title = title.trim();
          }
          contentChanged = true;
          updatedFields.push("title");
        }

        if (isTask) {
          if (next !== undefined) {
            const trimmed = next?.trim();
            if (trimmed) nextFm.next = trimmed;
            else delete nextFm.next;
            contentChanged = true;
            updatedFields.push("next");
          }
          if (decision !== undefined) {
            const trimmed = decision?.trim();
            if (trimmed) nextFm.decision = trimmed;
            else delete nextFm.decision;
            contentChanged = true;
            updatedFields.push("decision");
          }
          if (sessions !== undefined) {
            const cleaned = [...new Set(sessions.map((s) => s.trim()).filter(Boolean))];
            if (cleaned.length > 0) nextFm.sessions = cleaned;
            else delete nextFm.sessions;
            contentChanged = true;
            updatedFields.push("sessions");
          } else if (addSessions !== undefined || removeSessions !== undefined) {
            const set = new Set(nextFm.sessions ?? []);
            for (const item of addSessions ?? []) {
              const trimmed = item.trim();
              if (trimmed) set.add(trimmed);
            }
            for (const item of removeSessions ?? []) {
              set.delete(item.trim());
            }
            const merged = [...set];
            if (merged.length > 0) nextFm.sessions = merged;
            else delete nextFm.sessions;
            contentChanged = true;
            updatedFields.push("sessions");
          }
          if (projects !== undefined) {
            const cleaned = [
              ...new Set(projects.map((p) => normalizeProjectPath(p.trim())).filter(Boolean))
            ];
            if (cleaned.length > 0) nextFm.projects = cleaned;
            else delete nextFm.projects;
            contentChanged = true;
            updatedFields.push("projects");
          }
          if (primaryProject !== undefined) {
            const trimmed = primaryProject?.trim();
            if (trimmed) nextFm.primaryProject = normalizeProjectPath(trimmed);
            else delete nextFm.primaryProject;
            contentChanged = true;
            updatedFields.push("primaryProject");
          }

          if (contentChanged && title !== undefined && title !== null) {
            const normalized = normalizeTaskDocument(nextFm, nextBody, { name: title.trim() });
            nextFm = normalized.frontmatter;
            nextBody = normalized.body;
          }
        }

        let record: NoteRecord = note;
        if (contentChanged) {
          record = await store.writeValidatedNoteContent(
            record.noteId,
            buildNoteDocument(nextFm, nextBody)
          );
        }

        if (filename !== undefined) {
          record = await store.renameNote(record.noteId, filename.trim());
          updatedFields.push("filename");
        }

        if (gtdStatus !== undefined) {
          record =
            gtdStatus === null
              ? await store.clearNoteGtdStatus(record.noteId)
              : await store.setNoteGtdStatus(record.noteId, gtdStatus);
          updatedFields.push("gtdStatus");
        }

        await syncSearchIndexAfterWrite();
        const finalAbsPath = absFromRelMdPath(paths.panelHome, record.relMdPath);
        const finalParsed = parseNoteDocument(await readNoteFile(finalAbsPath));

        return jsonToolResult({
          note: withAbsPath(paths.panelHome, record),
          frontmatter: finalParsed.frontmatter,
          updatedFields
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "move_note",
    {
      title: "Move Note",
      description:
        "Relocate a note (and its .assets folder) to another directory or workspace/project scope — this is a native move (no duplicate left behind, no delete needed). Automatically creates missing target project directories and nested subPath folders (no need to call create_note_directory first). Accepts projectId (from list_projects), projectPath (with scope='project' and optional subPath), scope='library' + subPath, or an existing relDir.",
      inputSchema: {
        noteId: z.string().min(1).describe("Note UUID to move."),
        relDir: z
          .string()
          .optional()
          .describe("Target relative directory under notes/ (e.g. 'library/specs')."),
        scope: z
          .enum(["library", "project", "session"])
          .optional()
          .describe("Target owner scope when relDir is omitted (auto-defaults to 'project' when projectId is provided)."),
        projectId: z
          .string()
          .optional()
          .describe("Target logical project ID (from list_projects); automatically resolves localPath and creates the project note directory if needed."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: ProviderIdSchema.optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the target owner directory (auto-created if missing).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ noteId, relDir, scope, projectId, projectPath, provider, sessionId, subPath }) => {
      const resolved = await resolveNoteDestination({
        relDir,
        scope,
        projectId,
        projectPath,
        provider,
        sessionId,
        subPath
      });
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid destination directory.");
      }

      try {
        const store = await getNotesStore();
        if (resolved.owner && resolved.subPath) {
          await ensureOwnerDir(paths.panelHome, resolved.owner);
        }
        const moved = await store.moveNote(
          noteId.trim(),
          resolved.owner && !resolved.subPath ? resolved.owner : { relDir: resolved.relDir }
        );
        await syncSearchIndexAfterWrite();
        return jsonToolResult({
          note: withAbsPath(paths.panelHome, moved)
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "set_note_parent",
    {
      title: "Set Note Parent Link",
      description:
        "Link a note under a parent project note or task, or pass parentNoteId=null to unlink it. Enforces cycle detection and scope rules.",
      inputSchema: {
        noteId: z.string().min(1).describe("Child note UUID."),
        parentNoteId: z
          .string()
          .nullable()
          .describe("Parent project note or task UUID, or null to clear the parent link.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ noteId, parentNoteId }) => {
      const trimmedChild = noteId.trim();
      const trimmedParent = parentNoteId === null ? null : parentNoteId.trim();
      if (parentNoteId !== null && !trimmedParent) {
        return errorToolResult("parentNoteId must be a non-empty string or null.");
      }

      try {
        const store = await getNotesStore();
        await store.setNoteParent(trimmedChild, trimmedParent);
        await syncSearchIndexAfterWrite();
        const [parent, children] = await Promise.all([
          getParentLink(paths.catalogDbPath, trimmedChild),
          listChildLinks(paths.catalogDbPath, trimmedChild)
        ]);
        return jsonToolResult({
          noteId: trimmedChild,
          parentNoteId: trimmedParent,
          links: {
            parent: parent ?? null,
            children
          }
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "import_notes",
    {
      title: "Import Local Markdown Notes",
      description:
        "Import one or more local .md files (and any sibling .assets directories) into library, a project directory, a session directory, or an existing relDir.",
      inputSchema: {
        sourcePaths: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .describe("Local paths to .md files to import (supports '~' home expansion)."),
        relDir: z
          .string()
          .optional()
          .describe("Target relative directory under notes/ (e.g. 'library/specs')."),
        scope: z
          .enum(["library", "project", "session"])
          .optional()
          .describe("Target owner scope when relDir is omitted."),
        projectId: z
          .string()
          .optional()
          .describe("Logical project ID (from list_projects) resolved to projectPath (defaults scope='project')."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: ProviderIdSchema.optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the target owner directory."),
        gtdStatus: z
          .enum(GTD_STATUSES)
          .optional()
          .describe("Optional GTD status tag applied to all successfully imported notes.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async ({ sourcePaths, relDir, scope, projectId, projectPath, provider, sessionId, subPath, gtdStatus }) => {
      const resolved = await resolveNoteDestination({
        relDir,
        scope,
        projectId,
        projectPath,
        provider,
        sessionId,
        subPath
      });
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid destination directory.");
      }

      const expandedPaths = sourcePaths.map((p) => expandHome(p.trim()));
      try {
        const store = await getNotesStore();
        const result = resolved.owner
          ? await store.importMarkdownFiles(resolved.owner, expandedPaths, resolved.subPath)
          : await store.importMarkdownFilesToDir(resolved.relDir, expandedPaths);

        let records = result.records;
        if (gtdStatus && records.length > 0) {
          await setNotesGtdStatus(
            paths.catalogDbPath,
            records.map((r) => r.noteId),
            gtdStatus
          );
          records = records.map((r) => ({ ...r, gtdStatus }));
        }

        if (result.imported > 0) {
          await syncSearchIndexAfterWrite();
        }

        return jsonToolResult({
          imported: result.imported,
          skipped: result.skipped,
          errors: result.errors,
          notes: records.map((r) => withAbsPath(paths.panelHome, r))
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "rename_note_directory",
    {
      title: "Rename Note Directory",
      description:
        "Rename a custom nested note subdirectory and update all indexed notes and subdirectories inside it. Root owner directories cannot be renamed.",
      inputSchema: {
        relDir: z.string().min(1).describe("Current relative directory under notes/ (e.g. 'library/old-name')."),
        newName: z.string().min(1).describe("New folder name (single directory segment).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async ({ relDir, newName }) => {
      try {
        const store = await getNotesStore();
        const directory = await store.renameDirectory(relDir.trim(), newName.trim());
        await syncSearchIndexAfterWrite();
        return jsonToolResult({ directory });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "update_session_metadata",
    {
      title: "Update Session Metadata",
      description:
        "Update or clear a session's panel-specific display title (userTitle) and/or summary in Agent Resume Panel's catalog without modifying native agent transcripts.",
      inputSchema: {
        provider: ProviderIdSchema.describe("Agent provider."),
        sessionId: z.string().min(1).describe("Agent session ID."),
        userTitle: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Panel-specific display title. Pass an empty string or null to clear the catalog override and fall back to the synced sessions.title (for panel-owned chat sessions or sessions previously renamed natively before catalog-only rename, this is the currently stored title)."
          ),
        summary: z.string().min(1).optional().describe("Session summary text."),
        summaryLanguage: z
          .string()
          .min(1)
          .optional()
          .describe("Optional BCP-47 language tag for summary (default 'auto').")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ provider, sessionId, userTitle, summary, summaryLanguage }) => {
      if (userTitle === undefined && summary === undefined) {
        return errorToolResult("Provide at least one of userTitle or summary.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }

      try {
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        const trimmedSessionId = sessionId.trim();
        if (userTitle !== undefined) {
          if (userTitle === null || !userTitle.trim()) {
            await clearUserTitleInCatalog(paths.catalogDbPath, provider, trimmedSessionId);
          } else {
            await setUserTitleInCatalog(paths.catalogDbPath, provider, trimmedSessionId, userTitle);
          }
        }
        if (summary !== undefined) {
          await setSessionSummaryInCatalog(
            paths.catalogDbPath,
            provider,
            trimmedSessionId,
            summaryLanguage?.trim() || "auto",
            summary
          );
        }
        await syncSearchIndexAfterWrite();
        const detail = await getCatalogSessionDetail(paths.catalogDbPath, provider, trimmedSessionId);
        return jsonToolResult({
          session: detail?.session ?? null,
          nativeHistoryModified: false
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "update_project",
    {
      title: "Update Indexed Project",
      description:
        "Update an indexed project's display alias and/or pinned state in Agent Resume Panel's catalog.",
      inputSchema: {
        projectId: z.string().optional().describe("Logical project ID (e.g. 'proj_...')."),
        projectPath: z.string().optional().describe("Indexed project directory path."),
        alias: z.string().optional().describe("New project display alias (pass empty string to clear)."),
        pinned: z.boolean().optional().describe("Pin or unpin the project.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ projectId, projectPath, alias, pinned }) => {
      const target = resolveProjectTargetInput({ projectId, projectPath });
      if (!target) {
        return errorToolResult("Provide either projectId or projectPath.");
      }
      if (alias === undefined && pinned === undefined) {
        return errorToolResult("Provide at least one of alias or pinned.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }

      try {
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        const resolvedProjectId = await resolveIndexedProjectId(paths.catalogDbPath, target);
        if (!resolvedProjectId) {
          return errorToolResult(`Indexed project not found for '${target}'.`);
        }
        if (alias !== undefined) {
          await setProjectAliasById(paths.catalogDbPath, resolvedProjectId, alias);
        }
        if (pinned !== undefined) {
          await setProjectPinnedInCatalog(paths.catalogDbPath, resolvedProjectId, pinned);
        }
        await syncSearchIndexAfterWrite();
        const project = await getProjectById(paths.catalogDbPath, resolvedProjectId);
        return jsonToolResult({ project });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "list_reports",
    {
      title: "List Reports",
      description:
        "List generated daily, weekly, or monthly reports stored in the panel catalog. Optionally filter by period type/key or a time window. Report content is omitted unless includeContent=true.",
      inputSchema: {
        type: z
          .enum(["day", "week", "month"])
          .optional()
          .describe("Report period type; requires key. Used to select that period's exact report."),
        key: z
          .string()
          .min(1)
          .optional()
          .describe("Period key matching type, e.g. 2026-12-22, 2026-W52, or 2026-12."),
        level: z
          .enum(["daily", "weekly", "monthly"])
          .optional()
          .describe("Optional report level filter when listing by time window."),
        fromMs: z
          .number()
          .optional()
          .describe("Window start (epoch ms, inclusive). Ignored when type+key are provided."),
        toMs: z
          .number()
          .optional()
          .describe("Window end (epoch ms, exclusive). Ignored when type+key are provided."),
        includeContent: z
          .boolean()
          .optional()
          .describe("Include full Markdown content in each report. Default false."),
        limit: z.number().int().min(1).max(200).optional().describe("Max reports to return. Default 50.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const type = input.type;
      const key = input.key?.trim();
      if (Boolean(type) !== Boolean(key)) {
        return errorToolResult("Provide both type and key, or neither.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      try {
        let fromMs = input.fromMs ?? 0;
        let toMs = input.toMs ?? Date.now() + 24 * 60 * 60 * 1000;
        let level = input.level;
        if (type && key) {
          const range = rangeForPeriod(type, key);
          if (!range) {
            return errorToolResult(`Invalid report period: ${type}:${key}`);
          }
          fromMs = range.fromMs;
          toMs = range.toMs;
          level = level ?? reportLevelForPeriod(type);
        }
        if (fromMs > toMs) {
          return errorToolResult("fromMs must be less than or equal to toMs.");
        }
        const entries = await listReportEntriesInRange(paths.catalogDbPath, fromMs, toMs, {
          ...(level ? { level } : {}),
          legacyDesktopDbPath: legacyDesktopDbPath(paths.panelHome)
        });
        const limit = input.limit ?? 50;
        const reports = entries.slice(0, limit).map((entry) => {
          const { content, ...metadata } = entry;
          return input.includeContent ? { ...metadata, content } : { ...metadata, contentLength: content.length };
        });
        return jsonToolResult({
          total: entries.length,
          limit,
          reports
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "get_report",
    {
      title: "Get Report",
      description:
        "Read one generated report's full Markdown content by report id (e.g. 'daily:2026-12-22') or by period type + key.",
      inputSchema: {
        id: z.string().min(1).optional().describe("Report id such as daily:2026-12-22 or weekly:2026-W52."),
        type: z.enum(["day", "week", "month"]).optional().describe("Report period type; requires key."),
        key: z.string().min(1).optional().describe("Period key matching type.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const reportId = input.id?.trim();
      const type = input.type;
      const key = input.key?.trim();
      if (!reportId && (!type || !key)) {
        return errorToolResult("Provide either id or both type and key.");
      }
      if (reportId && (type || key)) {
        return errorToolResult("Provide either id or type+key, not both.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      try {
        let resolvedId = reportId;
        if (!resolvedId && type && key) {
          const range = rangeForPeriod(type, key);
          if (!range) {
            return errorToolResult(`Invalid report period: ${type}:${key}`);
          }
          resolvedId = entryIdForPeriod(type, key);
        }
        const report = await getReportEntry(
          paths.catalogDbPath,
          resolvedId!,
          legacyDesktopDbPath(paths.panelHome)
        );
        if (!report) {
          return errorToolResult(`Report not found: ${resolvedId}`);
        }
        return jsonToolResult({ report });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "generate_report",
    {
      title: "Generate Period Report",
      description:
        "Generate and store a daily, weekly, or monthly Markdown work report from catalog sessions and sub-reports using the configured panel LLM. Optionally runs an offline catalog sync first when provider homes are configured.",
      inputSchema: {
        type: z.enum(["day", "week", "month"]).describe("Report period type."),
        key: z
          .string()
          .min(1)
          .describe("Period key, e.g. 2026-12-22 (day), 2026-W52 (week), or 2026-12 (month)."),
        format: z
          .object({
            preset: z.enum(["default", "concise", "detailed", "executive", "custom"]).optional(),
            customFormat: z.string().optional()
          })
          .optional()
          .describe("Optional report format overrides; defaults to panel settings."),
        sync: z
          .boolean()
          .optional()
          .describe("Sync catalog sessions from native homes before generating. Default true when sync options exist.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (input) => {
      const key = input.key.trim();
      const range = rangeForPeriod(input.type, key);
      if (!range) {
        return errorToolResult(`Invalid report period: ${input.type}:${key}`);
      }
      let syncWarning: string | undefined;
      if (input.sync !== false && paths.catalogSyncOptions) {
        try {
          await ensureExtensionCatalogSchema(paths.catalogDbPath);
          await syncAgentSessions({
            ...paths.catalogSyncOptions,
            dbPath: paths.catalogDbPath,
            panelHome: paths.panelHome,
            stalePolicy: "off"
          });
        } catch (error) {
          syncWarning = error instanceof Error ? error.message : String(error);
        }
      }
      try {
        const report = await generatePeriodReport({
          catalogDbPath: paths.catalogDbPath,
          panelHome: paths.panelHome,
          focusType: input.type,
          focusKey: key,
          formatConfig: input.format ? normalizeReportFormatConfig(input.format) : undefined
        });
        return jsonToolResult({ report, ...(syncWarning ? { syncWarning } : {}) });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  server.registerTool(
    "create_agent_plugin",
    {
      title: "Create Agent Resume Panel Plugin",
      description:
        "Generate an Agent Resume Panel plugin (manifest.json, deterministic SVG icon, and plugin.cjs hook scaffold) for a new coding agent. Writes to <panelHome>/plugins/<id>/<version>/ and marks it pending approval: it is NOT loaded or executed until the user trusts it in VS Code (or enables agentResume.plugins.autoApproveGenerated). Provide at least one capability (sync, cli, acp, mcp, hook, settings, capabilities) and a home spec when sync is enabled. Code plugins must keep the generated first-line marker and export { manifest, hooks }. Declarative capabilities: home {settingKey, defaultPath, envVar}, sync {kind:'jsonl', sessionsSubdir, cwdField, titleField}, cli {resumeTemplate, newSessionTemplate, handoffTemplate} using {id},{cwd},{prompt},{handoffFile}, acp {command,args,description,supportsHandoff,clientCapabilitiesMeta}, mcp {clientId,label,format,configPath,detectPaths}, hook {clientId,label,format,event,configPath,detectPaths} (format: 'json-claude-settings' | 'json-mcode-hooks' | 'json-agy-hooks' | 'json-alma-hooks' | 'pi-extension' | 'opencode-plugin'), settings, capabilities; set newSessionActionId to the command id consumed by project/editor new-session UI.",
      inputSchema: {
        id: z.string().optional().describe("Lowercase plugin id; derived from name when omitted."),
        name: z.string().min(1).describe("Display/name source for id derivation."),
        label: z.string().min(1).describe("Display label shown in UI."),
        newSessionActionId: z.string().optional().describe("Optional command id used by project/editor new-session UI; defaults to newExternalSession.<id>."),
        description: z.string().optional(),
        version: z.string().optional().describe("Semver, default 1.0.0."),
        aliases: z.array(
          z.object({
            match: z.enum(["includes", "word"]),
            token: z.string().min(1)
          })
        ).optional(),
        home: z.object({
          settingKey: z.string().min(1),
          defaultPath: z.string().min(1),
          envVar: z.string().optional()
        }).optional(),
        sync: z.object({
          kind: z.literal("jsonl"),
          sessionsSubdir: z.string().optional(),
          cwdField: z.string().optional(),
          titleField: z.string().optional()
        }).optional(),
        cli: z.object({
          resumeTemplate: z.string().optional(),
          newSessionTemplate: z.string().optional(),
          handoffTemplate: z.string().optional(),
          resumeUnsupportedMessage: z.string().optional()
        }).optional(),
        acp: z.object({
          command: z.string().min(1),
          args: z.array(z.string()).optional(),
          description: z.string().optional(),
          supportsHandoff: z.boolean().optional(),
          clientCapabilitiesMeta: z.record(z.string(), z.unknown()).optional(),
          labelKey: z.string().optional(),
          descriptionKey: z.string().optional(),
          settingsTitleKey: z.string().optional(),
          settingsDescriptionKey: z.string().optional(),
          settingsCommandDescriptionKey: z.string().optional(),
          settingsArgsDescriptionKey: z.string().optional()
        }).optional(),
        mcp: z.object({
          clientId: z.string().optional(),
          label: z.string().optional(),
          format: z.enum(["json-mcpServers", "json-vscode-servers", "json-opencode", "toml-mcp_servers"]).optional(),
          configPath: z.string().optional(),
          detectPaths: z.array(z.string()).optional()
        }).optional(),
        hook: z.object({
          clientId: z.string().optional(),
          label: z.string().optional(),
          format: z.enum(["json-claude-settings", "json-mcode-hooks", "json-agy-hooks", "json-alma-hooks", "pi-extension", "opencode-plugin"]).optional(),
          event: z.string().optional(),
          configPath: z.string().optional(),
          detectPaths: z.array(z.string()).optional(),
          order: z.number().optional()
        }).optional(),
        settings: z.array(
          z.object({
            key: z.string().min(1),
            settingKey: z.string().optional(),
            kind: z.enum(["showArchived", "showSubagent", "custom"]),
            defaultValue: z.union([z.boolean(), z.string()]),
            label: z.string().optional(),
            description: z.string().optional()
          })
        ).optional(),
        capabilities: z.object({
          sync: z.boolean().optional(),
          resume: z.boolean().optional(),
          newSession: z.boolean().optional(),
          preview: z.boolean().optional(),
          rename: z.boolean().optional(),
          handoffCli: z.boolean().optional(),
          handoffAcp: z.boolean().optional(),
          handoffCustomChannel: z.string().optional()
        }).optional()
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (input) => {
      try {
        const written = await writeGeneratedExternalPlugin(paths.panelHome, input);
        return jsonToolResult({
          status: "pending-approval",
          manifest: {
            id: written.manifest.id,
            version: written.manifest.version,
            label: written.manifest.label,
            capabilities: written.manifest.capabilities
          },
          dir: written.dir,
          files: written.files,
          nextStep:
            "Trust the plugin in Agent Resume Panel (VS Code: Plugins/approval prompt or agentResume.plugins.autoApproveGenerated=true), then reload the window so it can be loaded."
        });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  return server;
}
