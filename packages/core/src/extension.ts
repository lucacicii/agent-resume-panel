export type { BuiltinAgentProvider } from "./catalog/types";
export { resolvePanelHome, catalogDbPath, searchIndexDbPath } from "./panelHome";
export {
  UI_LANGUAGE_SETTING,
  UI_LANGUAGE_AUTO,
  UI_LOCALES,
  UI_LANGUAGE_OPTIONS,
  NATIVE_LOCALE_LABELS,
  normalizeSystemLocale,
  isUiLocale,
  normalizeUiLanguagePreference,
  loadCatalogs,
  setLocalesDir,
  translateKey,
  getCatalogForLocale,
  resetI18nCache,
  resolveUiLocale,
  OUTPUT_LANGUAGE_AUTO,
  OUTPUT_LANGUAGE_OPTIONS,
  normalizeOutputLanguagePreference,
  resolveEffectiveOutputLanguage,
  summaryLanguagesMatch
} from "./i18n";
export type { UiLocale, UiLanguagePreference } from "./i18n";
export {
  defaultAlmaHome,
  defaultCursorIdeUserDataHome,
  defaultGrokHome,
  resolveGrokHome,
  sanitizeAgentHomes
} from "./transcript/homes";
export { syncAgentSessions } from "./sessionSync";
export type { AgentSessionSyncOptions } from "./sessionSync";
export {
  loadProjectAliasesMap,
  getProjectAliasFromCatalog,
  setProjectAliasInCatalog,
  setProjectAliasById,
  upsertProjectAliasesBatch,
  ensureProjectsCatalogSchema,
  ensureProjectForPath,
  listProjects,
  archiveProjectInCatalog,
  unarchiveProjectInCatalog,
  unarchiveProjectForPathIfArchived,
  unarchiveAllProjectsInCatalog,
  setProjectPinnedInCatalog,
  setProjectLocalPath,
  reconcileProjectsFromSessions,
  listProjectPathVariants,
  mergeProjectsInCatalog,
  splitProjectPathInCatalog
} from "./catalog/projects";
export {
  cleanSessionTitle,
  setUserTitleInCatalog,
  clearUserTitleInCatalog,
  archiveSessionsInCatalog,
  unarchiveSessionsInCatalog,
  unarchiveSessionInCatalog
} from "./catalog/mutations";
export type { ProjectRow } from "./catalog/projects";
export { isForeignUserPath, toPortableKey, expandPortableKey } from "./pathUtils";
export {
  NOTES_ROOT_SEGMENT,
  notesRoot,
  projectDirKey,
  sessionDirKey,
  ownerRelDir,
  ownerAbsDir,
  ownerRelDirWithSubPath,
  absDirFromRelDir,
  noteRelMdPathInDir,
  noteAbsMdPathInDir,
  ownerRelDirFromRelDir,
  parentRelDir,
  isOwnerRootRelDir,
  isArchivableRelDir,
  ancestorArchivableRelDirs,
  normalizeRelDir,
  normalizeSubPath,
  validateNoteDirName,
  noteRelMdPath,
  noteAbsMdPath,
  noteAbsAssetsDir,
  absFromRelMdPath,
  relMdPathFromAbs,
  isNotesMarkdownPath,
  ownerJsonPath,
  serializeOwner,
  parseOwnerJson
} from "./notes/paths";
export type {
  NoteScope,
  NoteOwner,
  LibraryNoteOwner,
  ProjectNoteOwner,
  SessionNoteOwner,
  NoteOwnerJson
} from "./notes/paths";
export type { NoteRecord, NoteDirectoryRecord } from "./notes/catalogNotes";
export {
  listAllNotes,
  getNoteById,
  getNoteByRelPath,
  listSessionNotes,
  listProjectNotes,
  listAllNoteDirectories,
  getNoteDirectoryByRelDir,
  upsertNoteDirectoryRecord,
  deleteNoteDirectoriesByRelDirs,
  renameNoteDirectoryInCatalog,
  upsertNoteRecord,
  deleteNoteRecord,
  deleteNotesByRelPaths,
  loadSessionNoteFlags,
  loadProjectNoteFlags,
  getCatalogMeta,
  setCatalogMeta,
  listLegacySessionNotes,
  listLegacyProjectNotes
} from "./notes/catalogNotes";
export {
  loadNoteArchiveMap,
  getNoteArchivedAtMs,
  archiveNotes,
  unarchiveNotes,
  loadNoteDirArchiveMap,
  getNoteDirArchivedAtMs,
  archiveNoteDirectories,
  unarchiveNoteDirectories,
  unarchiveNotesWithAncestors,
  unarchiveAncestorNoteDirsIfArchived
} from "./notes/archive";
export { NotesStore } from "./notes/store";
export type { ImportNotesResult } from "./notes/store";
export { reconcileNotesIndex, migrateLegacyNotesToDisk } from "./notes/reconcile";
export { GTD_ACTIVE_STATUSES, GTD_STATUSES, isActiveGtdStatus, isGtdStatus } from "./gtd/types";
export type { ActiveGtdStatus, GtdStatus } from "./gtd/types";
export {
  parseNoteDocument,
  buildNoteDocument,
  extractTitle,
  noteTitle,
  contentPreview
} from "./notes/frontmatter";
export type { NoteFrontmatter, ParsedNoteDocument } from "./notes/frontmatter";
export {
  TASK_KNOWLEDGE_BEGIN,
  TASK_KNOWLEDGE_END,
  UNTITLED_TASK_NAME,
  isTaskFrontmatter,
  taskPromptBody,
  normalizeTaskDocument
} from "./notes/taskNote";
export {
  localDateString,
  formatNoteFilename,
  nextNoteFilename,
  parseNoteFilename,
  noteAssetsDirName,
  noteStem,
  normalizeNoteFilename,
  rewriteAssetReferences,
  uniqueNoteFilename
} from "./notes/naming";
export {
  ensureOwnerDir,
  listMarkdownFilenames,
  writeNewNoteFile,
  readNoteFile,
  deleteNoteFiles,
  renameNoteFiles,
  ensureAssetsDir,
  newNoteId,
  pathExists,
  fileMtimeMs
} from "./notes/fs";

export type { AgentSession, AgentProvider } from "./catalog/types";

/** SQLite runner and catalog schema functions */
export {
  escapeSqlLiteral,
  runSqlite,
  runSqliteJson,
  runSqliteReadOnlyJson,
  runSqliteTransaction
} from "./sqlite";
export {
  ensureExtensionCatalogSchema,
  resetCatalogSchemaCache
} from "./catalog/db";
export {
  AUTO_RENAME_CLAIM_TTL_MS,
  AUTO_RENAME_MAX_ATTEMPTS,
  listBackgroundAutoRenameCandidates,
  claimSessionAutoRename,
  markSessionAutoRenameDone,
  markSessionAutoRenameFailed,
  setUserTitleIfUnsetInCatalog
} from "./catalog/autoRenameState";
export type { AutoRenameCandidateQueryOptions } from "./catalog/autoRenameState";
export {
  SEARCH_SCHEMA_VERSION,
  SEARCH_INDEX_SCHEMA_SQL,
  ensureSearchIndexSchema,
  readSearchIndexMeta,
  getIndexedSessionTurnCount,
  resetSearchIndexSchemaCache,
  closeSearchReadConnections,
  hasInProcessSqlite,
  syncSearchIndex,
  queryUnifiedSearch,
  fuzzySubsequenceScore,
  extractBestSnippet,
  extractTopSnippets,
  splitQueryIntoTerms,
  extractMatchTermsForSnippet
} from "./search";
export type {
  SearchArchiveScope,
  SearchDocType,
  SearchProjectScopeInput,
  SearchPageSpec,
  SearchIndexMeta,
  UnifiedSearchRequest,
  UnifiedSearchHit,
  UnifiedSearchColumnResult,
  UnifiedSearchResult,
  SyncSearchIndexOptions,
  SearchIndexSyncStats
} from "./search";
export type { ReportEntry, ReportLevel } from "./report/schema";
export {
  reportLevelForPeriod,
  entryIdForPeriod,
  dayKeyFromDate,
  dayKeyFromMs,
  isoWeekLabelFromDate,
  viewMonthKey,
  parseDayRange,
  parseWeekRange,
  parseMonthRange,
  rangeForPeriod,
  paddedMonthRange,
  calendarCells,
  periodKeyFromEntry,
  digestIndex,
  isFuturePeriod
} from "./report/calendar";
export type {
  ReportPeriodType,
  CalendarPeriodRange,
  CalendarCell
} from "./report/calendar";
export {
  legacyDesktopDbPath,
  upsertReportEntry,
  getReportEntry,
  listReportEntriesInRange,
  listReportEntryIdsInRange,
  listSessionsInRange,
  listSessionDayKeysInRange
} from "./report/store";
export {
  REPORT_FORMAT_PRESETS,
  REPORT_FORMAT_TEMPLATES,
  normalizeReportFormatConfig,
  resolveReportFormatInstructions,
  buildReportSystemPrompt
} from "./report/format";
export type { ReportFormatPreset, ReportFormatConfig } from "./report/format";
export { generatePeriodReport } from "./report/generator";
export type { GeneratePeriodReportInput, SessionDigestResolver } from "./report/generator";
export { getSessionSummaryFromCatalog } from "./catalog/queries";
export {
  buildChatCompletionsUrl,
  normalizeBaseUrl,
  readPanelSettingsSnapshot,
  resolvePanelLlmConfig
} from "./llm/config";
export type { LlmConfig, LlmConfigOverrides, PanelLlmSettings, PanelSettingsSnapshot } from "./llm/config";
export { LLM_OUTPUT_LANGUAGES, normalizeOutputLanguage, languagePromptDirective } from "./llm/languages";
export type { LlmOutputLanguage } from "./llm/languages";
export {
  chatCompletion,
  resolveRequestTimeoutMs,
  fetchAvailableModels
} from "./llm/client";
export type { ChatMessage, ChatCompletionOptions } from "./llm/client";
export { buildModelsUrl, isLocalLlmEndpoint, normalizeModelBaseUrl } from "./llm/models";
export { formatTranscript, truncateTranscript } from "./llm/transcript";
export {
  ProviderRegistry,
  providerRegistry,
  BUILTIN_AGENT_PLUGINS,
  BUNDLED_AGENT_PLUGINS,
  registerBuiltinAgentPlugins,
  RESERVED_PLUGIN_SETTING_KEYS,
  getPluginHomeSettingKey,
  getPluginPhysicalSettingKeys,
  getPluginSettingPhysicalKey,
  normalizePluginSettingValue,
  resolvePluginSettings,
  PluginManager,
  generateExternalPluginArtifacts,
  pluginDirs,
  readPluginStoreState,
  validateAgentPluginManifest,
  writeGeneratedExternalPlugin,
  writePluginStoreState,
  checkAgentPlugin,
  checkAgentPlugins,
  firstCommandToken,
  resolveExecutablePath,
  type PluginHealthCheck,
  type PluginHealthReport,
  type PluginHealthStatus,
  type PluginSelfCheckOptions,
  shellQuote,
  shellQuotePathForAtRef
} from "./providers";
export type {
  AgentAcpLaunchContext,
  AgentAcpSpec,
  AgentAliasRule,
  AgentCapabilities,
  AgentCliHandoffContext,
  AgentCliSpec,
  AgentHomeSpec,
  AgentIconKind,
  AgentIconSpec,
  AgentHookConfigFormat,
  AgentHookHooks,
  AgentHookSpec,
  AgentMcpConfigFormat,
  AgentMcpEnv,
  AgentMcpSpec,
  AgentPlugin,
  AgentPluginManifest,
  AgentPluginHooks,
  AgentPluginGenerationInput,
  AgentSettingDef,
  AgentSettingType,
  AgentSettingValue,
  ResolvePluginSettingsOptions,
  ResolvedPluginSettingValue,
  ResolvedPluginSettings,
  PluginLoadInfo,
  PluginLoadReport,
  PluginManagerEntry,
  PluginManagerOptions,
  AgentPluginSelfCheckContext,
  AgentPluginSelfCheckItem,
  AgentPluginSelfCheckResult,
  PluginStoreState,
  ProviderSyncContext,
  ProviderSyncResult,
  ProviderSyncSession
} from "./providers";
export { readSessionTranscriptSlice } from "./catalog/queries";
export {
  DISPATCH_LABEL_CHAT,
  DISPATCH_LABEL_TASK,
  DISPATCH_LABEL_PIPELINE,
  DISPATCH_LABEL_STAGE,
  DISPATCH_LABEL_MODE,
  DISPATCH_LABEL_PROVIDER,
  DISPATCH_LABEL_PROJECT,
  DISPATCH_LABEL_OUTPUT,
  DISPATCH_SOCKET_FILENAME,
  DISPATCH_METHODS,
  dispatchSocketPath,
  dispatchBridgeRegistryDir,
  dispatchBridgeEntryPath,
  dispatchTaskHistoryPath,
  dispatchPipelineStorePath,
  dispatchWorktreesDir,
  listDispatchableProviders,
  resolveDispatchProvider
} from "./dispatchProtocol";
export type {
  DispatchTask,
  DispatchTaskStatus,
  DispatchTaskStopReason,
  DispatchTaskResultPayload,
  DispatchPipeline,
  DispatchPipelineStatus,
  DispatchWorkerMode,
  DispatchLaunchSpec,
  StagedConflictAction,
  QueuedPipelineAction,
  PendingWorkerFollowUp,
  PipelineWakeupEvent,
  RetiredTaskRecord,
  DispatchPendingDecision,
  DispatchPipelineStoreFile,
  ChatTurnKind,
  DispatchRpcRequest,
  DispatchRpcResponse,
  DispatchMethod,
  DispatchRegistryEntry,
  DispatchableProviderInfo,
  DispatchProviderRegistryLike
} from "./dispatchProtocol";
