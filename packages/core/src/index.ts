export {
  expandHome,
  compactPath,
  basenameOrPath,
  normalizeProjectPath,
  toPortableKey,
  expandPortableKey,
  isForeignUserPath
} from "./pathUtils";
export { getMachineId, machineIdFilePath, resetMachineIdCache } from "./machineId";
export {
  DEFAULT_PANEL_HOME,
  resolvePanelHome,
  catalogDbPath,
  settingsPath
} from "./panelHome";
export {
  escapeSqlLiteral,
  runSqlite,
  runSqliteJson,
  runSqliteReadOnlyJson,
  runSqliteTransaction
} from "./sqlite";
export {
  OMP_TITLE_SLOT_BYTES,
  serializeOmpTitleSlot,
  normalizeOmpTitleSlotContent,
  repairOmpTitleOverflowContent,
  repairOmpTitleOverflowFile,
  repairAndNormalizeOmpSessionFile
} from "./transcript/ompTitleOverflow";
export type { OmpTitleSlotInput } from "./transcript/ompTitleOverflow";

export {
  loadNoteGtdMap,
  getNoteGtdStatus,
  setNoteGtdStatus,
  setNotesGtdStatus,
  clearNoteGtdStatus,
  clearNotesGtdStatus,
  clearNotesGtdByStatus
} from "./notes/gtd";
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

export type { UiLocale, UiLanguagePreference } from "./i18n/locales";
export {
  UI_LANGUAGE_SETTING,
  UI_LANGUAGE_AUTO,
  UI_LOCALES,
  UI_LANGUAGE_OPTIONS,
  NATIVE_LOCALE_LABELS,
  normalizeSystemLocale,
  normalizeUiLanguagePreference,
  isUiLocale,
  loadCatalogs,
  setLocalesDir,
  translateKey,
  getCatalogForLocale,
  interpolate,
  resetI18nCache,
  resolveUiLocale,
  OUTPUT_LANGUAGE_AUTO,
  OUTPUT_LANGUAGE_OPTIONS,
  DEFAULT_CATALOG_OUTPUT_LANGUAGE,
  normalizeOutputLanguagePreference,
  resolveEffectiveOutputLanguage,
  normalizeSummaryLanguageTag,
  summaryLanguagesMatch
} from "./i18n";

export type { AgentProvider, AgentSession, CatalogSessionRow } from "./catalog/types";
export { toAgentSession } from "./catalog/types";
export {
  queryCatalogSessions,
  findExistingCatalogSessionKeys,
  getCatalogSessionDetail,
  getSessionSummaryFromCatalog,
  readSessionTranscriptText,
  readSessionTranscriptSlice
} from "./catalog/queries";
export type {
  CatalogArchiveScope,
  CatalogSessionWithMeta,
  CatalogSessionQueryOptions,
  CatalogSessionQueryResult,
  CatalogSessionDetail,
  SessionTranscriptView,
  SessionTranscriptSliceOptions,
  FormattedSessionTurn,
  SessionTranscriptSliceResult
} from "./catalog/queries";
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
  cleanSessionTitle,
  setUserTitleInCatalog,
  clearUserTitleInCatalog,
  setSessionSummaryInCatalog,
  archiveSessionsInCatalog,
  unarchiveSessionsInCatalog,
  unarchiveAllSessionsInCatalog,
  unarchiveSessionInCatalog
} from "./catalog/mutations";
export {
  upsertAcpSessionInCatalog,
  deleteAcpSessionFromCatalog,
  syncAcpRecordsIntoCatalog,
  buildAcpTranscriptRefs,
  catalogDbForPanelHome,
  countAcpCatalogSessions
} from "./catalog/acpCatalog";
export type { AcpCatalogRecordInput } from "./catalog/acpCatalog";
export {
  acpSessionsPath,
  acpThreadPath,
  acpStoreLockPath,
  ensureAcpStoreDirs,
  loadAcpSessionRecords,
  getAcpSessionRecord,
  findAcpSessionRecordByNativeSession,
  insertAcpSessionRecord,
  updateAcpSessionRecord,
  deleteAcpSessionRecord,
  loadAcpThreadMessages,
  appendAcpThreadMessage,
  deleteAcpThreadMessage
} from "./acp/store";
export type { AcpSessionStoreRecord, AcpThreadStoreMessage } from "./acp/store";
export {
  loadProjectAliasesMap,
  getProjectAliasFromCatalog,
  setProjectAliasInCatalog,
  setProjectAliasById,
  upsertProjectAliasesBatch,
  ensureProjectsCatalogSchema,
  ensureProjectForPath,
  reconcileProjectsFromSessions,
  listProjects,
  resolveProjectCwd,
  resolveProjectCwdForPath,
  resolveIndexedProjectId,
  setProjectLocalPath,
  setProjectPinnedInCatalog,
  archiveProjectInCatalog,
  unarchiveProjectInCatalog,
  unarchiveProjectForPathIfArchived,
  setProjectKeptVisibleInCatalog,
  unarchiveAllProjectsInCatalog,
  getProjectById,
  listProjectPathVariants,
  mergeProjectsInCatalog,
  splitProjectPathInCatalog,
  tidyProjectsInCatalog,
  moveSessionToProjectInCatalog
} from "./catalog/projects";
export type { ProjectRow, ResolveProjectCwdResult } from "./catalog/projects";

export {
  loadAllAgentSessions,
  syncAgentSessions
} from "./sessionSync";
export type {
  AgentSessionSyncOptions,
  AgentSessionSyncResult,
  AgentSessionProviderSyncResult,
  SessionSyncStalePolicy,
  SyncableAgentProvider
} from "./sessionSync";

export type { PreviewHomes, PreviewMessage, SessionPreviewResult } from "./transcript/types";
export {
  DEFAULT_AGENT_HOMES,
  defaultAgentHomeValue,
  defaultAlmaHome,
  defaultCursorIdeUserDataHome,
  defaultGrokHome,
  resolveGrokHome,
  agentHomeDiffersFromDefault,
  sanitizeAgentHomes
} from "./transcript/homes";
export type { AgentHomeKey, AgentHomesSettings } from "./transcript/homes";
export {
  extractPreviewContent,
  extractTextFromContent,
  finalizePreviewMessages,
  isConversationPreviewText,
  isUserOrAssistantRole,
  normalizePreviewText
} from "./transcript/text";
export type { ExtractedPreviewContent, FinalizePreviewOptions } from "./transcript/text";

export type { ActiveGtdStatus, GtdStatus } from "./gtd/types";
export { GTD_ACTIVE_STATUSES, GTD_STATUSES, isActiveGtdStatus, isGtdStatus } from "./gtd/types";
export {
  getSessionGtdStatus,
  setSessionGtdStatus,
  setSessionsGtdStatus,
  clearSessionGtdStatus,
  clearSessionsGtdStatus,
  clearSessionGtdByStatus,
  loadSessionGtdMap,
  sessionGtdKey
} from "./gtd/store";

export {
  sessionTodolistAbsPath,
  sessionTodolistRelMdPath,
  sessionDirKey,
  sessionNoteRelDir,
  sessionNoteAbsDir,
  NOTES_ROOT_SEGMENT,
  notesRoot,
  absFromRelMdPath,
  relMdPathFromAbs,
  isNotesMarkdownPath,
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
  ownerJsonPath,
  serializeOwner,
  parseOwnerJson,
  projectDirKey,
  type NoteScope,
  type NoteOwner,
  type LibraryNoteOwner,
  type ProjectNoteOwner,
  type SessionNoteOwner,
  type NoteOwnerJson,
  LIBRARY_REL_DIR
} from "./notes/paths";
export type { NoteRecord, NoteDirectoryRecord, TaskRecord } from "./notes/catalogNotes";
export {
  listAllNotes,
  getNoteById,
  getNoteByRelPath,
  listSessionNotes,
  listLibraryNotes,
  listProjectNotes,
  listAllNoteDirectories,
  getNoteDirectoryByRelDir,
  upsertNoteDirectoryRecord,
  deleteNoteDirectoriesByRelDirs,
  renameNoteDirectoryInCatalog,
  listTasks,
  listTaskSessionDetails,
  listTaskSessionLinks,
  listTaskSessionProjects,
  findTaskNoteIdForSession,
  upsertNoteRecord,
  deleteNoteRecord,
  deleteNotesByRelPaths,
  loadSessionNoteFlags,
  loadProjectNoteFlags,
  getCatalogMeta,
  setCatalogMeta,
  listLegacySessionNotes,
  listLegacyProjectNotes,
  type TaskSessionDetail,
  type TaskSessionLink
} from "./notes/catalogNotes";
export { NotesStore, type ImportNotesResult } from "./notes/store";
export type { NoteLink, NoteSubtree, NoteTreeNode } from "./notes/links";
export {
  listAllNoteLinks,
  getParentLink,
  listChildLinks,
  deleteLinksForNote,
  clearParentLink,
  listLinkedChildNoteIds,
  listChildCounts,
  collectDescendantIds,
  wouldCreateCycle,
  setParentLink,
  getNoteSubtree,
  resolveLinkRoot
} from "./notes/links";
export { reconcileNotesIndex, migrateLegacyNotesToDisk } from "./notes/reconcile";
export {
  parseNoteDocument,
  buildNoteDocument,
  extractTitle,
  noteTitle,
  contentPreview,
  workFieldsFromFrontmatter,
  type NoteFrontmatter,
  type NoteWorkFields,
  type ParsedNoteDocument
} from "./notes/frontmatter";
export {
  TASK_KNOWLEDGE_BEGIN,
  TASK_KNOWLEDGE_END,
  UNTITLED_TASK_NAME,
  isTaskFrontmatter,
  taskName,
  taskPromptBody,
  ensureTaskKnowledgeRegion,
  newTaskBody,
  normalizeTaskDocument,
  type NormalizedTaskDocument
} from "./notes/taskNote";
export {
  loadNoteWorkMap,
  setNoteWork,
  clearNoteWork,
  syncNoteWorkFromFrontmatter,
  ensureTaskSessionIndex,
  isWorkNote,
  splitSessionKey
} from "./notes/work";
export {
  localDateString,
  formatNoteFilename,
  nextNoteFilename,
  parseNoteFilename,
  normalizeNoteFilename,
  noteAssetsDirName,
  noteStem,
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

export {
  SEARCH_SCHEMA_VERSION,
  SEARCH_INDEX_SCHEMA_SQL,
  ensureSearchIndexSchema,
  readSearchIndexMeta,
  getIndexedSessionTurnCount,
  resetSearchIndexSchemaCache,
  closeSearchReadConnections,
  hasInProcessSqlite,
  MAX_CJK_META_BIGRAMS,
  MAX_CJK_BODY_BIGRAMS,
  syncSearchIndex,
  queryUnifiedSearch,
  fuzzySubsequenceScore,
  extractBestSnippet,
  extractTopSnippets,
  querySessionRecall,
  extractUniqueCjkBigrams,
  extractLastAssistantSnippet,
  isCjkBigramTerm,
  splitQueryIntoTerms,
  extractMatchTermsForSnippet,
  segmentCjkTermForFallback,
  RECALL_CUE_RE,
  extractRecallTerms,
  isRecallEntityTerm,
  isRecallStopword,
  type RecallTerm,
  type SessionTurn,
  type SearchArchiveScope,
  type SearchDocType,
  type SearchProjectScopeInput,
  type SearchPageSpec,
  type SearchIndexMeta,
  type UnifiedSearchRequest,
  type UnifiedSearchHit,
  type UnifiedSearchColumnResult,
  type UnifiedSearchResult,
  type SessionRecallRequest,
  type SessionRecallHit,
  type SessionRecallResult,
  type SyncSearchIndexOptions,
  type SearchIndexSyncStats
} from "./search";
export { searchIndexDbPath } from "./panelHome";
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
  isFuturePeriod,
  type ReportPeriodType,
  type CalendarPeriodRange,
  type CalendarCell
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
  AgentPluginSelfCheckContext,
  AgentPluginSelfCheckItem,
  AgentPluginSelfCheckResult,
  PluginHealthCheck,
  PluginHealthReport,
  PluginHealthStatus,
  PluginSelfCheckOptions,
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
  PluginStoreState,
  ProviderSyncContext,
  ProviderSyncResult,
  ProviderSyncSession
} from "./providers";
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
