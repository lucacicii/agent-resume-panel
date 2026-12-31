import { createHash } from "node:crypto";
import * as path from "node:path";

export const DISPATCH_LABEL_CHAT = "arp.dispatch.chat";
export const DISPATCH_LABEL_TASK = "arp.dispatch.task";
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
  "read_task"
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
