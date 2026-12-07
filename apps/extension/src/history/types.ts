import { AcpAgentProvider } from "../acp/types";

export type AgentProvider = "codex" | "claude" | "agy" | "grok" | "opencode" | "pi" | "prime" | "omp" | "cursor" | "cursor-ide" | "alma" | "chat";

export interface AgentSession {
  provider: AgentProvider;
  id: string;
  title: string;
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
  codexHome: string;
  claudeHome: string;
  antigravityHome: string;
  grokHome: string;
  opencodeHome: string;
  piHome: string;
  primeHome: string;
  ompHome: string;
  cursorHome: string;
  cursorIdeUserDataHome: string;
  almaHome: string;
  showArchivedCodex: boolean;
  showArchivedOpenCode: boolean;
  showSubagentCodex: boolean;
  showSubagentClaude: boolean;
  showSubagentGrok: boolean;
  showSubagentOpenCode: boolean;
  showSubagentPi: boolean;
  showSubagentPrime: boolean;
  showSubagentOmp: boolean;
  showArchivedCursorIde: boolean;
  showSubagentCursorIde: boolean;
  showIncognitoAlma: boolean;
  showSubagentAlma: boolean;
  showTempWorkspaceAlma: boolean;
}

export interface HistoryLoadResult {
  sessions: AgentSession[];
  warnings: string[];
}
