import { providerRegistry } from "../providers";

export type BuiltinAgentProvider =
  | "codex"
  | "claude"
  | "agy"
  | "grok"
  | "opencode"
  | "pi"
  | "prime"
  | "omp"
  | "cursor"
  | "cursor-ide"
  | "alma"
  | "chat";

export type AgentProvider = BuiltinAgentProvider | (string & {});

/** Underlying ACP agent when provider is "chat". */
type CatalogAcpProvider = "codex" | "claude" | "agy" | "grok" | "opencode" | "pi" | "prime" | "omp" | (string & {});

export interface AgentSession {
  provider: AgentProvider;
  id: string;
  title: string;
  /** Sync-owned original title from the native provider store. */
  nativeTitle?: string;
  /** True when user_title overrides nativeTitle in the panel catalog. */
  titleOverridden?: boolean;
  /** Effective display/grouping path — user-moved when it differs from nativeProjectPath. */
  projectPath: string;
  /** Sync-owned canonical path from the provider (resume/operations should use this). */
  nativeProjectPath?: string;
  /** True when projectPath was reassigned by the user and sync must not revert it. */
  projectOverridden?: boolean;
  /** Logical project id when catalog projects reconcile has run. */
  projectId?: string;
  updatedAt: number;
  model?: string;
  branch?: string;
  source?: string;
  /**
   * When provider is "chat" (ACP), the underlying ACP agent
   * (codex / claude / agy / grok / opencode / pi / prime / omp).
   */
  acpProvider?: CatalogAcpProvider;
  archived?: boolean;
  /** Panel-level archive state (does not mutate native provider storage). */
  panelArchived?: boolean;
  /** Timestamp (ms) when archived in the panel catalog. */
  panelArchivedAtMs?: number;
  messageCount?: number;
  sessionSummary?: string;
  /** Catalog session_summary_at_ms when known. */
  sessionSummaryAtMs?: number;
  lastExitWaiting?: boolean;
}

export interface CatalogSessionRow {
  provider: AgentProvider;
  agent_session_id: string;
  title: string;
  project_path: string;
  updated_at_ms: number;
  archived: number;
  message_count: number | null;
  model: string | null;
  branch: string | null;
  source: string | null;
  acp_provider: string | null;
  user_title: string | null;
  hidden: number;
  last_synced_at_ms: number | null;
  session_summary?: string | null;
  session_summary_language?: string | null;
  session_summary_at_ms?: number | null;
  project_id?: string | null;
  native_project_path?: string | null;
  last_exit_waiting?: number | null;
  panel_archived_at_ms?: number | null;
}

/** Columns every session projection carries; the other CatalogSessionRow columns are optional. */
export type CatalogSessionKeyRow = Pick<
  CatalogSessionRow,
  "provider" | "agent_session_id" | "title" | "project_path" | "updated_at_ms"
> &
  Partial<
    Omit<
      CatalogSessionRow,
      "provider" | "agent_session_id" | "title" | "project_path" | "updated_at_ms"
    >
  >;

export function toAgentSession(row: CatalogSessionKeyRow): AgentSession {
  const userTitle = row.user_title?.trim() || "";
  const nativeTitle = row.title?.trim() || "";
  const title = (userTitle || nativeTitle || row.agent_session_id).trim();
  const session: AgentSession = {
    provider: row.provider,
    id: row.agent_session_id,
    title,
    projectPath: row.project_path,
    updatedAt: row.updated_at_ms
  };

  if (userTitle && nativeTitle && userTitle !== nativeTitle) {
    session.nativeTitle = nativeTitle;
    session.titleOverridden = true;
  }

  const native = row.native_project_path?.trim();
  if (native) {
    session.nativeProjectPath = native;
    session.projectOverridden = row.project_path.trim() !== native;
  }

  if (row.archived) {
    session.archived = true;
  }
  if (row.hidden) {
    session.panelArchived = true;
  }
  if (row.panel_archived_at_ms != null && Number.isFinite(row.panel_archived_at_ms)) {
    session.panelArchivedAtMs = Number(row.panel_archived_at_ms);
  }
  if (row.message_count != null) {
    session.messageCount = row.message_count;
  }
  if (row.model) {
    session.model = row.model;
  }
  if (row.branch) {
    session.branch = row.branch;
  }
  if (row.source) {
    session.source = row.source;
  }
  if (row.acp_provider && row.provider === "chat") {
    const acp = row.acp_provider.trim();
    if (acp && providerRegistry.get(acp)?.manifest.acp) {
      session.acpProvider = acp;
    }
  }
  const summary = row.session_summary?.trim();
  if (summary) {
    session.sessionSummary = summary;
  }
  if (row.session_summary_at_ms != null && Number.isFinite(row.session_summary_at_ms)) {
    session.sessionSummaryAtMs = Number(row.session_summary_at_ms);
  }
  const projectId = row.project_id?.trim();
  if (projectId) {
    session.projectId = projectId;
  }
  if (row.last_exit_waiting) {
    session.lastExitWaiting = true;
  }

  return session;
}
