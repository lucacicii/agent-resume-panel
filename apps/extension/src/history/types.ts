import type {
  AgentProvider as CoreAgentProvider,
  ResolvedPluginSettings
} from "@agent-resume/core/extension";
import { AcpAgentProvider } from "../acp/types";

export type AgentProvider = CoreAgentProvider;

export interface AgentSession {
  provider: AgentProvider;
  id: string;
  title: string;
  /** Sync-owned original title from the native provider store. */
  nativeTitle?: string;
  /** True when user_title overrides nativeTitle in the panel catalog. */
  titleOverridden?: boolean;
  projectPath: string;
  /** Sync-owned canonical path from the provider (resume/operations should use this). */
  nativeProjectPath?: string;
  /** True when projectPath was reassigned by the user and sync must not revert it. */
  projectOverridden?: boolean;
  /** Logical catalog project id when projects schema v2 is available. */
  projectId?: string;
  updatedAt: number;
  model?: string;
  branch?: string;
  source?: string;
  archived?: boolean;
  panelArchived?: boolean;
  panelArchivedAtMs?: number;
  messageCount?: number;
  acpProvider?: AcpAgentProvider;
  sessionSummary?: string;
}

export interface HistoryLoadOptions {
  panelHome: string;
  pluginSettings: ResolvedPluginSettings;
}

export interface HistoryLoadResult {
  sessions: AgentSession[];
  warnings: string[];
}
