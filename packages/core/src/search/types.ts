import type { AgentProvider } from "../catalog/types";
import type { GtdStatus } from "../gtd/types";
import type { NoteScope } from "../notes/paths";

export type SearchDocType = "session" | "acp" | "note";
export type SearchArchiveScope = "active" | "archived" | "all";

export interface SearchProjectScopeInput {
  projectPath?: string;
  projectId?: string;
  candidatePaths?: string[];
  expandedRoots?: string[];
  portableRoots?: string[];
}

export interface SearchPageSpec {
  offset?: number;
  limit?: number;
}

export interface UnifiedSearchRequest {
  indexDbPath: string;
  query?: string;
  /** Optional multi-query synonym/alias list (up to 6) fused via RRF. */
  queries?: string[];
  projectScope?: SearchProjectScopeInput;
  /** Optional provider filter (matches session provider or ACP acp_provider). */
  providers?: string[];
  gtdFilter?: string | null;
  /** Filter docs updated at or after this Unix ms timestamp. */
  sinceMs?: number;
  /** Filter docs updated at or before this Unix ms timestamp. */
  untilMs?: number;
  /** Archive filter: 'active' (archived=0), 'archived' (archived=1), or 'all'. */
  archiveScope?: SearchArchiveScope;
  /** Max characters per extracted snippet (default 140). */
  snippetChars?: number;
  /** Max context snippets returned per hit (default 2, max 5). */
  maxSnippets?: number;
  sessionsPage?: SearchPageSpec;
  acpPage?: SearchPageSpec;
  notesPage?: SearchPageSpec;
  /** Optional subset of columns to query (defaults to all three in parallel). */
  columns?: SearchDocType[];
  /** When true, also compute a cross-column globally ranked merged result. */
  mergeColumns?: boolean;
  /** Pagination spec for merged mode (used when mergeColumns=true). */
  mergedPage?: SearchPageSpec;
}

export interface UnifiedSearchHit {
  docType: SearchDocType;
  docKey: string;
  provider: string;
  acpProvider?: string;
  id: string;
  title: string;
  /** Original provider title when overridden by a panel display title. */
  nativeTitle?: string;
  summary?: string;
  projectPath: string;
  projectId?: string;
  branch?: string;
  gtdStatus?: GtdStatus;
  scope?: NoteScope;
  relMdPath?: string;
  filename?: string;
  linkedSessionKey?: string;
  createdAt?: number;
  updatedAt: number;
  updatedAtIso?: string;
  archived?: boolean;
  panelArchived?: boolean;
  /** Present and false when a session/ACP hit has no indexed transcript body. */
  hasTranscript?: boolean;
  /** Primary context snippet extracted around the highest-density matched region. */
  snippet?: string;
  /** Top non-overlapping context snippets for body/content hits. */
  snippets?: string[];
  /** Compact snippet from the final assistant reply (helps assess task completion). */
  lastAssistantSnippet?: string;
  /** Total conversation turns indexed for this session/ACP thread. */
  turnCount?: number;
  /** Which field primarily drove the match. */
  matchSource?: "title" | "summary" | "project" | "branch" | "filename" | "body" | "fuzzy";
  /** Which sub-queries matched this document when multi-query RRF was used. */
  matchedQueries?: string[];
  score: number;
}

export interface UnifiedSearchColumnResult {
  items: UnifiedSearchHit[];
  total: number;
  hasMore: boolean;
}

export interface UnifiedSearchResult {
  sessions: UnifiedSearchColumnResult;
  acp: UnifiedSearchColumnResult;
  notes: UnifiedSearchColumnResult;
  /** Populated when UnifiedSearchRequest.mergeColumns is true. */
  merged?: UnifiedSearchColumnResult;
  indexedCounts: {
    sessions: number;
    acp: number;
    notes: number;
  };
  queryTimeMs: number;
}

export interface SyncSearchIndexOptions {
  catalogDbPath: string;
  indexDbPath: string;
  panelHome: string;
  /** Resolved agent homes keyed by provider id. */
  homes?: Record<string, string>;
  outputLanguage?: string;
  /** Optional cap for body text stored per document (chars). Default 512_000. */
  maxBodyChars?: number;
}

export interface SearchIndexSyncStats {
  totalDocs: number;
  indexedSessions: number;
  indexedAcp: number;
  indexedNotes: number;
  updatedDocs: number;
  deletedDocs: number;
  skippedDocs: number;
  durationMs: number;
}

export interface SearchIndexMeta {
  schemaVersion?: string;
  lastSyncedAtMs?: number;
  lastCatalogMtimeMs?: number;
}

export interface SearchDocRowInput {
  docType: SearchDocType;
  docKey: string;
  provider: string;
  acpProvider: string;
  itemId: string;
  title: string;
  nativeTitle?: string;
  summary: string;
  projectPath: string;
  projectId: string;
  projectsText: string;
  branch: string;
  gtdStatus: string;
  scope: string;
  relMdPath: string;
  filename: string;
  linkedSessionKey: string;
  body: string;
  bodyLen: number;
  cjkMeta: string;
  cjkBody: string;
  lastAssistantSnippet: string;
  turnCount: number;
  createdAtMs: number;
  updatedAtMs: number;
  archived: number;
  panelArchived: number;
  metaSig: string;
  bodySig: string;
}

export interface SearchDocMetaUpdateInput {
  docKey: string;
  provider: string;
  acpProvider: string;
  title: string;
  nativeTitle?: string;
  summary: string;
  projectPath: string;
  projectId: string;
  projectsText: string;
  branch: string;
  gtdStatus: string;
  scope: string;
  relMdPath: string;
  filename: string;
  linkedSessionKey: string;
  cjkMeta: string;
  updatedAtMs: number;
  archived: number;
  panelArchived: number;
  metaSig: string;
}

export type _UnusedAgentProviderRef = AgentProvider;
