import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAcpSessionRecords, type AcpSessionStoreRecord } from "./acp/store";
import { AgentSession, AgentProvider } from "./catalog/types";
import { ensureExtensionCatalogSchema } from "./catalog/db";
import { syncAcpRecordsIntoCatalog, type AcpCatalogRecordInput } from "./catalog/acpCatalog";
import { reconcileProjectsFromSessions } from "./catalog/projects";
import { escapeSqlLiteral, runSqliteJson, runSqliteReadOnlyJson, runSqliteTransaction } from "./sqlite";
import { candidateAgyRoots } from "./transcript/agyRoots";
import { listJsonlFiles, findFilesByName } from "./transcript/fs";
import { repairOmpTitleOverflowFile } from "./transcript/ompTitleOverflow";
import { findCursorTranscriptFile, listCursorChatMetaEntries, readCursorChatMeta } from "./transcript/cursor";
import { providerRegistry } from "./providers";
import type { AgentSettingValue, ResolvedPluginSettings } from "./providers";

export type SyncableAgentProvider = Exclude<AgentProvider, "chat">;
export type SessionSyncStalePolicy = "off" | "purge";

export interface AgentSessionSyncOptions {
  dbPath: string;
  panelHome: string;
  stalePolicy: SessionSyncStalePolicy;
  pluginSettings: ResolvedPluginSettings;
}

export interface AgentSessionProviderSyncResult {
  provider: SyncableAgentProvider;
  status: "ok" | "warning" | "error";
  sessionCount: number;
  warning?: string;
  syncedAt: number;
}

export interface AgentSessionSyncResult {
  sessions: AgentSession[];
  sessionCount: number;
  providers: AgentSessionProviderSyncResult[];
  warnings: string[];
  syncedAt: number;
}

interface LoadedSession extends AgentSession {
  transcriptKind?: string;
  transcriptRefs?: string;
  sourceSig?: string;
}

interface CatalogSessionSnapshotRow {
  provider: string;
  agent_session_id: string;
  title: string;
  project_path: string;
  native_project_path: string | null;
  updated_at_ms: number;
  archived: number;
  message_count: number | null;
  model: string | null;
  branch: string | null;
  source: string | null;
  transcript_kind: string | null;
  transcript_refs: string | null;
  source_sig: string | null;
}

interface CatalogSyncSnapshot {
  byKey: Map<string, CatalogSessionSnapshotRow>;
  bySourceSig: Map<string, CatalogSessionSnapshotRow>;
  idsByProvider: Map<string, Set<string>>;
}

interface ProviderLoadResult {
  provider: SyncableAgentProvider;
  sessions: LoadedSession[];
  excludedSessionIds?: string[];
  excludedSubagentIds?: string[];
  warning?: string;
  failed?: boolean;
  missingHome?: boolean;
}

interface AgentSessionLoadDetails {
  result: AgentSessionSyncResult;
  excludedAcpSessionIdsByProvider: Map<SyncableAgentProvider, Set<string>>;
  excludedSubagentIdsByProvider: Map<SyncableAgentProvider, Set<string>>;
  missingHomeProviders: ReadonlySet<SyncableAgentProvider>;
}

function getSyncableProviderIds(): SyncableAgentProvider[] {
  return providerRegistry.syncable().map((p) => p.manifest.id as SyncableAgentProvider);
}
const listCache = new Map<string, { expiresAt: number; value: string[] }>();
const codexOriginatorCache = new Map<string, { mtimeMs: number; size: number; value?: string }>();
/** Last-seen stat signature + parsed sessions of external sqlite DBs (opencode/alma); unchanged DBs skip the query. */
const externalDbSigCache = new Map<string, { sig: string; filterKey: string; sessions: LoadedSession[] }>();
const syncTasks = new Map<string, Promise<AgentSessionSyncResult>>();
const BATCH_SIZE = 80;
const FILE_IO_CONCURRENCY = 16;
const SOURCE_SIG_VERSION = "v1";
const CODEX_ACP_ORIGINATOR = "@agentclientprotocol/codex-acp";
const CODEX_SESSION_META_READ_LIMIT = 256 * 1024;

export async function loadAllAgentSessions(options: AgentSessionSyncOptions): Promise<AgentSessionSyncResult> {
  return (await loadAllAgentSessionDetails(options)).result;
}

function providerHome(provider: SyncableAgentProvider, options: AgentSessionSyncOptions): string {
  return options.pluginSettings.homes[provider] ?? providerRegistry.resolveHome(provider) ?? "";
}

function providerOption(
  options: AgentSessionSyncOptions,
  provider: SyncableAgentProvider,
  key: string
): AgentSettingValue | undefined {
  return options.pluginSettings.options[provider]?.[key];
}

function providerBooleanOption(
  options: AgentSessionSyncOptions,
  provider: SyncableAgentProvider,
  key: string
): boolean {
  const value = providerOption(options, provider, key);
  return value === true || value === "true";
}

function applyGenericSessionFilters(
  provider: SyncableAgentProvider,
  sessions: LoadedSession[],
  options: AgentSessionSyncOptions
): LoadedSession[] {
  const defs = providerRegistry.get(provider)?.manifest.settings ?? [];
  if (defs.length === 0) {
    return sessions;
  }
  let filtered = sessions;
  for (const def of defs) {
    const value = options.pluginSettings.options[provider]?.[def.key] ?? def.defaultValue;
    if (def.kind === "showArchived" && value === false) {
      filtered = filtered.filter((entry) => !entry.archived);
    } else if (def.kind === "showSubagent" && value === false) {
      filtered = filtered.filter(
        (entry) => !String(entry.source ?? "").toLowerCase().includes("subagent")
      );
    }
  }
  return filtered;
}

async function loadAllAgentSessionDetails(
  options: AgentSessionSyncOptions,
  snapshot?: CatalogSyncSnapshot
): Promise<AgentSessionLoadDetails> {
  const syncedAt = Date.now();
  const syncableProviders = getSyncableProviderIds();
  const knownAcpSessionIdsByProvider = await loadKnownAcpSessionIdsByProvider(options.panelHome);
  const knownCodexAcpSessionIds = knownAcpSessionIdsByProvider.get("codex") ?? new Set<string>();
  const settled = await Promise.all(
    syncableProviders.map(async (provider) => {
      try {
        return await loadProvider(provider, options, knownCodexAcpSessionIds, snapshot);
      } catch (error) {
        return {
          provider,
          sessions: [],
          warning: `${label(provider)} scan failed. ${formatError(error)}`,
          failed: true
        };
      }
    })
  );
  const longChatWorkspaceDir = path.resolve(options.panelHome, "long-chat");
  const excludedAcpSessionIdsByProvider = new Map<SyncableAgentProvider, Set<string>>();
  for (const [provider, ids] of knownAcpSessionIdsByProvider) {
    excludedAcpSessionIdsByProvider.set(provider, new Set(ids));
  }
  const excludedSubagentIdsByProvider = new Map<SyncableAgentProvider, Set<string>>();
  const filteredSettled = settled.map((item) => {
    if ("excludedSessionIds" in item && item.excludedSessionIds?.length) {
      let set = excludedAcpSessionIdsByProvider.get(item.provider);
      if (!set) {
        set = new Set<string>();
        excludedAcpSessionIdsByProvider.set(item.provider, set);
      }
      for (const id of item.excludedSessionIds) {
        set.add(id);
      }
    }
    if ("excludedSubagentIds" in item && item.excludedSubagentIds?.length) {
      let set = excludedSubagentIdsByProvider.get(item.provider);
      if (!set) {
        set = new Set<string>();
        excludedSubagentIdsByProvider.set(item.provider, set);
      }
      for (const id of item.excludedSubagentIds) {
        set.add(id);
      }
    }
    for (const entry of item.sessions) {
      if (entry.projectPath && path.resolve(entry.projectPath) === longChatWorkspaceDir) {
        let set = excludedAcpSessionIdsByProvider.get(item.provider);
        if (!set) {
          set = new Set<string>();
          excludedAcpSessionIdsByProvider.set(item.provider, set);
        }
        set.add(entry.id);
      }
    }
    const excluded = excludedAcpSessionIdsByProvider.get(item.provider);
    const withoutAcp =
      !excluded || excluded.size === 0 || item.sessions.length === 0
        ? item.sessions
        : item.sessions.filter((entry) => !excluded.has(entry.id));
    return {
      ...item,
      sessions: applyGenericSessionFilters(item.provider, withoutAcp, options)
    };
  });
  const sessions = filteredSettled
    .flatMap((item) => item.sessions)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const providers = filteredSettled.map((item) => ({
    provider: item.provider,
    status: "failed" in item && item.failed ? "error" as const : item.warning ? "warning" as const : "ok" as const,
    sessionCount: sessions.filter((session) => session.provider === item.provider).length,
    warning: item.warning,
    syncedAt
  }));
  return {
    result: {
      sessions,
      sessionCount: sessions.length,
      providers,
      warnings: providers.flatMap((item) => item.warning ? [item.warning] : []),
      syncedAt
    },
    excludedAcpSessionIdsByProvider,
    excludedSubagentIdsByProvider,
    missingHomeProviders: new Set(
      filteredSettled
        .filter((item) => "missingHome" in item && item.missingHome)
        .map((item) => item.provider)
    )
  };
}

export function syncAgentSessions(options: AgentSessionSyncOptions): Promise<AgentSessionSyncResult> {
  const key = `${options.dbPath}\0${JSON.stringify(options)}`;
  const existing = syncTasks.get(key);
  if (existing) return existing;
  const task = performSync(options).finally(() => syncTasks.delete(key));
  syncTasks.set(key, task);
  return task;
}

async function loadCatalogSyncSnapshot(dbPath: string): Promise<CatalogSyncSnapshot> {
  const byKey = new Map<string, CatalogSessionSnapshotRow>();
  const bySourceSig = new Map<string, CatalogSessionSnapshotRow>();
  const idsByProvider = new Map<string, Set<string>>();
  const rows = await runSqliteJson<CatalogSessionSnapshotRow>(
    dbPath,
    `SELECT provider, agent_session_id, title, project_path, native_project_path, updated_at_ms,
            archived, message_count, model, branch, source, transcript_kind, transcript_refs, source_sig
     FROM sessions;`
  );
  for (const row of rows) {
    byKey.set(`${row.provider}\0${row.agent_session_id}`, row);
    if (row.source_sig) {
      bySourceSig.set(`${row.provider}\0${row.source_sig}`, row);
    }
    let set = idsByProvider.get(row.provider);
    if (!set) {
      set = new Set<string>();
      idsByProvider.set(row.provider, set);
    }
    set.add(row.agent_session_id);
  }
  return { byKey, bySourceSig, idsByProvider };
}

function isCatalogRowUnchanged(prev: CatalogSessionSnapshotRow, next: LoadedSession): boolean {
  const nextUpdatedAt = Math.floor(next.updatedAt || 0);
  const nextArchived = next.archived ? 1 : 0;
  const nextMessageCount =
    next.messageCount != null && Number.isFinite(next.messageCount) ? Math.floor(next.messageCount) : null;
  return (
    prev.title === next.title &&
    prev.native_project_path === next.projectPath &&
    Number(prev.updated_at_ms || 0) === nextUpdatedAt &&
    (prev.archived ? 1 : 0) === nextArchived &&
    (prev.message_count ?? null) === nextMessageCount &&
    (prev.model ?? null) === (next.model ?? null) &&
    (prev.branch ?? null) === (next.branch ?? null) &&
    (prev.source ?? null) === (next.source ?? null) &&
    (prev.transcript_kind ?? null) === (next.transcriptKind ?? null) &&
    (prev.transcript_refs ?? null) === (next.transcriptRefs ?? null) &&
    (prev.source_sig ?? null) === (next.sourceSig ?? null)
  );
}

function snapshotRowToLoadedSession(row: CatalogSessionSnapshotRow): LoadedSession {
  return {
    provider: row.provider as SyncableAgentProvider,
    id: row.agent_session_id,
    title: row.title,
    projectPath: row.native_project_path || row.project_path || os.homedir(),
    updatedAt: Number(row.updated_at_ms || 0),
    archived: Boolean(row.archived),
    messageCount: row.message_count != null ? Number(row.message_count) : undefined,
    model: row.model ?? undefined,
    branch: row.branch ?? undefined,
    source: row.source ?? undefined,
    transcriptKind: row.transcript_kind ?? undefined,
    transcriptRefs: row.transcript_refs ?? undefined,
    sourceSig: row.source_sig ?? undefined
  };
}

async function performSync(options: AgentSessionSyncOptions): Promise<AgentSessionSyncResult> {
  listCache.clear();
  await ensureExtensionCatalogSchema(options.dbPath);
  const snapshot = await loadCatalogSyncSnapshot(options.dbPath);
  const { result, excludedAcpSessionIdsByProvider, excludedSubagentIdsByProvider, missingHomeProviders } = await loadAllAgentSessionDetails(options, snapshot);
  const loaded = result.sessions as LoadedSession[];
  const stalePolicy = normalizeStalePolicy(options.stalePolicy);
  const syncStateStatements: string[] = [];
  for (const providerResult of result.providers) {
    const providerSessions = loaded.filter((session) => session.provider === providerResult.provider);
    if (providerResult.status !== "error") {
      const dirtySessions = providerSessions.filter((item) => {
        const prev = snapshot.byKey.get(`${item.provider}\0${item.id}`);
        return !prev || !isCatalogRowUnchanged(prev, item);
      });
      if (dirtySessions.length > 0) {
        await upsertProvider(options.dbPath, dirtySessions, result.syncedAt);
      }
      if (!missingHomeProviders.has(providerResult.provider)) {
        const activeIds = new Set(providerSessions.map((item) => item.id));
        await applyProviderStalePolicy(
          options.dbPath,
          providerResult.provider,
          stalePolicy,
          activeIds,
          snapshot.idsByProvider.get(providerResult.provider)
        );
      }
    }
    syncStateStatements.push(syncStateStatement(providerResult));
  }
  if (syncStateStatements.length > 0) {
    await runSqliteTransaction(options.dbPath, syncStateStatements);
  }
  if (stalePolicy === "purge") {
    const activeProviderIds = new Set<string>(result.providers.map((p) => p.provider));
    for (const [providerId, existingIds] of snapshot.idsByProvider) {
      if (providerId === "chat" || activeProviderIds.has(providerId) || providerRegistry.has(providerId)) {
        continue;
      }
      await applyProviderStalePolicy(
        options.dbPath,
        providerId as SyncableAgentProvider,
        stalePolicy,
        new Set(),
        existingIds
      );
    }
  }
  await deleteAcpCatalogDuplicates(
    options.dbPath,
    excludedAcpSessionIdsByProvider,
    path.resolve(options.panelHome, "long-chat")
  );
  await deleteFilteredSubagents(
    options.dbPath,
    options,
    result.providers,
    missingHomeProviders,
    excludedSubagentIdsByProvider
  );

  // ACP chats: dual-index into catalog from panelHome/acp JSONL (messages stay file-backed).
  try {
    const acpRecords = await loadAcpCatalogRecords(options.panelHome);
    const acpCount = await syncAcpRecordsIntoCatalog(
      options.dbPath,
      options.panelHome,
      acpRecords,
      result.syncedAt
    );
    if (acpCount > 0) {
      result.sessionCount += acpCount;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.warnings.push(`ACP catalog sync failed. ${message}`);
  }

  try {
    await reconcileProjectsFromSessions(options.dbPath);
  } catch (error) {
    // Project reconcile must not fail session sync; surface via warning list.
    const message = error instanceof Error ? error.message : String(error);
    result.warnings.push(`Project reconcile failed. ${message}`);
  }
  return result;
}

/** Read panelHome/acp/sessions.jsonl into catalog upsert inputs. */
async function loadAcpCatalogRecords(panelHome: string): Promise<AcpCatalogRecordInput[]> {
  const file = path.join(panelHome, "acp", "sessions.jsonl");
  if (!(await fileExists(file))) {
    return [];
  }
  let raw = "";
  try {
    raw = await readTextFile(file);
  } catch {
    return [];
  }
  const byId = new Map<string, AcpCatalogRecordInput>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as {
        id?: string;
        title?: string;
        projectPath?: string;
        provider?: string;
        source?: string;
        updatedAt?: number;
        messageCount?: number;
      };
      if (!row.id) continue;
      byId.set(row.id, {
        id: row.id,
        title: row.title || row.id,
        projectPath: row.projectPath || panelHome,
        acpProvider: row.provider || providerRegistry.defaultAcpProviderId(),
        source: row.source || undefined,
        updatedAt: Number(row.updatedAt) || Date.now(),
        messageCount: row.messageCount,
        model: row.provider || undefined
      });
    } catch {
      /* skip malformed */
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

type BuiltinSyncLoader = (
  options: AgentSessionSyncOptions,
  knownCodexAcpSessionIds: ReadonlySet<string>,
  snapshot?: CatalogSyncSnapshot
) => Promise<ProviderLoadResult>;

const builtinSyncLoaders = new Map<string, BuiltinSyncLoader>([
  ["codex", (options, knownCodexAcpSessionIds) => loadCodex(options, knownCodexAcpSessionIds)],
  ["claude", (options, _known, snapshot) =>
    loadClaude(providerHome("claude", options), providerBooleanOption(options, "claude", "showSubagentClaude"), snapshot)],
  ["agy", async (options) => ({ provider: "agy", sessions: await loadAgy(providerHome("agy", options)) })],
  ["grok", (options, _known, snapshot) =>
    loadGrok(providerHome("grok", options), providerBooleanOption(options, "grok", "showSubagentGrok"), snapshot)],
  ["opencode", (options, _known, snapshot) => loadOpenCode(options, snapshot)],
  ["pi", (options, _known, snapshot) =>
    loadPi(providerHome("pi", options), providerBooleanOption(options, "pi", "showSubagentPi"), snapshot)],
  ["prime", (options, _known, snapshot) =>
    loadPrime(providerHome("prime", options), providerBooleanOption(options, "prime", "showSubagentPrime"), snapshot)],
  ["omp", (options, _known, snapshot) =>
    loadJsonlSessions("omp", providerHome("omp", options), providerBooleanOption(options, "omp", "showSubagentOmp"), snapshot)],
  ["cursor", async (options, _known, snapshot) => ({ provider: "cursor", sessions: await loadCursor(providerHome("cursor", options), snapshot) })],
  ["cursor-ide", async (options) => ({ provider: "cursor-ide", sessions: await loadCursorIde(options) })],
  ["alma", (options, _known, snapshot) => loadAlma(options, snapshot)]
]);

async function loadProvider(
  provider: SyncableAgentProvider,
  options: AgentSessionSyncOptions,
  knownCodexAcpSessionIds: ReadonlySet<string>,
  snapshot?: CatalogSyncSnapshot
): Promise<ProviderLoadResult> {
  const home = providerHome(provider, options);
  if (!await fileExists(home)) {
    const configured = isConfiguredAgentHome(provider, options);
    return {
      provider,
      sessions: [],
      warning: configured ? `${label(provider)} data directory not found at ${home}.` : undefined,
      failed: false,
      missingHome: true
    };
  }
  const plugin = providerRegistry.get(provider);
  if (plugin?.hooks.sync) {
    const res = await plugin.hooks.sync({
      homePath: home,
      panelHome: options.panelHome,
      options: options.pluginSettings.options[provider] ?? {},
      knownAcpSessionIds: knownCodexAcpSessionIds
    });
    return {
      ...res,
      provider
    };
  }
  const builtinLoader = builtinSyncLoaders.get(provider);
  if (builtinLoader) {
    return builtinLoader(options, knownCodexAcpSessionIds, snapshot);
  }
  return { provider, sessions: [] };
}

async function upsertProvider(dbPath: string, sessions: LoadedSession[], syncTime: number): Promise<void> {
  if (sessions.length === 0) return;
  const statements: string[] = [];
  for (const session of sessions) {
    statements.push(`INSERT INTO sessions (
      provider, agent_session_id, title, project_path, native_project_path, updated_at_ms, archived, message_count, model, branch,
      source, hidden, last_synced_at_ms, transcript_kind, transcript_refs, source_sig
    ) VALUES (${sql(session.provider)}, ${sql(session.id)}, ${sql(session.title)}, ${sql(session.projectPath)}, ${sql(session.projectPath)},
      ${Math.floor(session.updatedAt || 0)}, ${session.archived ? 1 : 0}, ${numberOrNull(session.messageCount)},
      ${nullable(session.model)}, ${nullable(session.branch)}, ${nullable(session.source)}, 0, ${syncTime},
      ${nullable(session.transcriptKind)}, ${nullable(session.transcriptRefs)}, ${nullable(session.sourceSig)})
    ON CONFLICT(provider, agent_session_id) DO UPDATE SET
      title=excluded.title,
      native_project_path=excluded.project_path,
      project_path=CASE
        WHEN IFNULL(sessions.native_project_path, sessions.project_path) = sessions.project_path
        THEN excluded.project_path
        ELSE sessions.project_path
      END,
      updated_at_ms=excluded.updated_at_ms,
      archived=excluded.archived, message_count=excluded.message_count, model=excluded.model,
      branch=excluded.branch, source=excluded.source, last_synced_at_ms=excluded.last_synced_at_ms,
      transcript_kind=excluded.transcript_kind, transcript_refs=excluded.transcript_refs,
      source_sig=excluded.source_sig`);
  }
  await runSqliteTransaction(dbPath, statements);
}

function normalizeStalePolicy(value: SessionSyncStalePolicy | "hide" | undefined): SessionSyncStalePolicy {
  return value === "purge" ? "purge" : "off";
}

async function applyProviderStalePolicy(
  dbPath: string,
  provider: SyncableAgentProvider,
  policy: SessionSyncStalePolicy,
  activeIds: ReadonlySet<string>,
  existingIds: ReadonlySet<string> | undefined
): Promise<void> {
  // Some providers' local stores may omit history during a partial read while the app is running.
  // Never let such a partial read purge prior catalog rows.
  const preserveStale = providerRegistry.get(provider)?.manifest.preserveStaleSync === true;
  if (policy !== "purge" || preserveStale || !existingIds?.size) {
    return;
  }
  const staleIds: string[] = [];
  for (const id of existingIds) {
    if (!activeIds.has(id)) {
      staleIds.push(id);
    }
  }
  if (staleIds.length === 0) return;
  const statements: string[] = [];
  for (let i = 0; i < staleIds.length; i += BATCH_SIZE) {
    const ids = staleIds.slice(i, i + BATCH_SIZE).map(sql).join(",");
    statements.push(`DELETE FROM sessions WHERE provider=${sql(provider)} AND agent_session_id IN (${ids})`);
  }
  await runSqliteTransaction(dbPath, statements);
}

function syncStateStatement(result: AgentSessionProviderSyncResult): string {
  return `INSERT INTO sync_state(provider,last_sync_at_ms)
    VALUES(${sql(result.provider)},${result.syncedAt})
    ON CONFLICT(provider) DO UPDATE SET last_sync_at_ms=excluded.last_sync_at_ms`;
}

async function loadKnownAcpSessionIdsByProvider(
  panelHome: string
): Promise<Map<SyncableAgentProvider, Set<string>>> {
  const records = await loadAcpSessionRecords<AcpSessionStoreRecord>(panelHome);
  const byProvider = new Map<SyncableAgentProvider, Set<string>>();
  for (const record of records) {
    const provider = record.provider as SyncableAgentProvider;
    const sessionId = record.acpSessionId?.trim();
    if (!providerRegistry.get(provider)?.manifest.capabilities.sync || !sessionId) {
      continue;
    }
    let set = byProvider.get(provider);
    if (!set) {
      set = new Set<string>();
      byProvider.set(provider, set);
    }
    set.add(sessionId);
  }
  return byProvider;
}

async function deleteAcpCatalogDuplicates(
  dbPath: string,
  excludedByProvider: ReadonlyMap<SyncableAgentProvider, ReadonlySet<string>>,
  longChatWorkspaceDir?: string
): Promise<void> {
  const statements: string[] = [];
  for (const [provider, sessionIds] of excludedByProvider) {
    const uniqueIds = [...new Set([...sessionIds].map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) continue;
    for (let i = 0; i < uniqueIds.length; i += BATCH_SIZE) {
      const ids = uniqueIds.slice(i, i + BATCH_SIZE).map(sql).join(",");
      statements.push(`DELETE FROM sessions WHERE provider=${sql(provider)} AND agent_session_id IN (${ids})`);
    }
  }
  if (longChatWorkspaceDir) {
    statements.push(
      `DELETE FROM sessions WHERE provider != 'chat' AND (project_path=${sql(longChatWorkspaceDir)} OR native_project_path=${sql(longChatWorkspaceDir)})`
    );
  }
  if (statements.length === 0) return;
  await runSqliteTransaction(dbPath, statements);
}

function isSubagentHiddenForProvider(
  provider: SyncableAgentProvider,
  options: AgentSessionSyncOptions
): boolean {
  const subagentSetting = providerRegistry
    .get(provider)
    ?.manifest.settings?.find((s) => s.kind === "showSubagent");
  if (!subagentSetting) {
    return false;
  }
  const value =
    options.pluginSettings.options[provider]?.[subagentSetting.key] ?? subagentSetting.defaultValue;
  return !(value === true);
}

async function deleteFilteredSubagents(
  dbPath: string,
  options: AgentSessionSyncOptions,
  providers: readonly AgentSessionProviderSyncResult[],
  missingHomeProviders: ReadonlySet<SyncableAgentProvider>,
  excludedSubagentIdsByProvider: ReadonlyMap<SyncableAgentProvider, ReadonlySet<string>>
): Promise<void> {
  const statements: string[] = [];
  for (const providerResult of providers) {
    const { provider } = providerResult;
    if (providerResult.status === "error" || missingHomeProviders.has(provider)) {
      continue;
    }
    if (!isSubagentHiddenForProvider(provider, options)) {
      continue;
    }
    statements.push(
      `DELETE FROM sessions WHERE provider=${sql(provider)} AND LOWER(COALESCE(source, '')) LIKE '%subagent%'`
    );
    const excludedIds = excludedSubagentIdsByProvider.get(provider);
    if (excludedIds?.size) {
      const uniqueIds = [...new Set([...excludedIds].map((id) => id.trim()).filter(Boolean))];
      for (let i = 0; i < uniqueIds.length; i += BATCH_SIZE) {
        const ids = uniqueIds.slice(i, i + BATCH_SIZE).map(sql).join(",");
        statements.push(`DELETE FROM sessions WHERE provider=${sql(provider)} AND agent_session_id IN (${ids})`);
      }
    }
  }
  if (statements.length === 0) return;
  await runSqliteTransaction(dbPath, statements);
}

function indexCodexRollouts(files: string[]): Map<string, string[]> {
  const bySessionId = new Map<string, string[]>();
  for (const file of files) {
    const match = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
    const sessionId = match?.[1];
    if (!sessionId) continue;
    const existing = bySessionId.get(sessionId) ?? [];
    existing.push(file);
    bySessionId.set(sessionId, existing);
  }
  return bySessionId;
}

async function isCodexAcpRollout(source: unknown, files: string[]): Promise<boolean> {
  if (source !== "vscode" && source !== "unknown" && source !== "appServer") {
    return false;
  }
  for (const file of files) {
    if (await readCodexRolloutOriginator(file) === CODEX_ACP_ORIGINATOR) {
      return true;
    }
  }
  return false;
}

async function readCodexRolloutOriginator(file: string): Promise<string | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    const stat = await fs.stat(file);
    const cached = codexOriginatorCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }
    handle = await fs.open(file, "r");
    const buffer = Buffer.alloc(CODEX_SESSION_META_READ_LIMIT);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (!bytesRead) return undefined;
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const newline = text.indexOf("\n");
    if (newline < 0 && bytesRead === buffer.length) return undefined;
    const firstLine = (newline >= 0 ? text.slice(0, newline) : text).trim();
    if (!firstLine) return undefined;
    const row = JSON.parse(firstLine) as {
      type?: unknown;
      payload?: { originator?: unknown };
    };
    const originator = row.type === "session_meta" && typeof row.payload?.originator === "string"
      ? row.payload.originator
      : undefined;
    codexOriginatorCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value: originator });
    return originator;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

async function loadCodex(
  options: AgentSessionSyncOptions,
  knownAcpSessionIds: ReadonlySet<string>
): Promise<ProviderLoadResult> {
  const codexHome = providerHome("codex", options);
  const dbFiles = (await safeReadDir(codexHome)).filter((name) => /^state_\d+\.sqlite$/.test(name));
  const stats = await Promise.all(dbFiles.map(async (name) => ({ file: path.join(codexHome, name), mtime: await mtime(path.join(codexHome, name)) })));
  const dbPath = stats.sort((a, b) => b.mtime - a.mtime)[0]?.file;
  if (!dbPath) {
    const rows = await readJsonLinesSafe<{ id?: string; thread_name?: string; updated_at?: string }>(path.join(codexHome, "session_index.jsonl"));
    return { provider: "codex", warning: rows.length ? "Codex state database was not found; used session_index.jsonl." : "Codex state database and session index were not found.", failed: !rows.length,
      excludedSessionIds: [...knownAcpSessionIds],
      sessions: rows.filter((row) => row.id && !knownAcpSessionIds.has(row.id)).map((row) => session("codex", row.id!, row.thread_name || row.id!, os.homedir(), Date.parse(row.updated_at || "") || 0)) };
  }
  const showArchived = providerBooleanOption(options, "codex", "showArchivedCodex");
  const showSubagent = providerBooleanOption(options, "codex", "showSubagentCodex");
  const columns = await runSqliteJson<{ name?: string }>(dbPath, "PRAGMA table_info(threads);");
  const hasRolloutPath = columns.some((column) => column.name === "rollout_path");
  const clauses = [!showArchived ? "archived=0" : "", !showSubagent ? "(source IS NULL OR instr(source,'subagent')=0)" : ""].filter(Boolean);
  const selectCols = hasRolloutPath
    ? "id,title,cwd,updated_at_ms,updated_at,model,git_branch,archived,source,preview,first_user_message,rollout_path"
    : "id,title,cwd,updated_at_ms,updated_at,model,git_branch,archived,source,preview,first_user_message";
  const rows = await runSqliteJson<any>(dbPath, `SELECT ${selectCols} FROM threads ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY coalesce(updated_at_ms,updated_at*1000) DESC`);

  let rolloutsPromise: Promise<{ files: string[]; bySessionId: Map<string, string[]> }> | undefined;
  const loadRolloutIndex = () => {
    if (!rolloutsPromise) {
      rolloutsPromise = cachedFiles(`codex:${codexHome}`, async () => [
        ...await listJsonlFiles(path.join(codexHome, "sessions")),
        ...await listJsonlFiles(path.join(codexHome, "archived_sessions"))
      ]).then((files) => ({ files, bySessionId: indexCodexRollouts(files) }));
    }
    return rolloutsPromise;
  };

  const excludedSessionIds = new Set(knownAcpSessionIds);
  const sessions: LoadedSession[] = [];
  for (const row of rows.filter((entry) => entry.id)) {
    let files: string[] = [];
    if (typeof row.rollout_path === "string" && row.rollout_path.trim() && await fileExists(row.rollout_path.trim())) {
      files = [row.rollout_path.trim()];
    } else {
      const idx = await loadRolloutIndex();
      files = idx.bySessionId.get(row.id)
        ?? idx.files.filter((file) => path.basename(file).includes(row.id));
    }
    if (excludedSessionIds.has(row.id) || await isCodexAcpRollout(row.source, files)) {
      excludedSessionIds.add(row.id);
      continue;
    }
    sessions.push(session("codex", row.id, first(row.title, row.preview, row.first_user_message, row.id), first(row.cwd, os.homedir()), Number(row.updated_at_ms ?? ((row.updated_at || 0) * 1000)), {
      model: row.model || undefined, branch: row.git_branch || undefined, source: row.source || undefined, archived: !!row.archived,
      transcriptKind: files.length ? "jsonl" : "unavailable", transcriptRefs: JSON.stringify(files.length ? { kind: "jsonl", paths: files } : { kind: "unavailable", reason: "Codex rollout file not indexed" })
    }));
  }
  return { provider: "codex", sessions, excludedSessionIds: [...excludedSessionIds] };
}

async function loadClaude(home: string, showSubagents: boolean, snapshot?: CatalogSyncSnapshot): Promise<ProviderLoadResult> {
  const byId = new Map<string, LoadedSession>();
  const excludedSubagentIds: string[] = [];
  for (const row of await readJsonLinesSafe<any>(path.join(home, "history.jsonl"))) if (row.sessionId) mergeLatest(byId, session("claude", row.sessionId, clean(row.display) || row.sessionId, row.project || os.homedir(), Number(row.timestamp || 0), { source: "history" }));
  const files = await cachedFiles(`claude:${home}`, () => listJsonlFiles(path.join(home, "projects")));
  // Merge in file order: mergeLatest breaks equal-updatedAt ties by merge order.
  const fileResults = await mapWithConcurrency(files, FILE_IO_CONCURRENCY, async (file): Promise<LoadedSession | undefined> => {
    const rawSig = await fileStatSignature(file);
    const fileSig = rawSig ? `claude:sub=${showSubagents ? 1 : 0}|${rawSig}` : undefined;
    const cached = fileSig ? snapshot?.bySourceSig.get(`claude\0${fileSig}`) : undefined;
    if (cached) {
      return snapshotRowToLoadedSession(cached);
    }
    // Prefer the first transcript cwd (session start workspace). Claude Code rewrites later
    // rows' cwd after Bash `cd`, so last-cwd would mis-file monorepo sessions under subdirs.
    const rows = await readJsonLines<any>(file);
    let id = path.basename(file, ".jsonl"), aiTitle = "", firstUserTitle = "", firstCwd = "", updated = 0, branch: string | undefined, model: string | undefined;
    let isSidechain = false;
    for (const row of rows) {
      id = row.sessionId || id;
      if (row.isSidechain === true) isSidechain = true;
      if (!firstCwd && typeof row.cwd === "string" && row.cwd.trim()) firstCwd = row.cwd.trim();
      branch = row.gitBranch || branch;
      model = row.version || model;
      updated = Math.max(updated, Date.parse(row.timestamp || "") || 0);
      if (row.type === "ai-title" && typeof row.aiTitle === "string" && row.aiTitle.trim()) aiTitle = row.aiTitle;
      if (!firstUserTitle && row.type === "user") firstUserTitle = contentText(row.message?.content);
    }
    const title = aiTitle || firstUserTitle;
    const normalizedPath = file.replace(/\\/g, "/");
    const isSubagent = normalizedPath.includes("/subagents/") || path.basename(file).startsWith("agent-") || isSidechain;
    if (!showSubagents && isSubagent) {
      if (id) excludedSubagentIds.push(id);
      return undefined;
    }
    return session("claude", id, clean(title) || id, firstCwd || claudePath(file), updated, { branch, model, source: isSubagent ? "subagent" : "project", transcriptKind: "jsonl", transcriptRefs: JSON.stringify({ kind: "jsonl", paths: [file] }), sourceSig: fileSig });
  });
  for (const loaded of fileResults) {
    if (loaded) mergeLatest(byId, loaded);
  }
  return { provider: "claude", sessions: [...byId.values()].sort(byUpdated), excludedSubagentIds };
}

function parseAgyAnnotationTitle(raw: string): string | undefined {
  const match = /(?:^|\s)title:\s*("(?:\\.|[^"\\])*")/.exec(raw);
  if (!match) {
    return undefined;
  }
  try {
    return clean(JSON.parse(match[1]) as string) || undefined;
  } catch {
    return undefined;
  }
}

async function loadAgy(home: string): Promise<LoadedSession[]> {
  const byId = new Map<string, LoadedSession>();
  for (const root of candidateAgyRoots(home)) {
    const historyPath = path.join(root, "history.jsonl");
    for (const row of await readJsonLinesSafe<any>(historyPath)) if (row.conversationId) mergeLatest(byId, session("agy", row.conversationId, clean(row.display) || row.conversationId, row.workspace || os.homedir(), Number(row.timestamp || 0), { source: "history", transcriptKind: "jsonl", transcriptRefs: JSON.stringify({ kind: "jsonl", paths: [historyPath] }) }));
    try { const last = JSON.parse(await readTextFile(path.join(root, "cache", "last_conversations.json"))) as Record<string,string>; for (const [cwd,id] of Object.entries(last)) if (id && !byId.has(id)) byId.set(id, session("agy", id, path.basename(cwd) || id, cwd, await newestMtime([path.join(root,"conversations",`${id}.db`),path.join(root,"conversations",`${id}.pb`)]), { source: "last_conversations", transcriptKind: "unavailable", transcriptRefs: JSON.stringify({ kind: "unavailable", reason: "Antigravity metadata only" }) })); } catch { /* optional cache */ }
    const annotationsDir = path.join(root, "annotations");
    let annotationIds = new Set<string>();
    try {
      const entries = await fs.readdir(annotationsDir);
      annotationIds = new Set(entries.filter((name) => name.endsWith(".pbtxt")).map((name) => name.slice(0, -6)));
    } catch {
      // optional annotations directory
    }
    const annotatedIds = [...byId.keys()].filter((id) => annotationIds.has(id));
    await mapWithConcurrency(annotatedIds, FILE_IO_CONCURRENCY, async (id) => {
      try {
        const title = parseAgyAnnotationTitle(await readTextFile(path.join(annotationsDir, `${id}.pbtxt`)));
        const existing = byId.get(id);
        if (title && existing) {
          existing.title = title;
        }
      } catch {
        // ignore unreadable annotation file
      }
    });
  }
  return [...byId.values()].sort(byUpdated);
}

async function loadGrok(home: string, showSubagents: boolean, snapshot?: CatalogSyncSnapshot): Promise<ProviderLoadResult> {
  const summaries = await cachedFiles(`grok:${home}`, () => findFilesByName(path.join(home, "sessions"), "summary.json"));
  const excludedSubagentIds: string[] = [];
  const results = await mapWithConcurrency(summaries, FILE_IO_CONCURRENCY, async (file): Promise<LoadedSession | undefined> => {
    try {
      const chat = path.join(path.dirname(file), "chat_history.jsonl");
      const cwdFile = path.join(path.dirname(path.dirname(file)), ".cwd");
      const [summarySig, cwdSig, exists] = await Promise.all([
        fileStatSignature(file),
        fileStatSignature(cwdFile),
        fileExists(chat)
      ]);
      const fileSig = summarySig
        ? `grok:sub=${showSubagents ? 1 : 0}|${summarySig}|cwd=${cwdSig ?? "none"}|chat=${exists ? 1 : 0}`
        : undefined;
      const cached = fileSig ? snapshot?.bySourceSig.get(`grok\0${fileSig}`) : undefined;
      if (cached) {
        return snapshotRowToLoadedSession(cached);
      }
      const row = JSON.parse(await readTextFile(file));
      const title = clean(row.generated_title) || clean(row.session_summary);
      if (!title && (row.num_chat_messages || 0) <= 1) return undefined;
      const id = row.info?.id || path.basename(path.dirname(file));
      const isSubagent = row.session_kind === "subagent";
      if (!showSubagents && isSubagent) {
        if (id) excludedSubagentIds.push(id);
        return undefined;
      }
      return session("grok", id, title || id, row.info?.cwd || await grokCwd(file) || os.homedir(), Date.parse(row.updated_at || row.last_active_at || "") || await mtime(file), { model: row.current_model_id, branch: row.head_branch, messageCount: row.num_chat_messages, source: isSubagent ? "subagent" : "summary", transcriptKind: exists ? "jsonl" : "unavailable", transcriptRefs: JSON.stringify(exists ? { kind: "jsonl", paths: [chat] } : { kind: "unavailable", reason: "Grok chat history not found" }), sourceSig: fileSig });
    } catch {
      return undefined; /* skip malformed summary */
    }
  });
  return {
    provider: "grok",
    sessions: results.filter((item): item is LoadedSession => Boolean(item)).sort(byUpdated),
    excludedSubagentIds
  };
}

async function loadOpenCode(options: AgentSessionSyncOptions, _snapshot?: CatalogSyncSnapshot): Promise<ProviderLoadResult> {
  const dbPath = path.join(providerHome("opencode", options), "opencode.db");
  if (!await fileExists(dbPath)) return { provider: "opencode", sessions: [], warning: `OpenCode database not found at ${dbPath}.`, failed: true };
  // Unchanged external DB: stat db + optional -wal instead of running a full sqlite query;
  // caches parsed sessions directly (decoupled from catalog.db purges/resets) keyed by
  // resolved external DB path and filter options, and only populates after a successful query.
  const showArchived = providerBooleanOption(options, "opencode", "showArchivedOpenCode");
  const showSubagent = providerBooleanOption(options, "opencode", "showSubagentOpenCode");
  const sig = await sqliteFileStatSignature(dbPath);
  const cacheKey = `opencode\0${path.resolve(dbPath)}`;
  const filterKey = `archived=${showArchived ? 1 : 0}:sub=${showSubagent ? 1 : 0}`;
  if (sig) {
    const cached = externalDbSigCache.get(cacheKey);
    if (cached && cached.sig === sig && cached.filterKey === filterKey) {
      return { provider: "opencode", sessions: cached.sessions };
    }
  } else {
    externalDbSigCache.delete(cacheKey);
  }
  const columns = await runSqliteJson<{ name?: string }>(dbPath, "PRAGMA table_info(session);");
  const hasParentId = columns.some((column) => column.name === "parent_id");
  const clauses = [
    !showArchived ? "time_archived IS NULL" : "",
    hasParentId && !showSubagent ? "(parent_id IS NULL OR parent_id = '')" : ""
  ].filter(Boolean);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const selectCols = hasParentId
    ? "id,directory,title,time_updated,time_archived,model,parent_id"
    : "id,directory,title,time_updated,time_archived,model";
  const rows = await runSqliteJson<any>(dbPath, `SELECT ${selectCols} FROM session ${where} ORDER BY time_updated DESC`);
  const sessions = rows.filter((row) => row.id).map((row) => session("opencode", row.id, clean(row.title) || row.id, row.directory || os.homedir(), Number(row.time_updated || 0), { archived: row.time_archived != null, model: parseOpenCodeModel(row.model), source: hasParentId && row.parent_id ? "subagent" : "sqlite", transcriptKind: "sqlite", transcriptRefs: JSON.stringify({ kind: "sqlite", dbPath, dialect: "opencode", sessionId: row.id }) }));
  if (sig) {
    externalDbSigCache.set(cacheKey, { sig, filterKey, sessions });
  }
  return { provider: "opencode", sessions };
}

interface AlmaThreadRow {
  id: string;
  title?: string;
  model?: string | null;
  is_incognito?: number;
  parent_thread_id?: string | null;
  created_at?: string;
  updated_at?: string;
  workspace_path?: string | null;
  workspace_is_temporary?: number | null;
  message_count?: number | null;
}

async function loadAlma(options: AgentSessionSyncOptions, _snapshot?: CatalogSyncSnapshot): Promise<ProviderLoadResult> {
  const dbPath = path.join(providerHome("alma", options), "chat_threads.db");
  if (!await fileExists(dbPath)) {
    return { provider: "alma", sessions: [], warning: `Alma database not found at ${dbPath}.`, failed: true };
  }
  // Unchanged external DB: stat db + optional -wal instead of running a full query;
  // caches parsed sessions directly keyed by resolved external DB path and active filters.
  const showIncognito = providerBooleanOption(options, "alma", "showIncognitoAlma");
  const showSubagent = providerBooleanOption(options, "alma", "showSubagentAlma");
  const showTempWorkspace = providerBooleanOption(options, "alma", "showTempWorkspaceAlma");
  const sig = await sqliteFileStatSignature(dbPath);
  const cacheKey = `alma\0${path.resolve(dbPath)}`;
  const filterKey = `${showIncognito ? 1 : 0}:${showSubagent ? 1 : 0}:${showTempWorkspace ? 1 : 0}`;
  if (sig) {
    const cached = externalDbSigCache.get(cacheKey);
    if (cached && cached.sig === sig && cached.filterKey === filterKey) {
      return { provider: "alma", sessions: cached.sessions };
    }
  } else {
    externalDbSigCache.delete(cacheKey);
  }
  const clauses = [
    !showIncognito ? "coalesce(ct.is_incognito, 0) = 0" : "",
    !showSubagent ? "ct.parent_thread_id IS NULL" : "",
    !showTempWorkspace ? "coalesce(w.is_temporary, 0) = 0" : ""
  ].filter(Boolean);
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await runSqliteReadOnlyJson<AlmaThreadRow>(
    dbPath,
    `SELECT
       ct.id,
       ct.title,
       ct.model,
       ct.is_incognito,
       ct.parent_thread_id,
       ct.created_at,
       ct.updated_at,
       w.path AS workspace_path,
       w.is_temporary AS workspace_is_temporary,
       COUNT(cm.id) AS message_count
     FROM chat_threads ct
     LEFT JOIN workspaces w ON ct.workspace_id = w.id
     LEFT JOIN chat_messages cm ON cm.thread_id = ct.id
     ${where}
     GROUP BY ct.id
     ORDER BY ct.updated_at DESC`
  );
  const sessions = rows.filter((row) => row.id).map((row) => {
    const updatedAt = Date.parse(row.updated_at || "") || Date.parse(row.created_at || "") || 0;
    const projectPath = row.workspace_path?.trim() || os.homedir();
    const messageCount = typeof row.message_count === "number" && Number.isFinite(row.message_count)
      ? row.message_count
      : undefined;
    return session("alma", row.id, clean(row.title) || row.id, projectPath, updatedAt, {
      model: row.model?.trim() || undefined,
      messageCount,
      source: row.parent_thread_id ? "subagent" : "sqlite",
      transcriptKind: "sqlite",
      transcriptRefs: JSON.stringify({ kind: "sqlite", dbPath, dialect: "alma", sessionId: row.id })
    });
  });
  if (sig) {
    externalDbSigCache.set(cacheKey, { sig, filterKey, sessions });
  }
  return {
    provider: "alma",
    sessions
  };
}

async function loadCursor(home: string, snapshot?: CatalogSyncSnapshot): Promise<LoadedSession[]> {
  const entries = await listCursorChatMetaEntries(home);
  const loaded = await mapWithConcurrency(entries, FILE_IO_CONCURRENCY, async (entry) => {
    const metaSig = await fileStatSignature(entry.metaPath);
    const cached = metaSig ? snapshot?.bySourceSig.get(`cursor\0${metaSig}`) : undefined;
    if (cached && cached.transcript_kind === "jsonl" && await cachedTranscriptExists(cached.transcript_refs)) {
      return snapshotRowToLoadedSession(cached);
    }
    const meta = await readCursorChatMeta(entry.metaPath);
    if (!meta) {
      return undefined;
    }
    const transcript = await findCursorTranscriptFile(home, entry.id);
    return session("cursor", entry.id, clean(meta.title) || entry.id, meta.cwd || os.homedir(), meta.updatedAt, {
      source: "cursor-cli-meta-v1",
      archived: false,
      transcriptKind: transcript ? "jsonl" : "unavailable",
      transcriptRefs: JSON.stringify(transcript
        ? { kind: "jsonl", paths: [transcript] }
        : { kind: "unavailable", reason: "Cursor CLI transcript not found" }),
      sourceSig: metaSig
    });
  });
  return loaded.filter((item): item is LoadedSession => Boolean(item)).sort(byUpdated);
}

interface CursorIdeHeaderRow {
  id?: string;
  workspaceId?: string;
  createdAt?: number;
  lastUpdatedAt?: number;
  recency?: number;
  archived?: number;
  subagent?: number;
  title?: string;
  subtitle?: string;
}

async function loadCursorIde(options: AgentSessionSyncOptions): Promise<LoadedSession[]> {
  const cursorIdeUserDataHome = providerHome("cursor-ide", options);
  const showArchived = providerBooleanOption(options, "cursor-ide", "showArchivedCursorIde");
  const showSubagent = providerBooleanOption(options, "cursor-ide", "showSubagentCursorIde");
  const dbPath = path.join(cursorIdeUserDataHome, "globalStorage", "state.vscdb");
  const columns = await runSqliteReadOnlyJson<{ name?: string }>(dbPath, "PRAGMA table_info(composerHeaders);");
  const expected = new Set(["composerId", "workspaceId", "createdAt", "lastUpdatedAt", "recency", "isArchived", "isSubagent", "value"]);
  if (!expected.size || ![...expected].every((name) => columns.some((column) => column.name === name))) {
    throw new Error("Cursor IDE composerHeaders schema is unsupported.");
  }
  const clauses = [
    "composerId <> 'empty-state-draft'",
    !showArchived ? "coalesce(isArchived,0)=0" : "",
    !showSubagent ? "coalesce(isSubagent,0)=0" : ""
  ].filter(Boolean);
  const rows = await runSqliteReadOnlyJson<CursorIdeHeaderRow>(dbPath, `SELECT
      composerId AS id, workspaceId, createdAt, lastUpdatedAt, recency,
      isArchived AS archived, isSubagent AS subagent,
      json_extract(value, '$.name') AS title,
      json_extract(value, '$.subtitle') AS subtitle
    FROM composerHeaders
    WHERE ${clauses.join(" AND ")}
    ORDER BY coalesce(lastUpdatedAt,recency,createdAt) DESC`);
  const workspaceCache = new Map<string, Promise<string | undefined>>();
  const resolveWorkspacePath = (workspaceId?: string): Promise<string | undefined> => {
    if (!workspaceId) return Promise.resolve(undefined);
    let pending = workspaceCache.get(workspaceId);
    if (!pending) {
      pending = cursorIdeWorkspacePath(cursorIdeUserDataHome, workspaceId);
      workspaceCache.set(workspaceId, pending);
    }
    return pending;
  };
  return mapWithConcurrency(rows.filter((row) => row.id), FILE_IO_CONCURRENCY, async (row) => {
    const workspacePath = await resolveWorkspacePath(row.workspaceId);
    const updatedAt = Number(row.lastUpdatedAt || row.recency || row.createdAt || 0);
    return session("cursor-ide", row.id!, clean(row.title) || clean(row.subtitle) || row.id!, workspacePath || os.homedir(), updatedAt, {
      archived: !!row.archived,
      source: row.subagent ? "subagent" : (workspacePath ? "cursor-ide-header" : "cursor-ide-header-only"),
      transcriptKind: "unavailable",
      transcriptRefs: JSON.stringify({ kind: "unavailable", reason: "Cursor IDE stores conversation bodies outside its supported local header index." })
    });
  });
}

async function cursorIdeWorkspacePath(userDataHome: string, workspaceId?: string): Promise<string | undefined> {
  if (!workspaceId || path.basename(workspaceId) !== workspaceId || workspaceId === "empty-window") {
    return undefined;
  }
  const workspaceFile = path.join(userDataHome, "workspaceStorage", workspaceId, "workspace.json");
  try {
    const raw = JSON.parse(await fs.readFile(workspaceFile, "utf8")) as { folder?: unknown; workspace?: unknown };
    const uri = typeof raw.folder === "string" ? raw.folder : typeof raw.workspace === "string" ? raw.workspace : undefined;
    return uri?.startsWith("file:") ? fileURLToPath(uri) : undefined;
  } catch {
    return undefined;
  }
}

async function loadPi(home: string, showSubagents: boolean, snapshot?: CatalogSyncSnapshot): Promise<ProviderLoadResult> {
  return loadJsonlSessions("pi", home, showSubagents, snapshot);
}

async function loadPrime(home: string, showSubagents: boolean, snapshot?: CatalogSyncSnapshot): Promise<ProviderLoadResult> {
  return loadJsonlSessions("prime", home, showSubagents, snapshot);
}

async function loadJsonlSessions(provider: "pi" | "prime" | "omp", home: string, showSubagents: boolean, snapshot?: CatalogSyncSnapshot): Promise<ProviderLoadResult> {
  const sessionsDir = path.join(home, "sessions");
  const files = await cachedFiles(`${provider}:${home}`, () => listJsonlFiles(sessionsDir));
  const excludedSubagentIds: string[] = [];
  const results = await mapWithConcurrency(files, FILE_IO_CONCURRENCY, async (file): Promise<LoadedSession | undefined> => {
    const rawSig = await fileStatSignature(file);
    const fileSig = rawSig ? `${provider}:sub=${showSubagents ? 1 : 0}|${rawSig}` : undefined;
    const cached = fileSig ? snapshot?.bySourceSig.get(`${provider}\0${fileSig}`) : undefined;
    if (cached) {
      return snapshotRowToLoadedSession(cached);
    }
    const raw = await readTextFile(file);
    const repaired = provider === "omp" ? await repairOmpTitleOverflowFile(file, raw) : undefined;
    const rows = parseJsonLines<any>(repaired ?? raw);
    const header = rows.find((row) => row?.type === "session");
    if (!header?.id) return undefined;
    const relParts = path.relative(sessionsDir, file).split(path.sep);
    const isSubagent = Boolean(header.parentSession) || relParts.length > 2;
    if (!showSubagents && isSubagent) {
      excludedSubagentIds.push(header.id);
      return undefined;
    }
    let title = "", firstUser = "", model: string | undefined, count = 0, bodyUpdated = Date.parse(header.timestamp || "") || 0, metaUpdated = 0;
    for (const row of rows) {
      const rowTs = Date.parse(row.timestamp || row.updatedAt || "") || 0;
      if (row.type === "title" || row.type === "session_info") { metaUpdated = Math.max(metaUpdated, rowTs); } else { bodyUpdated = Math.max(bodyUpdated, rowTs); }
      if (row.type === "title" && typeof row.title === "string" && row.title.trim()) title = row.title;
      if (row.type === "session_info" && row.name) title = row.name;
      if (row.type === "model_change" && typeof row.model === "string" && row.model.trim()) model = row.model.trim();
      if (row.type === "message" && row.message?.role === "user") { count++; firstUser ||= contentText(row.message.content); }
    }
    return session(provider, header.id, clean(title) || clean(firstUser) || header.id, header.cwd || os.homedir(), bodyUpdated || metaUpdated || await mtime(file), { model, messageCount: count || undefined, source: isSubagent ? "subagent" : "jsonl", transcriptKind: "jsonl", transcriptRefs: JSON.stringify({ kind: "jsonl", paths: [file] }), sourceSig: fileSig });
  });
  return {
    provider,
    sessions: results.filter((item): item is LoadedSession => Boolean(item)).sort(byUpdated),
    excludedSubagentIds
  };
}

function session(provider: SyncableAgentProvider, id: string, title: string, projectPath: string, updatedAt: number, extra: Partial<LoadedSession> = {}): LoadedSession { return { provider, id, title: clean(title) || id, projectPath: projectPath || os.homedir(), updatedAt, ...extra }; }
function mergeLatest(map: Map<string, LoadedSession>, next: LoadedSession): void { const old = map.get(next.id); if (!old || next.updatedAt >= old.updatedAt) map.set(next.id, { ...old, ...next, title: clean(next.title) || old?.title || next.id, projectPath: next.projectPath || old?.projectPath || os.homedir() }); }
function contentText(value: unknown): string { if (typeof value === "string") return value; if (Array.isArray(value)) return value.map((part) => typeof part === "string" ? part : part?.text || "").join(" "); return ""; }
function clean(value?: string): string { return (value || "").replace(/\s+/g, " ").trim().slice(0, 180); }
function first(...values: Array<string | undefined | null>): string { return values.find((value) => value?.trim())?.trim() || "Untitled"; }
function byUpdated(a: AgentSession, b: AgentSession): number { return b.updatedAt - a.updatedAt; }
function label(provider: SyncableAgentProvider): string {
  return providerRegistry.labelOf(provider);
}
function formatError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function sql(value: string): string { return `'${escapeSqlLiteral(value)}'`; }
function nullable(value: string | undefined | null): string { return value == null ? "NULL" : sql(value); }
function numberOrNull(value: number | undefined): string { return value == null || !Number.isFinite(value) ? "NULL" : String(Math.floor(value)); }
async function mapWithConcurrency<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, runWorker));
  return results;
}
async function safeReadDir(dir: string): Promise<string[]> { try { return await fs.readdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; } }
async function fileExists(file: string): Promise<boolean> { try { await fs.access(file); return true; } catch { return false; } }
async function cachedTranscriptExists(transcriptRefsRaw: string | null): Promise<boolean> {
  if (!transcriptRefsRaw) return false;
  try {
    const parsed = JSON.parse(transcriptRefsRaw) as { paths?: unknown };
    if (!Array.isArray(parsed.paths) || parsed.paths.length === 0) return false;
    for (const filePath of parsed.paths) {
      if (typeof filePath !== "string" || !(await fileExists(filePath))) return false;
    }
    return true;
  } catch {
    return false;
  }
}
async function mtime(file: string): Promise<number> { try { return (await fs.stat(file)).mtimeMs; } catch { return 0; } }
async function fileStatSignature(file: string): Promise<string | undefined> { try { const st = await fs.stat(file, { bigint: true }); return `${SOURCE_SIG_VERSION}|${file}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`; } catch { return undefined; } }
async function sqliteFileStatSignature(dbPath: string): Promise<string | undefined> {
  const mainSig = await fileStatSignature(dbPath);
  if (!mainSig) return undefined;
  const walSig = await fileStatSignature(`${dbPath}-wal`);
  return walSig ? `${mainSig}|wal=${walSig}` : mainSig;
}
async function newestMtime(files: string[]): Promise<number> { return Math.max(...await Promise.all(files.map(mtime))); }
async function readTextFile(file: string): Promise<string> { return fs.readFile(file, "utf8"); }
function parseJsonLines<T>(raw: string): T[] { const out: T[] = []; for (const line of raw.split(/\r?\n/)) { if (!line.trim()) continue; try { out.push(JSON.parse(line) as T); } catch { /* partial trailing row */ } } return out; }
async function readJsonLines<T>(file: string): Promise<T[]> { return parseJsonLines<T>(await readTextFile(file)); }
async function readJsonLinesSafe<T>(file: string): Promise<T[]> { try { return await readJsonLines<T>(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; } }
async function cachedFiles(key: string, load: () => Promise<string[]>): Promise<string[]> { const cached = listCache.get(key); if (cached && cached.expiresAt > Date.now()) return cached.value; const value = await load(); listCache.set(key, { expiresAt: Date.now() + 1_500, value }); return value; }
function claudePath(file: string): string { const dir = path.basename(path.dirname(file)); return dir.startsWith("-") ? `/${dir.slice(1).replaceAll("-", "/")}` : os.homedir(); }
async function grokCwd(summaryFile: string): Promise<string> { const group = path.dirname(path.dirname(summaryFile)); try { return (await readTextFile(path.join(group, ".cwd"))).trim(); } catch { try { return decodeURIComponent(path.basename(group)); } catch { return path.basename(group); } } }
function parseOpenCodeModel(raw?: string): string | undefined { if (!raw) return undefined; try { const value = JSON.parse(raw); return value.id && value.providerID ? `${value.providerID}/${value.id}` : value.id || value.providerID || raw; } catch { return raw; } }
function isConfiguredAgentHome(provider: SyncableAgentProvider, options: AgentSessionSyncOptions): boolean {
  return Boolean(options.pluginSettings.configuredHomes[provider]);
}
