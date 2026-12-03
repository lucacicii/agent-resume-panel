export type {
  SearchArchiveScope,
  SearchDocType,
  SearchProjectScopeInput,
  SearchPageSpec,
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
export { syncSearchIndex } from "./indexer";
export {
  queryUnifiedSearch,
  fuzzySubsequenceScore,
  extractBestSnippet,
  extractTopSnippets
} from "./query";
