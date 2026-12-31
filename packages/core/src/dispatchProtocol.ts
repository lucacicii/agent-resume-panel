import { createHash } from "node:crypto";
import * as path from "node:path";

export const DISPATCH_LABEL_CHAT = "arp.dispatch.chat";
export const DISPATCH_LABEL_TASK = "arp.dispatch.task";
export const DISPATCH_LABEL_PIPELINE = "arp.dispatch.pipeline";
export const DISPATCH_LABEL_STAGE = "arp.dispatch.stage";
export const DISPATCH_LABEL_MODE = "arp.dispatch.mode";
export const DISPATCH_LABEL_PROVIDER = "arp.dispatch.provider";
export const DISPATCH_LABEL_PROJECT = "arp.dispatch.project";
export const DISPATCH_LABEL_OUTPUT = "arp.dispatch.output";

export const DISPATCH_SOCKET_FILENAME = "dispatch.sock";

function dispatchChatHash(panelHome: string, chatId: string): string {
  return createHash("sha1")
    .update(`${path.resolve(panelHome)}\0${chatId}`)
    .digest("hex")
    .slice(0, 12);
}

/** Unix domain socket (or Windows named pipe) used by the extension-side dispatch bridge. */
export function dispatchSocketPath(panelHome: string, chatId?: string, instanceSuffix?: string | number): string {
  if (chatId) {
    const hash = dispatchChatHash(panelHome, chatId);
    const suffix = instanceSuffix !== undefined && String(instanceSuffix).trim()
      ? `-${String(instanceSuffix).replace(/[^a-zA-Z0-9_-]/g, "")}`
      : "";
    if (process.platform === "win32") {
      return `\\\\.\\pipe\\agent-resume-dispatch-${hash}${suffix}`;
    }
    return path.join(panelHome, `dispatch-${hash}${suffix}.sock`);
  }
  if (process.platform === "win32") {
    const hash = createHash("sha1").update(path.resolve(panelHome)).digest("hex").slice(0, 12);
    return `\\\\.\\pipe\\agent-resume-dispatch-${hash}`;
  }
  return path.join(panelHome, DISPATCH_SOCKET_FILENAME);
}

/** Directory containing one registry JSON file per active VS Code window bridge for a chat. */
export function dispatchBridgeRegistryDir(panelHome: string, chatId: string): string {
  return path.join(panelHome, "dispatch", `bridges-${dispatchChatHash(panelHome, chatId)}`);
}

/** Per-window bridge registry file path (atomic per process/panel, no shared-file races). */
export function dispatchBridgeEntryPath(panelHome: string, chatId: string, instanceId: string): string {
  const safeId = instanceId.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
  return path.join(dispatchBridgeRegistryDir(panelHome, chatId), `${safeId}.json`);
}

/** Persisted dispatch task history (survives Herdr terminal close / restart). */
export function dispatchTaskHistoryPath(panelHome: string, chatId: string): string {
  return path.join(panelHome, "dispatch", `tasks-${dispatchChatHash(panelHome, chatId)}.json`);
}

/** Single-writer persisted pipeline store for a Long Chat. */
export function dispatchPipelineStorePath(panelHome: string, chatId: string): string {
  return path.join(panelHome, "dispatch", `pipelines-${dispatchChatHash(panelHome, chatId)}.json`);
}

/** Root directory for extension-managed git worktrees (`<panelHome>/worktrees`). */
export function dispatchWorktreesDir(panelHome: string): string {
  return path.join(panelHome, "worktrees");
}

export interface DispatchRegistryEntry {
  chatId: string;
  socketPath: string;
  pid: number;
  updatedAt: number;
}

export type DispatchTaskStatus =
  | "working"
  | "blocked"
  | "error"
  | "done"
  | "stopped"
  | "idle"
  | "unknown";

export type DispatchTaskStopReason = "user" | "coordinator";

export type DispatchPipelineStatus =
  | "active"
  | "queued"
  | "waiting_user"
  | "blocked"
  | "done"
  | "archived";

export type DispatchWorkerMode = "write" | "readonly";

export type ChatTurnKind = "idle" | "user" | "pipeline_event" | "decision_replay";

export interface DispatchLaunchSpec {
  projectPath: string;
  repoRoot: string;
  effectiveDir: string;
  prompt: string;
  provider?: string;
  name?: string;
  stage?: string;
  mode: DispatchWorkerMode;
  outputFile?: string;
}

export type StagedConflictAction =
  | {
      kind: "dispatch_task";
      dispatch: DispatchLaunchSpec;
    }
  | {
      kind: "send_task";
      taskId: string;
      text: string;
      delivery?: "auto" | "immediate" | "queue";
      effectiveDir: string;
      repoRoot: string;
    };

export interface QueuedPipelineAction {
  action: StagedConflictAction;
  effectiveDir: string;
  waitingOnPipelineIds: string[];
  enqueuedAt: number;
}

export interface DispatchPipeline {
  pipelineId: string;
  chatId: string;
  title: string;
  summary: string;
  status: DispatchPipelineStatus;
  defaultMode?: DispatchWorkerMode;
  projectPath?: string;
  repoRoot?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  activeWorkerId?: string;
  authorizedPlan?: string;
  queuedAction?: QueuedPipelineAction;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
}

export interface PendingWorkerFollowUp {
  id: string;
  text: string;
  filePath?: string;
  createdAt: number;
  notBeforeMs?: number;
  fallbackSendAtMs?: number;
  maxWaitAtMs?: number;
}

export interface PipelineWakeupEvent {
  id: string;
  pipelineId: string;
  taskId: string;
  status: DispatchTaskStatus;
  eventKey: string;
  summaryLine: string;
  detailPayload: string;
  retryCount?: number;
  notBeforeMs?: number;
  createdAt: number;
}

export interface RetiredTaskRecord {
  retiredAt: number;
  supersededByTaskId?: string;
  reason: "worktree_migrated" | "replaced";
}

export type DispatchPendingDecision =
  | {
      decisionId: string;
      kind: "route";
      chatId: string;
      originalMessageId?: string;
      originalText: string;
      reason: string;
      candidates: Array<{
        pipelineId: string;
        title: string;
        status: DispatchPipelineStatus;
        projectName?: string;
        activeWorkerSummary?: string;
      }>;
      createdAt: number;
    }
  | {
      decisionId: string;
      kind: "repo_conflict";
      chatId: string;
      pipelineId: string;
      pipelineTitle: string;
      effectiveDir: string;
      repoRoot: string;
      isGitRepo: boolean;
      hasUnbornHead: boolean;
      hasDirtyWorkingTree: boolean;
      conflictingPipelines: Array<{
        pipelineId: string;
        title: string;
        status: DispatchPipelineStatus;
      }>;
      conflictingOrphanTaskIds: string[];
      stagedAction: StagedConflictAction;
      previousPipelineStatus?: DispatchPipelineStatus;
      createdPlaceholderPipeline?: boolean;
      lastError?: string;
      requiresAbortConfirm?: boolean;
      createdAt: number;
    };

export interface DispatchPipelineStoreFile {
  version: 1;
  chatId?: string;
  pipelines: DispatchPipeline[];
  pendingDecisions: DispatchPendingDecision[];
  pendingFollowUpsByTaskId: Record<string, PendingWorkerFollowUp[]>;
  retiredTasksById: Record<string, RetiredTaskRecord>;
  transitionSeqByTaskId: Record<string, number>;
  handledEventKeys: string[];
  pendingWakeups: PipelineWakeupEvent[];
}

export interface DispatchTask {
  taskId: string;
  address: string;
  name: string | null;
  projectPath: string;
  provider: string;
  status: DispatchTaskStatus;
  rawState: string | null;
  stopReason?: DispatchTaskStopReason;
  message?: string;
  progress?: number;
  title?: string;
  terminalState: string;
  createdAt: number;
  finishedAt?: number;
  exitCode?: number;
  outputFile?: string;
  sessionRef?: { provider: string; id: string };
  sessionFile?: string;
  /** Timestamp (ms) of the last dispatch/follow-up sent to this worker. */
  lastSentAt?: number;
  pipelineId?: string;
  stage?: string;
  mode?: DispatchWorkerMode;
  retiredAt?: number;
  supersededByTaskId?: string;
}

export interface DispatchRpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface DispatchRpcResponse {
  id: string;
  result?: unknown;
  error?: string;
}

export const DISPATCH_METHODS = [
  "dispatch_task",
  "list_tasks",
  "wait_task",
  "send_task",
  "stop_task",
  "read_task",
  "create_pipeline",
  "list_pipelines",
  "update_pipeline",
  "stop_pipeline",
  "request_pipeline_route"
] as const;

export type DispatchMethod = (typeof DISPATCH_METHODS)[number];

export interface DispatchTaskResultPayload {
  source: "output_file" | "session_transcript" | "screen_tail" | "none";
  text: string;
  truncated: boolean;
  totalChars?: number;
  outputFile?: string;
  sessionRef?: { provider: string; id: string };
}

export interface DispatchableProviderInfo {
  id: string;
  label: string;
}

export interface DispatchProviderRegistryLike {
  all(): Array<{
    manifest: {
      id: string;
      label: string;
      capabilities: { handoffCli?: boolean };
    };
    hooks: {
      cli?: { buildHandoffCommand?: unknown };
    };
  }>;
  matchAlias(normalized: string): string | undefined;
}

const DISPATCH_PROVIDER_ALIASES: Record<string, string> = {
  "claude-code": "claude",
  claudecode: "claude",
  "claude code": "claude",
  "openai-codex": "codex",
  "codex-cli": "codex",
  antigravity: "agy",
  "agy-cli": "agy",
  "oh-my-pi": "omp",
  ohmypi: "omp",
  "grok-build": "grok",
  grokbuild: "grok",
  "grok-cli": "grok",
  "open-code": "opencode",
  "pi-coding-agent": "pi",
  "prime-cli": "prime"
};

/** List all registered providers capable of running as a dispatched CLI worker. */
export function listDispatchableProviders(
  registry: DispatchProviderRegistryLike
): DispatchableProviderInfo[] {
  const providers: DispatchableProviderInfo[] = [];
  for (const plugin of registry.all()) {
    if (plugin.manifest.capabilities.handoffCli && typeof plugin.hooks.cli?.buildHandoffCommand === "function") {
      providers.push({ id: plugin.manifest.id, label: plugin.manifest.label });
    }
  }
  // Keep default dispatcher worker (`omp`) first for clear ordering in prompts and UI hints.
  providers.sort((a, b) => (a.id === "omp" ? -1 : b.id === "omp" ? 1 : 0));
  return providers;
}

/** Normalize a provider id, display label, or common alias to a dispatchable provider. */
export function resolveDispatchProvider(
  raw: string,
  registry: DispatchProviderRegistryLike
): DispatchableProviderInfo | undefined {
  const norm = raw.trim().toLowerCase().replace(/^@+/, "");
  if (!norm) {
    return undefined;
  }
  const available = listDispatchableProviders(registry);
  const byId = new Map(available.map((entry) => [entry.id.toLowerCase(), entry]));

  const direct = byId.get(norm);
  if (direct) {
    return direct;
  }
  const aliasTarget = DISPATCH_PROVIDER_ALIASES[norm];
  if (aliasTarget) {
    const mapped = byId.get(aliasTarget);
    if (mapped) {
      return mapped;
    }
  }
  const byLabel = available.find((entry) => entry.label.toLowerCase() === norm);
  if (byLabel) {
    return byLabel;
  }
  const matched = registry.matchAlias(norm);
  if (matched) {
    return byId.get(matched.toLowerCase());
  }
  return undefined;
}
