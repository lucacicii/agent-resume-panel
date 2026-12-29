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
} from "./types";
export {
  SEARCH_SCHEMA_VERSION,
  SEARCH_INDEX_SCHEMA_SQL,
  ensureSearchIndexSchema,
  readSearchIndexMeta,
  getIndexedSessionTurnCount,
  resetSearchIndexSchemaCache,
  closeSearchReadConnections,
  hasInProcessSqlite
} from "./db";
export {
  extractUniqueCjkBigrams,
  extractLastAssistantSnippet,
  isCjkBigramTerm,
  type SessionTurn
} from "./extract";
export {
  splitQueryIntoTerms,
  extractMatchTermsForSnippet,
  segmentCjkTermForFallback
} from "./tokenize";
export {
  extractRecallTerms,
  isRecallEntityTerm,
  isRecallStopword,
  type RecallTerm
} from "./recallTerms";
export { syncSearchIndex } from "./indexer";
export {
  queryUnifiedSearch,
  fuzzySubsequenceScore,
  extractBestSnippet,
  extractTopSnippets
} from "./query";
export {
  querySessionRecall,
  type SessionRecallRequest,
  type SessionRecallHit,
  type SessionRecallResult
} from "./recall";
