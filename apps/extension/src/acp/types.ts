import type { AcpAgentProvider as HostAcpAgentProvider } from "@agent-resume/acp-host";
export type {
  AcpAgentCapabilitiesSummary,
  AcpAuthMethodSummary
} from "@agent-resume/acp-host";

export type AcpAgentProvider = HostAcpAgentProvider;

export interface AcpAgentLaunchConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface AcpSessionRecord {
  id: string;
  title: string;
  projectPath: string;
  provider: AcpAgentProvider;
  acpSessionId?: string;
  currentModeId?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  source?: string;
}

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOptionGroup {
  group: string;
  name: string;
  options: AcpConfigOptionChoice[];
}

export type AcpConfigOption =
  | {
      id: string;
      name: string;
      description?: string;
      category?: string;
      type: "select";
      currentValue: string;
      options: AcpConfigOptionChoice[];
      groups?: AcpConfigOptionGroup[];
      source: "configOption" | "mode" | "model";
    }
  | {
      id: string;
      name: string;
      description?: string;
      category?: string;
      type: "boolean";
      currentValue: boolean;
      source: "configOption";
    };

export interface AcpAvailableCommand {
  name: string;
  description: string;
  inputHint?: string;
}

export interface AcpPlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: string;
}

export interface AcpUsageInfo {
  used?: number;
  size?: number;
  costAmount?: number;
  costCurrency?: string;
}

export type AcpChatMessageRole = "user" | "assistant" | "system" | "tool" | "plan";

export type AcpToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export interface AcpToolCallLocation {
  path: string;
  line?: number;
}

export interface AcpToolCallInfo {
  toolCallId: string;
  title: string;
  kind: string;
  status: AcpToolCallStatus;
  locations?: AcpToolCallLocation[];
  content?: unknown[];
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AcpImageAttachment {
  id: string;
  mimeType: string;
  fileName: string;
  /** Path relative to panelHome, e.g. acp/attachments/{chatId}/{msgId}/{id}.png */
  storagePath: string;
}

export interface AcpChatMessage {
  id: string;
  role: AcpChatMessageRole;
  text: string;
  thinking?: string;
  planEntries?: AcpPlanEntry[];
  timestamp: number;
  images?: AcpImageAttachment[];
  toolCalls?: AcpToolCallInfo[];
  /** @deprecated Legacy field from standalone tool messages */
  toolCallId?: string;
  /** @deprecated Legacy field from standalone tool messages */
  status?: string;
}

export interface SessionUpdatePayload {
  sessionId: string;
  update: {
    sessionUpdate: string;
    [key: string]: unknown;
  };
}
