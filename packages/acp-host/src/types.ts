export type BuiltinAcpAgentProvider =
  | "codex"
  | "claude"
  | "agy"
  | "grok"
  | "opencode"
  | "pi"
  | "prime"
  | "omp";

export type AcpAgentProvider = BuiltinAcpAgentProvider | (string & {});

export interface AcpAgentLaunchConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** ACP `McpServerStdio` shape passed to `session/new` / `session/load` / `session/resume`. */
export interface AcpMcpServer {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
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

export interface IncomingAcpImage {
  mimeType: string;
  fileName: string;
  data: string;
}

export type AcpMessageKind = "user" | "pipeline_event";

export interface AcpSendOptions {
  contextPrefix?: string;
  pipelineId?: string;
  messageKind?: AcpMessageKind;
  wakeupEventIds?: string[];
  suppressUserEcho?: boolean;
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
  toolCallId?: string;
  status?: string;
  pipelineId?: string;
  messageKind?: AcpMessageKind;
  wakeupEventIds?: string[];
}

export interface AcpMode {
  id: string;
  name: string;
}

export interface AcpSessionModes {
  currentModeId: string;
  availableModes: AcpMode[];
}

export interface SessionUpdatePayload {
  sessionId: string;
  update: {
    sessionUpdate: string;
    [key: string]: unknown;
  };
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface AcpPendingPermission {
  requestId: string;
  sessionId: string;
  title: string;
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export type AcpHostStatus =
  | "connecting"
  | "ready"
  | "thinking"
  | "running"
  | "needs_input"
  | "stopped"
  | "error";

export type AcpTurnPhase = "thinking" | "replying" | "tool";

export interface AcpAuthMethodSummary {
  id: string;
  name: string;
  description?: string;
  type?: "agent" | "env_var" | "terminal";
}

export interface AcpAgentCapabilitiesSummary {
  loadSession: boolean;
  resumeSession: boolean;
  forkSession: boolean;
  listSessions: boolean;
  deleteSession: boolean;
  closeSession: boolean;
  additionalDirectories: boolean;
  imageUpload: boolean;
  audioUpload: boolean;
  embeddedContext: boolean;
  mcpHttp: boolean;
  mcpSse: boolean;
  mcpAcp: boolean;
  authLogout: boolean;
  authStatus: boolean;
  authMethods: AcpAuthMethodSummary[];
  providers: boolean;
  steering: boolean;
}

export interface LongChatMemorySummary {
  compactCount: number;
  factsCount: number;
  summaryNodesCount: number;
  sessionTokenGrowth: number;
  sessionTokenBudget: number;
  sessionCharGrowth: number;
  sessionCharBudget: number;
  isCompacting: boolean;
}

export const LONG_CHAT_PIPELINE_PROTOCOL_VERSION = 2;

export interface AcpHostSnapshot {
  record: AcpSessionRecord;
  messages: AcpChatMessage[];
  modes: AcpMode[];
  modeId?: string;
  configOptions: AcpConfigOption[];
  commands: AcpAvailableCommand[];
  usage?: AcpUsageInfo;
  longChat?: LongChatMemorySummary;
  status: AcpHostStatus;
  statusDetail?: string;
  isRunning: boolean;
  isConnecting: boolean;
  imageUpload: boolean;
  capabilities?: AcpAgentCapabilitiesSummary;
  pendingPermission: AcpPendingPermission | null;
  terminalAddress?: string;
  socketPath?: string;
  mcpServerNames?: string[];
  dispatchOnly?: boolean;
  pipelineProtocolVersion?: number;
}

/** Messages sent from attached UDS client -> AcpSessionHost. */
export type AcpHostClientRequest =
  | { type: "attach"; id?: string }
  | {
      type: "send";
      id?: string;
      text: string;
      images?: IncomingAcpImage[];
      contextPrefix?: string;
      pipelineId?: string;
      messageKind?: AcpMessageKind;
      wakeupEventIds?: string[];
      suppressUserEcho?: boolean;
    }
  | {
      type: "annotateMessage";
      id?: string;
      messageId: string;
      pipelineId: string;
    }
  | { type: "cancel"; id?: string }
  | { type: "setMode"; id?: string; modeId: string }
  | {
      type: "setConfigOption";
      id?: string;
      configId: string;
      value: string | boolean;
      valueType?: "select" | "boolean";
      source?: "configOption" | "mode" | "model";
    }
  | { type: "resolvePermission"; id?: string; requestId: string; outcome: AcpPermissionOutcome }
  | { type: "reconnect"; id?: string }
  | { type: "compact"; id?: string }
  | { type: "ping"; id?: string };

/** Events pushed from AcpSessionHost -> attached UDS clients. */
export type AcpHostEvent =
  | { type: "snapshot"; id?: string; snapshot: AcpHostSnapshot }
  | { type: "record"; record: AcpSessionRecord }
  | { type: "message"; message: AcpChatMessage }
  | { type: "messageUpdate"; message: AcpChatMessage }
  | { type: "messageRemove"; id: string }
  | {
      type: "assistantDelta";
      id: string;
      text: string;
      thinking: string;
      toolCalls?: AcpToolCallInfo[];
      streaming: boolean;
    }
  | { type: "assistantDone"; message: AcpChatMessage; streaming: false }
  | {
      type: "status";
      status: AcpHostStatus;
      phase?: AcpTurnPhase;
      detail?: string;
      progress?: { completed: number; total: number };
      isRunning: boolean;
      isConnecting: boolean;
    }
  | { type: "commands"; commands: AcpAvailableCommand[] }
  | {
      type: "config";
      modes: AcpMode[];
      modeId?: string;
      configOptions: AcpConfigOption[];
      imageUpload: boolean;
      capabilities?: AcpAgentCapabilitiesSummary;
    }
  | { type: "usage"; usage: AcpUsageInfo }
  | { type: "longChat"; longChat: LongChatMemorySummary }
  | { type: "permissionRequest"; permission: AcpPendingPermission }
  | { type: "permissionResolved"; requestId: string; outcome: AcpPermissionOutcome }
  | { type: "closing"; reason: string }
  | { type: "error"; id?: string; message: string }
  | { type: "ack"; id?: string; ok: boolean; error?: string }
  | { type: "pong"; id?: string };
