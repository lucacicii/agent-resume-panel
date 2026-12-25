import { AcpAgentProvider } from "../acp/types";
import { AgentProvider, AgentSession } from "../history/types";
import { summaryLanguagesMatch } from "@agent-resume/core/extension";
import type { LlmOutputLanguage } from "@agent-resume/core/extension";

export type CatalogStalePolicy = "off" | "purge";

export interface CatalogSettings {
  dbPath: string;
  stalePolicy: CatalogStalePolicy;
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
  transcript_kind?: string | null;
  transcript_refs?: string | null;
  session_summary?: string | null;
  session_summary_language?: string | null;
  session_summary_at_ms?: number | null;
  project_id?: string | null;
  native_project_path?: string | null;
  panel_archived_at_ms?: number | null;
}

export type SessionSummaryPolicy = "match" | "any";

export function toAgentSession(
  row: CatalogSessionRow,
  outputLanguage?: LlmOutputLanguage,
  summaryPolicy: SessionSummaryPolicy = "match"
): AgentSession {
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

  if (row.archived) {
    session.archived = true;
  }
  if (row.hidden) {
    session.panelArchived = true;
  }
  if (row.panel_archived_at_ms != null && Number.isFinite(row.panel_archived_at_ms)) {
    session.panelArchivedAtMs = Number(row.panel_archived_at_ms);
  }
  const native = row.native_project_path?.trim();
  if (native) {
    session.nativeProjectPath = native;
    session.projectOverridden = row.project_path.trim() !== native;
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
    session.acpProvider = row.acp_provider as AcpAgentProvider;
  }
  const summary = row.session_summary?.trim();
  if (
    summary &&
    (summaryPolicy === "any" ||
      (outputLanguage && summaryLanguagesMatch(row.session_summary_language, outputLanguage)))
  ) {
    session.sessionSummary = summary;
  }
  const projectId = row.project_id?.trim();
  if (projectId) {
    session.projectId = projectId;
  }

  return session;
}

