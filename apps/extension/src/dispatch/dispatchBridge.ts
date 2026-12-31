import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  DISPATCH_LABEL_CHAT,
  DISPATCH_LABEL_MODE,
  DISPATCH_LABEL_OUTPUT,
  DISPATCH_LABEL_PIPELINE,
  DISPATCH_LABEL_PROJECT,
  DISPATCH_LABEL_PROVIDER,
  DISPATCH_LABEL_STAGE,
  DISPATCH_LABEL_TASK,
  dispatchBridgeEntryPath,
  dispatchSocketPath,
  dispatchTaskHistoryPath,
  firstCommandToken,
  listDispatchableProviders,
  providerRegistry,
  readSessionTranscriptSlice,
  resolveDispatchProvider,
  type DispatchRegistryEntry,
  type DispatchableProviderInfo,
  type DispatchRpcRequest,
  type DispatchRpcResponse,
  type DispatchTask,
  type DispatchTaskResultPayload,
  type DispatchTaskStatus,
  type DispatchTaskStopReason,
  type DispatchWorkerMode
} from "@agent-resume/core/extension";
import {
  loadCatalogSettings,
  querySessionsByExactTitle,
  querySessionTranscriptRefs
} from "../catalog";
import { resolveProviderExtraPathDirs, resolveSpawnCommand } from "../acp/resolveCommand";
import { expandHome } from "../history/pathUtils";
import type { HcTerminal } from "../herdr/types";
import { buildHandoffCliLaunchCommand } from "../handoff/delivery/cliLaunch";
import { extractHerdrTitleLookupKey, resolveHerdrTerminalSessionRef } from "../terminal/terminalSessionRef";
import { getHerdrSessionTracker, launchCommandInHerdr } from "../terminal/herdrTerminal";
import {
  collectDispatchTasks,
  formatFollowUpTerminalLine,
  formatStoppedTaskMessage,
  inferDispatchStatusDetailFromJsonlTail,
  isDispatchWaitSettled,
  isTerminalSettledAfterKill,
  mapDispatchStatus,
  needsFileHandoffForFollowUp,
  pickCanonicalTerminal,
  resolvePersistedStopOverride,
  terminalToDispatchTask,
  type DispatchJsonlStatusDetail,
  type DispatchStatusSource
} from "./dispatchTasks";
import { loadPipelineStore } from "./pipelineStore";
import {
  createPipeline,
  dispatchPipelineTask,
  listPipelines,
  requestPipelineRoute,
  sendPipelineTask,
  stopPipeline,
  updatePipeline
} from "./pipelineService";

const MAX_INLINE_PROMPT_CHARS = 6000;
const DEFAULT_SCREEN_TAIL_LINES = 40;
const DEFAULT_WAIT_TIMEOUT_SEC = 180;
const MAX_WAIT_TIMEOUT_SEC = 600;
const WAIT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_RESULT_PREVIEW_CHARS = 1_200;
const MAX_RESULT_PREVIEW_CHARS = 4_000;
const JSONL_TAIL_READ_BYTES = 32_768;
const MAX_PERSISTED_DISPATCH_TASKS = 100;
const STOP_VERIFY_RETRY_DELAY_MS = 200;
const STOP_VERIFY_MAX_RETRIES = 5;

const taskLastSentAt = new Map<string, number>();
const pendingStopTasks = new Map<
  string,
  Promise<{ ok: true; taskId: string; address: string; status: "stopped"; stopReason: DispatchTaskStopReason }>
>();
const sessionFileCache = new Map<string, string>();
const jsonlStatusCache = new Map<string, { sig: string; detail: DispatchJsonlStatusDetail | undefined }>();
const persistedHistoryJsonCache = new Map<string, string>();
let followUpCounter = 0;

export interface DispatchTaskObservation {
  task: DispatchTask;
  terminal?: HcTerminal;
  statusSource: DispatchStatusSource;
  inferredDecisionTs?: number;
}

function stopTaskKey(chatId: string, taskId: string): string {
  return `${chatId}:${taskId}`;
}

export function findDispatchTerminalInList(
  terminals: readonly HcTerminal[],
  chatId: string,
  taskId: string
): HcTerminal | undefined {
  return pickCanonicalTerminal(terminals, chatId, taskId);
}

async function waitForPendingStopsForChat(chatId: string): Promise<void> {
  const prefix = `${chatId}:`;
  const inflight: Promise<unknown>[] = [];
  for (const [key, promise] of pendingStopTasks) {
    if (key.startsWith(prefix)) {
      inflight.push(promise);
    }
  }
  if (inflight.length > 0) {
    await Promise.allSettled(inflight);
  }
}

async function waitForPendingStop(chatId: string, taskId: string): Promise<void> {
  const inflight = pendingStopTasks.get(stopTaskKey(chatId, taskId));
  if (inflight) {
    await inflight.catch(() => undefined);
  }
}

export function loadPersistedDispatchTasks(panelHome: string, chatId: string): DispatchTask[] {
  const filePath = dispatchTaskHistoryPath(panelHome, chatId);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (item): item is DispatchTask =>
        Boolean(item) && typeof item === "object" && typeof (item as DispatchTask).taskId === "string"
    );
  } catch {
    return [];
  }
}

function savePersistedDispatchTasks(panelHome: string, chatId: string, tasks: DispatchTask[]): void {
  const trimmed = [...tasks]
    .sort((a, b) => a.createdAt - b.createdAt)
    .slice(-MAX_PERSISTED_DISPATCH_TASKS);
  const filePath = dispatchTaskHistoryPath(panelHome, chatId);
  const serialized = JSON.stringify(trimmed);
  if (persistedHistoryJsonCache.get(filePath) === serialized) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
    fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
    persistedHistoryJsonCache.set(filePath, serialized);
  } catch {
    // Non-fatal persistence failure.
  }
}

function mergePersistedTask(existing: DispatchTask | undefined, incoming: DispatchTask): DispatchTask {
  if (!existing) {
    return incoming;
  }
  return {
    ...existing,
    ...incoming,
    ...(incoming.outputFile || existing.outputFile
      ? { outputFile: incoming.outputFile || existing.outputFile }
      : {}),
    ...(incoming.sessionRef || existing.sessionRef
      ? { sessionRef: incoming.sessionRef || existing.sessionRef }
      : {}),
    ...(incoming.sessionFile || existing.sessionFile
      ? { sessionFile: incoming.sessionFile || existing.sessionFile }
      : {}),
    ...(incoming.pipelineId || existing.pipelineId
      ? { pipelineId: incoming.pipelineId || existing.pipelineId }
      : {}),
    ...(incoming.stage || existing.stage
      ? { stage: incoming.stage || existing.stage }
      : {}),
    ...(incoming.mode || existing.mode
      ? { mode: incoming.mode || existing.mode }
      : {})
  };
}

export function upsertPersistedDispatchTask(panelHome: string, chatId: string, task: DispatchTask): void {
  const list = loadPersistedDispatchTasks(panelHome, chatId);
  const idx = list.findIndex((item) => item.taskId === task.taskId);
  if (idx >= 0) {
    list[idx] = mergePersistedTask(list[idx], task);
  } else {
    list.push(task);
  }
  savePersistedDispatchTasks(panelHome, chatId, list);
}

export function recordTaskLastSentAt(taskId: string, timestampMs: number): void {
  taskLastSentAt.set(taskId, timestampMs);
}

export interface DispatchBridgeHandle {
  socketPath: string;
  touch(): void;
  close(): Promise<void>;
}

interface BridgeParams {
  panelHome: string;
  chatId?: string;
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Missing or invalid "${key}"`);
  }
  return value.trim();
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function resolveProviderCli(provider: string, projectPath: string): { token: string; resolved: boolean } {
  const command = buildHandoffCliLaunchCommand(provider, projectPath, "probe", "");
  const token = firstCommandToken(command) ?? "";
  if (!token) {
    return { token, resolved: false };
  }
  const spec = resolveSpawnCommand(
    token,
    process.env,
    undefined,
    resolveProviderExtraPathDirs(provider)
  );
  return { token, resolved: spec.resolved };
}

function selectDispatchProvider(
  requested: string | undefined,
  available: DispatchableProviderInfo[],
  projectPath: string
): string {
  const supported = available.map((entry) => entry.id).join(", ");
  if (requested) {
    const resolved = resolveDispatchProvider(requested, providerRegistry);
    if (!resolved) {
      throw new Error(
        `Unknown or unsupported dispatch provider "${requested}". Supported providers: ${supported}.`
      );
    }
    return resolved.id;
  }
  for (const entry of available) {
    if (resolveProviderCli(entry.id, projectPath).resolved) {
      return entry.id;
    }
  }
  throw new Error(
    `No dispatchable agent CLI is installed. Install one of: ${supported}, or check your shell PATH.`
  );
}

function parseDispatchRpcRequest(line: string): DispatchRpcRequest | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && typeof (parsed as DispatchRpcRequest).method === "string"
      ? (parsed as DispatchRpcRequest)
      : undefined;
  } catch {
    return undefined;
  }
}

async function handleRequest(
  request: DispatchRpcRequest,
  bridgeParams: BridgeParams
): Promise<unknown> {
  const params = request.params ?? {};
  const chatId = requireString(params, "chatId");
  if (bridgeParams.chatId && chatId !== bridgeParams.chatId) {
    throw new Error("Dispatch bridge chat mismatch.");
  }

  switch (request.method) {
    case "dispatch_task":
      return dispatchPipelineTask(params, chatId, bridgeParams.panelHome);
    case "list_tasks": {
      const statusFilter = optionalString(params, "status");
      const pipelineFilter = optionalString(params, "pipelineId") ?? optionalString(params, "pipeline_id");
      let tasks = await listDispatchTasks(chatId, bridgeParams.panelHome);
      if (statusFilter) {
        tasks = tasks.filter((task) => task.status === statusFilter);
      }
      if (pipelineFilter) {
        tasks = tasks.filter((task) => task.pipelineId === pipelineFilter);
      }
      return { tasks };
    }
    case "wait_task": {
      const timeoutSec = typeof params.timeoutSec === "number" ? params.timeoutSec : undefined;
      const previewChars = typeof params.previewChars === "number" ? params.previewChars : undefined;
      return waitDispatchTask(chatId, requireString(params, "taskId"), bridgeParams, timeoutSec, previewChars);
    }
    case "send_task": {
      const rawDelivery = optionalString(params, "delivery");
      const delivery =
        rawDelivery === "immediate" || rawDelivery === "queue" || rawDelivery === "auto"
          ? rawDelivery
          : "auto";
      return sendPipelineTask({
        chatId,
        panelHome: bridgeParams.panelHome,
        taskId: requireString(params, "taskId"),
        text: requireString(params, "text"),
        filePath: optionalString(params, "filePath"),
        delivery,
        allowRepoConflict: params.allowRepoConflict === true || params.allow_repo_conflict === true
      });
    }
    case "stop_task":
      return stopDispatchTask(
        chatId,
        requireString(params, "taskId"),
        bridgeParams.panelHome,
        "coordinator"
      );
    case "read_task": {
      const lines = typeof params.lines === "number" ? params.lines : undefined;
      const previewChars = typeof params.previewChars === "number" ? params.previewChars : undefined;
      return readDispatchTask(chatId, requireString(params, "taskId"), lines, bridgeParams.panelHome, previewChars);
    }
    case "create_pipeline":
      return createPipeline(bridgeParams.panelHome, chatId, params);
    case "list_pipelines":
      return listPipelines(bridgeParams.panelHome, chatId, params);
    case "update_pipeline":
      return updatePipeline(bridgeParams.panelHome, chatId, params);
    case "stop_pipeline":
      return stopPipeline(bridgeParams.panelHome, chatId, params);
    case "request_pipeline_route":
      return requestPipelineRoute(bridgeParams.panelHome, chatId, params);
    default:
      throw new Error(`Unknown dispatch method "${request.method}"`);
  }
}

export interface LaunchWorkerTerminalParams {
  panelHome: string;
  chatId: string;
  projectPath: string;
  prompt: string;
  provider?: string;
  name?: string;
  outputFile?: string;
  pipelineId?: string;
  stage?: string;
  mode?: DispatchWorkerMode;
  explicitTaskId?: string;
}

export async function launchDispatchWorkerTerminal(
  params: LaunchWorkerTerminalParams
): Promise<{
  taskId: string;
  address: string;
  projectPath: string;
  provider: string;
  outputFile?: string;
  pipelineId?: string;
  stage?: string;
  mode: DispatchWorkerMode;
}> {
  const projectPath = path.resolve(expandHome(params.projectPath));
  if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
    throw new Error(`Project directory does not exist: ${projectPath}`);
  }
  const provider = selectDispatchProvider(
    params.provider,
    listDispatchableProviders(providerRegistry),
    projectPath
  );

  const tracker = getHerdrSessionTracker();
  if (!tracker || !tracker.isDaemonAvailable()) {
    throw new Error("Herdr daemon is not running; dispatched workers require Herdr.");
  }

  const taskId = params.explicitTaskId || crypto.randomUUID().slice(0, 8);
  const mode: DispatchWorkerMode = params.mode === "readonly" ? "readonly" : "write";
  const outputFile = params.outputFile ? path.resolve(expandHome(params.outputFile)) : undefined;

  let handoffFilePath = "";
  if (params.prompt.length > MAX_INLINE_PROMPT_CHARS) {
    handoffFilePath = path.join(params.panelHome, "dispatch", `${taskId}.md`);
  }
  const command = buildHandoffCliLaunchCommand(provider, projectPath, params.prompt, handoffFilePath);
  const commandToken = firstCommandToken(command) ?? "";
  const commandSpec = commandToken
    ? resolveSpawnCommand(commandToken, process.env, undefined, resolveProviderExtraPathDirs(provider))
    : { resolved: false };
  if (!commandSpec.resolved) {
    throw new Error(
      `Provider "${provider}" CLI${commandToken ? ` "${commandToken}"` : ""} was not found on PATH. Install ${provider} or choose another provider.`
    );
  }
  if (handoffFilePath) {
    fs.mkdirSync(path.dirname(handoffFilePath), { recursive: true });
    fs.writeFileSync(handoffFilePath, params.prompt, { encoding: "utf8", mode: 0o600 });
  }

  const labels: Record<string, string> = {
    [DISPATCH_LABEL_CHAT]: params.chatId,
    [DISPATCH_LABEL_TASK]: taskId,
    [DISPATCH_LABEL_PROVIDER]: provider,
    [DISPATCH_LABEL_PROJECT]: projectPath,
    [DISPATCH_LABEL_MODE]: mode,
    workspace: projectPath
  };
  if (outputFile) {
    labels[DISPATCH_LABEL_OUTPUT] = outputFile;
  }
  if (params.pipelineId) {
    labels[DISPATCH_LABEL_PIPELINE] = params.pipelineId;
  }
  if (params.stage) {
    labels[DISPATCH_LABEL_STAGE] = params.stage;
  }
  const terminalName = `Dispatch → ${provider} · ${path.basename(projectPath) || "project"}`;
  const launched = await launchCommandInHerdr({
    cwd: projectPath,
    command,
    name: params.name || terminalName,
    labels,
    background: true,
    size: { cols: 120, rows: 40 }
  });
  if (!launched.launched) {
    throw new Error("Failed to launch a Herdr terminal for the dispatched task.");
  }

  const now = Date.now();
  taskLastSentAt.set(taskId, now);
  await tracker.refresh().catch(() => undefined);
  const task = (await listDispatchTasks(params.chatId, params.panelHome)).find(
    (item) => item.taskId === taskId
  );
  const address = launched.prefillAddress || task?.address || "";
  upsertPersistedDispatchTask(params.panelHome, params.chatId, {
    ...(task ?? {
      taskId,
      address,
      name: params.name || terminalName,
      projectPath,
      provider,
      status: "working",
      rawState: null,
      terminalState: "live",
      createdAt: now,
      ...(outputFile ? { outputFile } : {}),
      ...(params.pipelineId ? { pipelineId: params.pipelineId } : {}),
      ...(params.stage ? { stage: params.stage } : {}),
      mode
    }),
    ...(params.pipelineId ? { pipelineId: params.pipelineId } : {}),
    ...(params.stage ? { stage: params.stage } : {}),
    mode,
    lastSentAt: now
  });
  return {
    taskId,
    address,
    projectPath,
    provider,
    ...(outputFile ? { outputFile } : {}),
    ...(params.pipelineId ? { pipelineId: params.pipelineId } : {}),
    ...(params.stage ? { stage: params.stage } : {}),
    mode
  };
}

export async function resumeWorkerTerminalWithLabels(params: {
  panelHome: string;
  chatId: string;
  task: DispatchTask;
  command: string;
}): Promise<{ address: string; launchedAt: number }> {
  const { panelHome, chatId, task, command } = params;
  const tracker = getHerdrSessionTracker();
  if (!tracker || !tracker.isDaemonAvailable()) {
    throw new Error("Herdr daemon is not running; resuming workers requires Herdr.");
  }
  const projectPath = path.resolve(expandHome(task.projectPath));
  const mode: DispatchWorkerMode = task.mode === "readonly" ? "readonly" : "write";
  // Copy ALL 9 original labels so `terminalToDispatchTask` and `resolveWorkerSessionRef` stay 100% intact.
  const labels: Record<string, string> = {
    [DISPATCH_LABEL_CHAT]: chatId,
    [DISPATCH_LABEL_TASK]: task.taskId,
    [DISPATCH_LABEL_PROVIDER]: task.provider,
    [DISPATCH_LABEL_PROJECT]: projectPath,
    [DISPATCH_LABEL_MODE]: mode,
    workspace: projectPath
  };
  if (task.outputFile) {
    labels[DISPATCH_LABEL_OUTPUT] = task.outputFile;
  }
  if (task.pipelineId) {
    labels[DISPATCH_LABEL_PIPELINE] = task.pipelineId;
  }
  if (task.stage) {
    labels[DISPATCH_LABEL_STAGE] = task.stage;
  }
  const terminalName =
    task.name || `Dispatch → ${task.provider} · ${path.basename(projectPath) || "project"}`;
  const launched = await launchCommandInHerdr({
    cwd: projectPath,
    command,
    name: terminalName,
    labels,
    background: true,
    size: { cols: 120, rows: 40 }
  });
  if (!launched.launched) {
    throw new Error(`Failed to resume Herdr terminal for task "${task.taskId}".`);
  }
  const launchedAt = Date.now();
  taskLastSentAt.set(task.taskId, launchedAt);
  await tracker.refresh().catch(() => undefined);
  const refreshed = findDispatchTerminalInList(tracker.getTerminals(), chatId, task.taskId);
  const address = launched.prefillAddress || refreshed?.address || task.address;
  upsertPersistedDispatchTask(panelHome, chatId, {
    ...task,
    address,
    status: "working",
    rawState: null,
    terminalState: "live",
    finishedAt: undefined,
    stopReason: undefined,
    lastSentAt: launchedAt
  });
  return { address, launchedAt };
}

export async function listDispatchTaskObservations(
  chatId: string,
  panelHome?: string,
  options?: { refresh?: boolean }
): Promise<DispatchTaskObservation[]> {
  const tracker = getHerdrSessionTracker();
  if (tracker && options?.refresh !== false) {
    await tracker.refresh().catch(() => undefined);
  }
  await waitForPendingStopsForChat(chatId);
  const persisted = panelHome ? loadPersistedDispatchTasks(panelHome, chatId) : [];
  const persistedById = new Map(persisted.map((item) => [item.taskId, item]));
  const liveTerminals =
    tracker && tracker.isDaemonAvailable() ? tracker.getTerminals() : undefined;
  const canCloseMissing = liveTerminals !== undefined;
  const terminalByAddress = new Map((liveTerminals ?? []).map((term) => [term.address, term]));
  const liveTasks = collectDispatchTasks(liveTerminals ?? [], chatId);

  const metaByTaskId = new Map<
    string,
    { terminal?: HcTerminal; statusSource: DispatchStatusSource; inferredDecisionTs?: number }
  >();

  const enrichedLive = await Promise.all(
    liveTasks.map(async (task) => {
      const prev = persistedById.get(task.taskId);
      let next = mergePersistedTask(prev, task);
      const terminal = terminalByAddress.get(task.address);
      let statusSource: DispatchStatusSource = "fallback";
      let inferredDecisionTs: number | undefined;
      if (terminal) {
        if (terminal.state === "finished") {
          statusSource = "exit";
        } else if (terminal.status?.state) {
          statusSource = "osc";
        }
        if (!next.sessionRef) {
          const sessionRef = await resolveWorkerSessionRef(terminal);
          if (sessionRef) {
            next = { ...next, sessionRef };
          }
        }
        if (next.sessionRef && !next.sessionFile) {
          const sessionFile = await resolveWorkerSessionFile(terminal, next.sessionRef);
          if (sessionFile) {
            next = { ...next, sessionFile };
          }
        }
        const stoppedOverride = resolvePersistedStopOverride(prev, terminal);
        if (stoppedOverride) {
          next = { ...next, ...stoppedOverride, message: undefined };
          statusSource = "exit";
        } else if (terminal.state === "live" && !terminal.status?.state && next.status === "working") {
          const detail = await resolveEffectiveDispatchStatusDetail(
            terminal,
            next.taskId,
            taskLastSentAt.get(next.taskId) ?? next.lastSentAt
          );
          if (detail.status !== next.status) {
            next = { ...next, status: detail.status };
          }
          statusSource = detail.source;
          inferredDecisionTs = detail.inferredDecisionTs;
        }
      }
      if (panelHome && !next.outputFile) {
        const resultFile = path.join(panelHome, "dispatch", `${next.taskId}-result.md`);
        if (fs.existsSync(resultFile)) {
          next = { ...next, outputFile: resultFile };
        }
      }
      metaByTaskId.set(next.taskId, { terminal, statusSource, inferredDecisionTs });
      return next;
    })
  );

  const liveById = new Map(enrichedLive.map((item) => [item.taskId, item]));
  const merged: DispatchTask[] = [...enrichedLive];
  for (const old of persisted) {
    if (liveById.has(old.taskId)) {
      continue;
    }
    if (!canCloseMissing) {
      merged.push(old);
      metaByTaskId.set(old.taskId, { statusSource: "fallback" });
      continue;
    }
    const resultFile =
      panelHome && !old.outputFile
        ? path.join(panelHome, "dispatch", `${old.taskId}-result.md`)
        : undefined;
    const outputFile =
      old.outputFile || (resultFile && fs.existsSync(resultFile) ? resultFile : undefined);
    const closedStatus: DispatchTaskStatus =
      old.status === "working" || old.status === "blocked" ? "done" : old.status;
    const closedTask: DispatchTask = {
      ...old,
      status: closedStatus,
      terminalState: "closed",
      finishedAt: old.finishedAt ?? Date.now(),
      ...(outputFile ? { outputFile } : {})
    };
    merged.push(closedTask);
    metaByTaskId.set(old.taskId, { statusSource: "exit" });
  }
  merged.sort((a, b) => a.createdAt - b.createdAt);

  await waitForPendingStopsForChat(chatId);
  const finalTerminals =
    tracker && tracker.isDaemonAvailable() ? tracker.getTerminals() : undefined;
  const latestPersisted = panelHome ? loadPersistedDispatchTasks(panelHome, chatId) : [];
  const finalMerged = mergeLatestPersistedIntoList(merged, latestPersisted, finalTerminals, chatId);
  if (panelHome && finalMerged.length > 0 && finalTerminals !== undefined) {
    savePersistedDispatchTasks(panelHome, chatId, finalMerged);
  }
  const retiredById = panelHome ? loadPipelineStore(panelHome, chatId).retiredTasksById : {};
  return finalMerged.map((task) => {
    const retired = retiredById[task.taskId];
    const projected: DispatchTask = retired
      ? {
          ...task,
          retiredAt: retired.retiredAt,
          ...(retired.supersededByTaskId ? { supersededByTaskId: retired.supersededByTaskId } : {})
        }
      : task;
    const meta = metaByTaskId.get(task.taskId);
    const currentTerminal = finalTerminals
      ? pickCanonicalTerminal(finalTerminals, chatId, task.taskId)
      : meta?.terminal;
    return {
      task: projected,
      terminal: currentTerminal ?? meta?.terminal,
      statusSource: meta?.statusSource ?? "fallback",
      inferredDecisionTs: meta?.inferredDecisionTs
    };
  });
}

export async function listDispatchTasks(
  chatId: string,
  panelHome?: string,
  options?: { refresh?: boolean }
): Promise<DispatchTask[]> {
  const observations = await listDispatchTaskObservations(chatId, panelHome, options);
  return observations.map((entry) => entry.task);
}

export async function resolveDispatchTerminal(chatId: string, taskId: string): Promise<HcTerminal> {
  const tracker = getHerdrSessionTracker();
  if (!tracker || !tracker.isDaemonAvailable()) {
    throw new Error("Herdr daemon is not running.");
  }
  await tracker.refresh().catch(() => undefined);
  const terminal = pickCanonicalTerminal(tracker.getTerminals(), chatId, taskId);
  if (!terminal) {
    throw new Error(`Task "${taskId}" was not found for this dispatcher.`);
  }
  return terminal;
}

export function mergeLatestPersistedIntoList(
  computed: DispatchTask[],
  latestPersisted: DispatchTask[],
  liveTerminals: HcTerminal[] | undefined,
  chatId?: string
): DispatchTask[] {
  const latestById = new Map(latestPersisted.map((item) => [item.taskId, item]));
  const terminalByTaskId = new Map<string, HcTerminal>();
  if (liveTerminals) {
    const seenTaskIds = new Set<string>();
    for (const term of liveTerminals) {
      const id = term.labels?.[DISPATCH_LABEL_TASK];
      const termChat = term.labels?.[DISPATCH_LABEL_CHAT];
      if (!id || (chatId && termChat !== chatId)) {
        continue;
      }
      if (seenTaskIds.has(id)) {
        continue;
      }
      seenTaskIds.add(id);
      const canonical = chatId
        ? pickCanonicalTerminal(liveTerminals, chatId, id)
        : pickCanonicalTerminal(liveTerminals, termChat ?? "", id);
      if (canonical) {
        terminalByTaskId.set(id, canonical);
      }
    }
  }
  const canCloseMissing = liveTerminals !== undefined;
  const seen = new Set<string>();
  const reconciled: DispatchTask[] = computed.map((task) => {
    seen.add(task.taskId);
    const latestPrev = latestById.get(task.taskId);
    if (!latestPrev) {
      return task;
    }
    const currentTerm = canCloseMissing ? terminalByTaskId.get(task.taskId) : undefined;
    const stoppedOverride = canCloseMissing
      ? resolvePersistedStopOverride(latestPrev, currentTerm)
      : latestPrev.status === "stopped" && task.terminalState !== "live"
        ? {
            status: "stopped" as const,
            ...(latestPrev.stopReason ? { stopReason: latestPrev.stopReason } : {})
          }
        : undefined;
    const merged: DispatchTask = {
      ...task,
      ...(latestPrev.outputFile && !task.outputFile ? { outputFile: latestPrev.outputFile } : {}),
      ...(latestPrev.sessionRef && !task.sessionRef ? { sessionRef: latestPrev.sessionRef } : {}),
      ...(latestPrev.sessionFile && !task.sessionFile ? { sessionFile: latestPrev.sessionFile } : {}),
      ...(latestPrev.pipelineId && !task.pipelineId ? { pipelineId: latestPrev.pipelineId } : {}),
      ...(latestPrev.stage && !task.stage ? { stage: latestPrev.stage } : {}),
      ...(latestPrev.mode && !task.mode ? { mode: latestPrev.mode } : {}),
      ...(latestPrev.lastSentAt !== undefined &&
      (task.lastSentAt === undefined || latestPrev.lastSentAt > task.lastSentAt)
        ? { lastSentAt: latestPrev.lastSentAt }
        : {})
    };
    if (stoppedOverride) {
      return {
        ...merged,
        ...stoppedOverride,
        message: undefined,
        terminalState: currentTerm ? currentTerm.state : "closed",
        finishedAt: latestPrev.finishedAt ?? currentTerm?.finished_ms ?? merged.finishedAt
      };
    }
    return merged;
  });
  for (const latestPrev of latestPersisted) {
    if (!seen.has(latestPrev.taskId)) {
      reconciled.push(latestPrev);
    }
  }
  reconciled.sort((a, b) => a.createdAt - b.createdAt);
  return reconciled;
}

function resolvePreviewMaxChars(raw?: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 100) {
    return Math.min(Math.floor(raw), MAX_RESULT_PREVIEW_CHARS);
  }
  return DEFAULT_RESULT_PREVIEW_CHARS;
}

function truncateResultPreview(
  text: string,
  maxChars = DEFAULT_RESULT_PREVIEW_CHARS
): { text: string; truncated: boolean; totalChars: number } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false, totalChars: trimmed.length };
  }
  return {
    text: `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`,
    truncated: true,
    totalChars: trimmed.length
  };
}

async function resolveWorkerSessionRef(terminal: HcTerminal): Promise<{ provider: string; id: string } | undefined> {
  const tracker = getHerdrSessionTracker();
  const direct = resolveHerdrTerminalSessionRef(
    terminal,
    tracker ? (term, provider) => tracker.runningSessionOf(term, provider) : undefined
  );
  if (direct) {
    return direct;
  }
  const lookup = extractHerdrTitleLookupKey(terminal);
  if (!lookup) {
    return undefined;
  }
  try {
    const candidates = await querySessionsByExactTitle(
      loadCatalogSettings().dbPath,
      lookup.provider,
      lookup.title
    );
    return resolveHerdrTerminalSessionRef(terminal, undefined, candidates);
  } catch {
    return undefined;
  }
}

function findJsonlBySessionId(rootDir: string, sessionId: string, maxDepth: number): string | undefined {
  if (!rootDir || !fs.existsSync(rootDir)) {
    return undefined;
  }
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current.dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name.includes(sessionId)) {
        return fullPath;
      }
      if (entry.isDirectory() && current.depth < maxDepth) {
        stack.push({ dir: fullPath, depth: current.depth + 1 });
      }
    }
  }
  return undefined;
}

function defaultSessionScanRoots(provider: string): Array<{ dir: string; maxDepth: number }> {
  const home = os.homedir();
  switch (provider) {
    case "omp":
      return [{ dir: path.join(home, ".omp", "agent", "sessions"), maxDepth: 2 }];
    case "pi":
      return [{ dir: path.join(home, ".pi", "agent", "sessions"), maxDepth: 2 }];
    case "claude":
      return [{ dir: path.join(home, ".claude", "projects"), maxDepth: 2 }];
    case "codex":
      return [{ dir: path.join(home, ".codex", "sessions"), maxDepth: 4 }];
    default:
      return [];
  }
}

function lookupPiLiveSessionFile(terminal: HcTerminal, sessionId: string): string | undefined {
  const pids = new Set<number>();
  if (typeof terminal.foreground?.pid === "number") {
    pids.add(terminal.foreground.pid);
  }
  if (typeof terminal.pid === "number") {
    pids.add(terminal.pid);
  }
  const sessDir = path.join(os.homedir(), ".cache", "alma", "pi-sessions");
  for (const pid of pids) {
    try {
      const raw = fs.readFileSync(path.join(sessDir, `${pid}.json`), "utf8");
      const parsed = JSON.parse(raw) as { sessionId?: unknown; sessionFile?: unknown };
      if (
        parsed.sessionId === sessionId &&
        typeof parsed.sessionFile === "string" &&
        parsed.sessionFile &&
        fs.existsSync(parsed.sessionFile)
      ) {
        return parsed.sessionFile;
      }
    } catch {
      /* ignore missing pid file */
    }
  }
  return undefined;
}

async function resolveWorkerSessionFile(
  terminal: HcTerminal,
  sessionRef: { provider: string; id: string }
): Promise<string | undefined> {
  const cacheKey = `${sessionRef.provider}:${sessionRef.id}`;
  const cached = sessionFileCache.get(cacheKey);
  if (cached && fs.existsSync(cached)) {
    return cached;
  }

  // 1. O(1) live pid metadata written by pi/omp extension when present.
  const fromPid = lookupPiLiveSessionFile(terminal, sessionRef.id);
  if (fromPid) {
    sessionFileCache.set(cacheKey, fromPid);
    return fromPid;
  }

  // 2. O(1) catalog lookup when sessionSync has already indexed this session.
  try {
    const rawRefs = await querySessionTranscriptRefs(
      loadCatalogSettings().dbPath,
      sessionRef.provider,
      sessionRef.id
    );
    if (rawRefs) {
      const parsed = JSON.parse(rawRefs) as { paths?: unknown };
      const firstPath = Array.isArray(parsed.paths) ? parsed.paths[0] : undefined;
      if (typeof firstPath === "string" && firstPath && fs.existsSync(firstPath)) {
        sessionFileCache.set(cacheKey, firstPath);
        return firstPath;
      }
    }
  } catch {
    /* ignore catalog miss */
  }

  // 3. Direct filesystem lookup under the provider's native sessions root (no sync lag).
  for (const root of defaultSessionScanRoots(sessionRef.provider)) {
    const found = findJsonlBySessionId(root.dir, sessionRef.id, root.maxDepth);
    if (found) {
      sessionFileCache.set(cacheKey, found);
      return found;
    }
  }

  return undefined;
}

function readFileTailUtf8(filePath: string, maxBytes = JSONL_TAIL_READ_BYTES): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size <= 0) {
      return "";
    }
    const start = Math.max(0, stat.size - maxBytes);
    const length = stat.size - start;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export async function resolveEffectiveDispatchStatusDetail(
  terminal: HcTerminal,
  _taskId: string,
  lastSentAtMs?: number
): Promise<{ status: DispatchTaskStatus; source: DispatchStatusSource; inferredDecisionTs?: number }> {
  const native = mapDispatchStatus(terminal);
  if (terminal.state === "finished") {
    return { status: native, source: "exit" };
  }
  if (terminal.status?.state) {
    return { status: native, source: "osc" };
  }
  if (terminal.state !== "live") {
    return { status: native, source: "fallback" };
  }

  const sessionRef = await resolveWorkerSessionRef(terminal);
  if (!sessionRef) {
    return { status: native, source: "fallback" };
  }
  const sessionFile = await resolveWorkerSessionFile(terminal, sessionRef);
  if (!sessionFile) {
    return { status: native, source: "fallback" };
  }

  try {
    const stat = fs.statSync(sessionFile);
    const cacheKey = `${sessionFile}|${lastSentAtMs ?? 0}`;
    const sig = `${stat.mtimeMs}:${stat.size}`;
    const cached = jsonlStatusCache.get(cacheKey);
    if (cached && cached.sig === sig) {
      if (cached.detail) {
        return {
          status: cached.detail.status,
          source: "jsonl",
          inferredDecisionTs: cached.detail.lastDecisionTs
        };
      }
      return { status: native, source: "fallback" };
    }
    const tail = readFileTailUtf8(sessionFile);
    const detail = inferDispatchStatusDetailFromJsonlTail(tail, { lastSentAtMs });
    jsonlStatusCache.set(cacheKey, { sig, detail });
    if (jsonlStatusCache.size > 128) {
      const oldest = jsonlStatusCache.keys().next().value;
      if (oldest !== undefined) {
        jsonlStatusCache.delete(oldest);
      }
    }
    if (detail) {
      return {
        status: detail.status,
        source: "jsonl",
        inferredDecisionTs: detail.lastDecisionTs
      };
    }
    return { status: native, source: "fallback" };
  } catch {
    return { status: native, source: "fallback" };
  }
}

async function resolveEffectiveDispatchStatus(
  terminal: HcTerminal,
  taskId: string,
  lastSentAtMs?: number
): Promise<DispatchTaskStatus> {
  return (await resolveEffectiveDispatchStatusDetail(terminal, taskId, lastSentAtMs)).status;
}

async function readTerminalScreenTail(address: string, tailLines: number): Promise<string> {
  const tracker = getHerdrSessionTracker();
  if (!tracker || !tracker.isDaemonAvailable()) {
    return "";
  }
  try {
    const read = await tracker.client.readTerminal(address, tailLines);
    const rawText = typeof read?.text === "string" ? read.text : "";
    if (!rawText) {
      return "";
    }
    const lines = rawText.split(/\r?\n/);
    while (lines.length > 0 && !lines[lines.length - 1].trim()) {
      lines.pop();
    }
    return lines.slice(-tailLines).join("\n");
  } catch {
    return "";
  }
}

async function extractDispatchTaskResult(
  terminal: HcTerminal,
  taskId: string,
  panelHome?: string,
  screenTailLines = DEFAULT_SCREEN_TAIL_LINES,
  previewMaxChars = DEFAULT_RESULT_PREVIEW_CHARS
): Promise<DispatchTaskResultPayload> {
  // 1. Prefer an explicit structured output file written by the worker.
  const explicitOutput = terminal.labels?.[DISPATCH_LABEL_OUTPUT];
  if (explicitOutput && fs.existsSync(explicitOutput)) {
    try {
      const content = fs.readFileSync(explicitOutput, "utf8").trim();
      if (content) {
        const preview = truncateResultPreview(content, previewMaxChars);
        return {
          source: "output_file",
          text: preview.text,
          truncated: preview.truncated,
          totalChars: preview.totalChars,
          outputFile: explicitOutput
        };
      }
    } catch {
      // Fall through to transcript / screen tail.
    }
  }

  // 2. Read the worker's latest clean assistant turn from its native CLI session transcript.
  if (panelHome) {
    const sessionRef = await resolveWorkerSessionRef(terminal);
    if (sessionRef) {
      try {
        const sessionFile = await resolveWorkerSessionFile(terminal, sessionRef);
        const transcriptRefsRaw = sessionFile
          ? JSON.stringify({ kind: "jsonl", paths: [sessionFile] })
          : undefined;
        const slice = await readSessionTranscriptSlice({
          panelHome,
          provider: sessionRef.provider,
          sessionId: sessionRef.id,
          ...(transcriptRefsRaw ? { transcriptRefsRaw } : {}),
          view: "tail",
          maxTurns: 6,
          maxChars: 64_000
        });
        const lastAssistant = [...slice.turns].reverse().find((turn) => turn.role === "assistant" && turn.text.trim());
        if (lastAssistant) {
          const fullText = lastAssistant.text.trim();
          let resultFile: string | undefined;
          try {
            resultFile = path.join(panelHome, "dispatch", `${taskId}-result.md`);
            fs.mkdirSync(path.dirname(resultFile), { recursive: true });
            fs.writeFileSync(resultFile, `${fullText}\n`, { encoding: "utf8", mode: 0o600 });
          } catch {
            resultFile = undefined;
          }
          const preview = truncateResultPreview(fullText, previewMaxChars);
          return {
            source: "session_transcript",
            text: preview.text,
            truncated: preview.truncated,
            totalChars: preview.totalChars,
            ...(resultFile ? { outputFile: resultFile } : {}),
            sessionRef
          };
        }
      } catch {
        // Fall through to screen tail.
      }
    }
  }

  // 3. Fallback: trailing terminal screen lines read via Herdr `terminal.read` RPC.
  const tail = await readTerminalScreenTail(terminal.address, screenTailLines);
  const preview = truncateResultPreview(tail, previewMaxChars);
  return {
    source: "screen_tail",
    text: preview.text,
    truncated: preview.truncated,
    totalChars: preview.totalChars
  };
}

export async function waitDispatchTask(
  chatId: string,
  taskId: string,
  bridgeParams: BridgeParams,
  rawTimeoutSec?: number,
  rawPreviewChars?: number
): Promise<{
  taskId: string;
  address: string;
  status: DispatchTaskStatus;
  stopReason?: DispatchTaskStopReason;
  timedOut: boolean;
  exitCode?: number;
  message?: string;
  result: DispatchTaskResultPayload;
}> {
  const tracker = getHerdrSessionTracker();
  if (!tracker || !tracker.isDaemonAvailable()) {
    throw new Error("Herdr daemon is not running.");
  }
  const timeoutSec =
    typeof rawTimeoutSec === "number" && Number.isFinite(rawTimeoutSec) && rawTimeoutSec > 0
      ? Math.min(Math.floor(rawTimeoutSec), MAX_WAIT_TIMEOUT_SEC)
      : DEFAULT_WAIT_TIMEOUT_SEC;

  const findTerminal = (): HcTerminal | undefined =>
    findDispatchTerminalInList(tracker.getTerminals(), chatId, taskId);

  const loadLatestPersisted = (): DispatchTask | undefined =>
    bridgeParams.panelHome
      ? loadPersistedDispatchTasks(bridgeParams.panelHome, chatId).find((item) => item.taskId === taskId)
      : undefined;

  await tracker.refresh().catch(() => undefined);
  await waitForPendingStop(chatId, taskId);
  let terminal = findTerminal();
  if (!terminal) {
    const archived = await readDispatchTask(
      chatId,
      taskId,
      DEFAULT_SCREEN_TAIL_LINES,
      bridgeParams.panelHome,
      rawPreviewChars
    ).catch(() => undefined);
    if (archived) {
      const result: DispatchTaskResultPayload =
        archived.result ?? {
          source: "none",
          text: archived.screenTail,
          truncated: false,
          totalChars: archived.screenTail.length
        };
      return {
        taskId,
        address: archived.address,
        status: archived.status,
        ...(archived.stopReason ? { stopReason: archived.stopReason } : {}),
        timedOut: false,
        message:
          archived.status === "stopped"
            ? formatStoppedTaskMessage(archived.stopReason)
            : "Worker terminal is no longer live; returning the persisted task result.",
        result
      };
    }
    throw new Error(`Task "${taskId}" was not found for this dispatcher.`);
  }

  let timedOut = false;
  let missing = false;
  let settledStatus: DispatchTaskStatus | undefined;

  const isEffectivelySettled = async (current: HcTerminal): Promise<boolean> => {
    // Re-read per check: a follow-up sent while waiting must extend the wait.
    const lastSentAt = taskLastSentAt.get(taskId) ?? loadLatestPersisted()?.lastSentAt;
    if (isDispatchWaitSettled(current, lastSentAt, Date.now())) {
      settledStatus = mapDispatchStatus(current);
      return true;
    }
    if (current.state === "live" && !current.status?.state) {
      const inferred = await resolveEffectiveDispatchStatus(current, taskId, lastSentAt);
      if (inferred === "done" || inferred === "error" || inferred === "blocked" || inferred === "idle") {
        settledStatus = inferred;
        return true;
      }
    }
    return false;
  };

  if (!(await isEffectivelySettled(terminal))) {
    const deadline = Date.now() + timeoutSec * 1000;
    await new Promise<void>((resolve) => {
      let done = false;
      let checking = false;
      let recheck = false;
      const finish = (didTimeout: boolean) => {
        if (done) {
          return;
        }
        done = true;
        timedOut = didTimeout;
        clearTimeout(timeoutTimer);
        clearInterval(pollInterval);
        subscription.dispose();
        resolve();
      };

      const check = () => {
        if (done) {
          return;
        }
        if (checking) {
          recheck = true;
          return;
        }
        checking = true;
        void (async () => {
          try {
            const current = findTerminal();
            if (!current) {
              missing = true;
              finish(false);
              return;
            }
            terminal = current;
            if (await isEffectivelySettled(current)) {
              finish(false);
              return;
            }
            if (Date.now() >= deadline) {
              finish(true);
            }
          } finally {
            checking = false;
            if (recheck && !done) {
              recheck = false;
              check();
            }
          }
        })();
      };

      const subscription = tracker.onDidChange(() => check());
      const pollInterval = setInterval(() => {
        void tracker.refresh().then(check, check);
      }, WAIT_POLL_INTERVAL_MS);
      pollInterval.unref?.();
      const timeoutTimer = setTimeout(() => {
        void tracker.refresh().then(
          async () => {
            const current = findTerminal();
            if (!current) {
              missing = true;
              finish(false);
              return;
            }
            terminal = current;
            finish(!(await isEffectivelySettled(current)));
          },
          () => finish(true)
        );
      }, Math.max(250, deadline - Date.now()));
      timeoutTimer.unref?.();
    });
  }

  // Wait for any concurrent stopDispatchTask to finish verifying exit and persisting stopReason.
  await waitForPendingStop(chatId, taskId);
  const latestPersisted = loadLatestPersisted();
  const maxChars = resolvePreviewMaxChars(rawPreviewChars);
  if (missing) {
    const explicitOutput = terminal.labels?.[DISPATCH_LABEL_OUTPUT]?.trim();
    const fallbackOutput = path.join(bridgeParams.panelHome, "dispatch", `${taskId}-result.md`);
    const existingOutput =
      explicitOutput && fs.existsSync(explicitOutput)
        ? explicitOutput
        : fs.existsSync(fallbackOutput)
          ? fallbackOutput
          : undefined;
    let outputResult: DispatchTaskResultPayload = {
      source: "none",
      text: "",
      totalChars: 0,
      truncated: false
    };
    if (existingOutput) {
      try {
        const raw = fs.readFileSync(existingOutput, "utf8").trim();
        if (raw) {
          const preview = truncateResultPreview(raw, maxChars);
          outputResult = {
            source: "output_file",
            outputFile: existingOutput,
            text: preview.text,
            totalChars: raw.length,
            truncated: preview.truncated
          };
        }
      } catch {
        /* ignore read error */
      }
    }
    const stoppedOverride = resolvePersistedStopOverride(latestPersisted, undefined);
    if (stoppedOverride) {
      return {
        taskId,
        address: terminal.address,
        status: stoppedOverride.status,
        ...(stoppedOverride.stopReason ? { stopReason: stoppedOverride.stopReason } : {}),
        timedOut: false,
        message: formatStoppedTaskMessage(stoppedOverride.stopReason),
        result: outputResult
      };
    }
    return {
      taskId,
      address: terminal.address,
      status: "error",
      timedOut: false,
      message: `Worker terminal for task "${taskId}" disappeared before settling.`,
      result: outputResult
    };
  }

  const currentTerminal = findTerminal();
  const latestTerminal = currentTerminal ?? terminal;
  const stoppedOverride = resolvePersistedStopOverride(latestPersisted, currentTerminal);
  const status = stoppedOverride?.status ?? settledStatus ?? (
    await resolveEffectiveDispatchStatus(
      latestTerminal,
      taskId,
      taskLastSentAt.get(taskId) ?? latestPersisted?.lastSentAt
    )
  );
  const result = await extractDispatchTaskResult(
    latestTerminal,
    taskId,
    bridgeParams.panelHome,
    DEFAULT_SCREEN_TAIL_LINES,
    maxChars
  );
  const message = stoppedOverride
    ? formatStoppedTaskMessage(stoppedOverride.stopReason)
    : latestTerminal.status?.msg;
  return {
    taskId,
    address: latestTerminal.address,
    status,
    ...(stoppedOverride?.stopReason ? { stopReason: stoppedOverride.stopReason } : {}),
    timedOut: stoppedOverride ? false : timedOut,
    ...(typeof latestTerminal.exit_code === "number" ? { exitCode: latestTerminal.exit_code } : {}),
    ...(message ? { message } : {}),
    result
  };
}

export async function deliverTextToLiveTerminal(
  chatId: string,
  taskId: string,
  terminal: HcTerminal,
  text: string,
  panelHome?: string,
  explicitFilePath?: string
): Promise<{ ok: true; taskId: string; address: string; handedOffFile?: string }> {
  const tracker = getHerdrSessionTracker();
  if (!tracker) {
    throw new Error("Herdr daemon is not running.");
  }

  let handedOffFile: string | undefined;
  let lineToSend: string;
  if (explicitFilePath) {
    const resolved = path.resolve(expandHome(explicitFilePath));
    if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Handoff file does not exist or is not a regular file: ${resolved}`);
    }
    handedOffFile = resolved;
    lineToSend = formatFollowUpTerminalLine(text, resolved);
  } else if (panelHome && needsFileHandoffForFollowUp(text)) {
    followUpCounter += 1;
    const msgFile = path.join(
      panelHome,
      "dispatch",
      `${taskId}-msg-${followUpCounter}-${crypto.randomUUID().slice(0, 6)}.md`
    );
    fs.mkdirSync(path.dirname(msgFile), { recursive: true });
    fs.writeFileSync(msgFile, `${text}\n`, { encoding: "utf8", mode: 0o600 });
    handedOffFile = msgFile;
    lineToSend = formatFollowUpTerminalLine(
      "Read and follow the full instructions in this file.",
      msgFile
    );
  } else {
    lineToSend = formatFollowUpTerminalLine(text);
  }

  await tracker.client.call("terminal.send", {
    terminal: terminal.address,
    text: `${lineToSend}\r`,
    force: false
  });
  const now = Date.now();
  taskLastSentAt.set(taskId, now);
  if (panelHome) {
    const task = terminalToDispatchTask(terminal);
    if (task) {
      upsertPersistedDispatchTask(panelHome, chatId, { ...task, lastSentAt: now });
    }
  }
  return {
    ok: true,
    taskId,
    address: terminal.address,
    ...(handedOffFile ? { handedOffFile } : {})
  };
}

export async function sendDispatchTask(
  chatId: string,
  taskId: string,
  text: string,
  panelHome?: string,
  explicitFilePath?: string
): Promise<{ ok: true; taskId: string; address: string; handedOffFile?: string }> {
  const terminal = await resolveDispatchTerminal(chatId, taskId);
  return deliverTextToLiveTerminal(chatId, taskId, terminal, text, panelHome, explicitFilePath);
}

export async function stopDispatchTask(
  chatId: string,
  taskId: string,
  panelHome?: string,
  stopReason: DispatchTaskStopReason = "coordinator"
): Promise<{ ok: true; taskId: string; address: string; status: "stopped"; stopReason: DispatchTaskStopReason }> {
  const stopKey = stopTaskKey(chatId, taskId);
  const existing = pendingStopTasks.get(stopKey);
  if (existing) {
    return existing;
  }

  // Register synchronously before any await so concurrent callers share one kill request.
  const stopPromise = (async () => {
    const terminal = await resolveDispatchTerminal(chatId, taskId);
    const tracker = getHerdrSessionTracker();
    if (!tracker) {
      throw new Error("Herdr daemon is not running.");
    }

    await tracker.client.call("terminal.kill", { terminal: terminal.address });
    let afterKill: HcTerminal | undefined;
    let confirmed = false;
    let lastVerifyUncertain = false;
    for (let attempt = 0; attempt <= STOP_VERIFY_MAX_RETRIES; attempt += 1) {
      let refreshOk = false;
      try {
        await tracker.refresh();
        refreshOk = true;
      } catch {
        refreshOk = false;
      }
      const daemonAvailable = tracker.isDaemonAvailable();
      if (refreshOk && daemonAvailable) {
        lastVerifyUncertain = false;
        afterKill = findDispatchTerminalInList(tracker.getTerminals(), chatId, taskId);
        if (isTerminalSettledAfterKill(afterKill)) {
          confirmed = true;
          break;
        }
      } else {
        lastVerifyUncertain = true;
      }
      if (attempt < STOP_VERIFY_MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, STOP_VERIFY_RETRY_DELAY_MS));
      }
    }
    if (!confirmed) {
      throw new Error(
        lastVerifyUncertain
          ? `Could not confirm worker terminal "${terminal.address}" for task "${taskId}" stopped (Herdr daemon unavailable or refresh failed).`
          : `Could not confirm worker terminal "${terminal.address}" for task "${taskId}" stopped (still live).`
      );
    }

    taskLastSentAt.delete(taskId);
    if (panelHome) {
      const task = terminalToDispatchTask(afterKill ?? terminal);
      if (task) {
        upsertPersistedDispatchTask(panelHome, chatId, {
          ...task,
          status: "stopped",
          stopReason,
          message: undefined,
          terminalState: afterKill ? afterKill.state : "closed",
          finishedAt: afterKill?.finished_ms ?? task.finishedAt ?? Date.now()
        });
      }
    }
    return { ok: true as const, taskId, address: terminal.address, status: "stopped" as const, stopReason };
  })();

  pendingStopTasks.set(stopKey, stopPromise);
  try {
    return await stopPromise;
  } finally {
    if (pendingStopTasks.get(stopKey) === stopPromise) {
      pendingStopTasks.delete(stopKey);
    }
  }
}

export async function readDispatchTask(
  chatId: string,
  taskId: string,
  rawLines?: number,
  panelHome?: string,
  rawPreviewChars?: number
): Promise<{
  taskId: string;
  address: string;
  status: DispatchTaskStatus;
  stopReason?: DispatchTaskStopReason;
  message?: string;
  screenTail: string;
  result?: DispatchTaskResultPayload;
}> {
  const tailLines =
    typeof rawLines === "number" && Number.isFinite(rawLines) && rawLines > 0
      ? Math.min(Math.floor(rawLines), 200)
      : DEFAULT_SCREEN_TAIL_LINES;
  await waitForPendingStop(chatId, taskId);
  let terminal: HcTerminal | undefined;
  try {
    terminal = await resolveDispatchTerminal(chatId, taskId);
  } catch {
    terminal = undefined;
  }

  if (!terminal && panelHome) {
    const archived = loadPersistedDispatchTasks(panelHome, chatId).find((item) => item.taskId === taskId);
    if (archived) {
      let previewText = "";
      let source: "output_file" | "session_transcript" | undefined;
      if (archived.outputFile && fs.existsSync(archived.outputFile)) {
        try {
          previewText = fs.readFileSync(archived.outputFile, "utf8").trim();
          source = "output_file";
        } catch {
          /* ignore */
        }
      }
      if (!previewText && archived.sessionRef) {
        try {
          const transcriptRefsRaw =
            archived.sessionFile && fs.existsSync(archived.sessionFile)
              ? JSON.stringify({ kind: "jsonl", paths: [archived.sessionFile] })
              : undefined;
          const slice = await readSessionTranscriptSlice({
            panelHome,
            provider: archived.sessionRef.provider,
            sessionId: archived.sessionRef.id,
            ...(transcriptRefsRaw ? { transcriptRefsRaw } : {}),
            view: "tail",
            maxTurns: 4,
            maxChars: 32_000
          });
          const lastAssistant = [...slice.turns]
            .reverse()
            .find((turn) => turn.role === "assistant" && turn.text.trim());
          if (lastAssistant) {
            previewText = lastAssistant.text.trim();
            source = "session_transcript";
          }
        } catch {
          /* ignore */
        }
      }
      const tracker = getHerdrSessionTracker();
      const daemonAvailable = Boolean(tracker?.isDaemonAvailable());
      const status: DispatchTaskStatus =
        daemonAvailable && (archived.status === "working" || archived.status === "blocked")
          ? "done"
          : archived.status;
      // Same bounds as the live branch: the UI gets a screen tail, tools get the preview_chars-truncated result.
      const preview =
        previewText && source
          ? { source, ...truncateResultPreview(previewText, resolvePreviewMaxChars(rawPreviewChars)) }
          : undefined;
      const result: DispatchTaskResultPayload | undefined =
        preview && source
          ? {
              ...preview,
              ...(source === "output_file" && archived.outputFile ? { outputFile: archived.outputFile } : {}),
              ...(source === "session_transcript" && archived.sessionRef ? { sessionRef: archived.sessionRef } : {})
            }
          : undefined;
      return {
        taskId,
        address: archived.address,
        status,
        ...(archived.stopReason ? { stopReason: archived.stopReason } : {}),
        ...(status === "stopped" ? { message: formatStoppedTaskMessage(archived.stopReason) } : {}),
        screenTail: previewText.split("\n").slice(-tailLines).join("\n").trim(),
        ...(result ? { result } : {})
      };
    }
  }

  if (!terminal) {
    throw new Error(`Task "${taskId}" was not found for this dispatcher.`);
  }

  await waitForPendingStop(chatId, taskId);
  const tracker = getHerdrSessionTracker();
  const currentTerminal =
    tracker && tracker.isDaemonAvailable()
      ? findDispatchTerminalInList(tracker.getTerminals(), chatId, taskId)
      : terminal;
  const persisted = panelHome
    ? loadPersistedDispatchTasks(panelHome, chatId).find((item) => item.taskId === taskId)
    : undefined;
  const stoppedOverride = resolvePersistedStopOverride(persisted, currentTerminal);
  const effectiveTerminal = currentTerminal ?? terminal;
  const [rawStatus, screenTail] = await Promise.all([
    stoppedOverride
      ? Promise.resolve(stoppedOverride.status)
      : resolveEffectiveDispatchStatus(effectiveTerminal, taskId, taskLastSentAt.get(taskId)),
    readTerminalScreenTail(effectiveTerminal.address, tailLines)
  ]);
  const status = stoppedOverride?.status ?? rawStatus;
  const result = panelHome
    ? await extractDispatchTaskResult(
        effectiveTerminal,
        taskId,
        panelHome,
        tailLines,
        resolvePreviewMaxChars(rawPreviewChars)
      )
    : undefined;
  return {
    taskId,
    address: effectiveTerminal.address,
    status,
    ...(stoppedOverride?.stopReason ? { stopReason: stoppedOverride.stopReason } : {}),
    ...(stoppedOverride ? { message: formatStoppedTaskMessage(stoppedOverride.stopReason) } : {}),
    screenTail,
    ...(result ? { result } : {})
  };
}

export async function startDispatchBridge(params: BridgeParams): Promise<DispatchBridgeHandle> {
  const instanceId = params.chatId ? `${process.pid}-${crypto.randomUUID().slice(0, 6)}` : undefined;
  const socketPath = dispatchSocketPath(params.panelHome, params.chatId, instanceId);
  const entryPath =
    params.chatId && instanceId
      ? dispatchBridgeEntryPath(params.panelHome, params.chatId, instanceId)
      : undefined;
  if (process.platform !== "win32") {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // No stale socket
    }
  }

  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {
      socket.destroy();
    });
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");
        if (!line) {
          continue;
        }
        const request = parseDispatchRpcRequest(line);
        if (!request) {
          continue;
        }
        const writeResponse = (response: DispatchRpcResponse): void => {
          if (socket.destroyed || !socket.writable) {
            return;
          }
          socket.write(`${JSON.stringify(response)}\n`);
        };
        void handleRequest(request, params)
          .then((result) => {
            writeResponse({ id: request.id, result });
          })
          .catch((error: unknown) => {
            writeResponse({
              id: request.id,
              error: error instanceof Error ? error.message : String(error)
            });
          });
      }
    });
  });

  // Restrict the socket at creation time (umask applies synchronously in listen()) so there is
  // no window where another local user can connect before chmod.
  const previousUmask = process.platform !== "win32" ? process.umask(0o177) : 0;
  let listening: Promise<void>;
  try {
    listening = new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(socketPath, () => {
        server.off("error", onError);
        server.on("error", (error) => {
          console.error("[dispatch] bridge socket error", error);
        });
        resolve();
      });
    });
  } finally {
    if (process.platform !== "win32") {
      process.umask(previousUmask);
    }
  }
  await listening;
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(socketPath, 0o600);
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        fs.unlinkSync(socketPath);
      } catch {
        // Socket file already removed.
      }
      throw error;
    }
  }
  const writeRegistryEntry = (): void => {
    if (!entryPath || !params.chatId) {
      return;
    }
    const entry: DispatchRegistryEntry = {
      chatId: params.chatId,
      socketPath,
      pid: process.pid,
      updatedAt: Date.now()
    };
    try {
      fs.mkdirSync(path.dirname(entryPath), { recursive: true });
      const tmp = `${entryPath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entry), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, entryPath);
    } catch {
      // Best-effort heartbeat update.
    }
  };
  writeRegistryEntry();

  return {
    socketPath,
    touch: () => writeRegistryEntry(),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        sockets.clear();
        server.close(() => {
          if (process.platform !== "win32") {
            try {
              fs.unlinkSync(socketPath);
            } catch {
              // Socket file already removed.
            }
          }
          if (entryPath) {
            try {
              fs.unlinkSync(entryPath);
            } catch {
              // Registry entry was already removed.
            }
          }
          resolve();
        });
      })
  };
}

interface ManagedBridgeEntry {
  panelHome: string;
  chatId: string;
  handle: DispatchBridgeHandle;
  idleSinceMs?: number;
}

const BRIDGE_GC_IDLE_MS = 5 * 60_000;
const managedBridges = new Map<string, ManagedBridgeEntry>();
const pendingBridgeStarts = new Map<string, Promise<DispatchBridgeHandle>>();

function bridgeRegistryKey(panelHome: string, chatId: string): string {
  return `${path.resolve(panelHome)}\0${chatId}`;
}

/**
 * Extension-level UDS bridge registry keyed by `(panelHome, chatId)`.
 * Keeps the MCP UDS server alive across `AcpChatPanel.dispose()` while pipelines remain active.
 */
export async function ensureDispatchBridgeForChat(
  panelHome: string,
  chatId: string
): Promise<DispatchBridgeHandle> {
  const key = bridgeRegistryKey(panelHome, chatId);
  const existing = managedBridges.get(key);
  if (existing) {
    existing.idleSinceMs = undefined;
    existing.handle.touch();
    return existing.handle;
  }
  const inflight = pendingBridgeStarts.get(key);
  if (inflight) {
    return inflight;
  }
  const startPromise = startDispatchBridge({ panelHome, chatId }).then((handle) => {
    managedBridges.set(key, { panelHome, chatId, handle });
    return handle;
  });
  pendingBridgeStarts.set(key, startPromise);
  try {
    return await startPromise;
  } finally {
    if (pendingBridgeStarts.get(key) === startPromise) {
      pendingBridgeStarts.delete(key);
    }
  }
}

export async function closeDispatchBridgeForChat(panelHome: string, chatId: string): Promise<void> {
  const key = bridgeRegistryKey(panelHome, chatId);
  const entry = managedBridges.get(key);
  if (!entry) {
    return;
  }
  managedBridges.delete(key);
  await entry.handle.close().catch(() => undefined);
}

/**
 * GC an idle UDS bridge when panel is unbound, no active/queued/waiting_user/blocked pipelines exist,
 * no live workers remain, no pending follow-ups exist, and either the ACP host is offline or
 * the idle grace window (5 min) has elapsed.
 */
export async function maybeGcDispatchBridge(
  panelHome: string,
  chatId: string,
  state: { canGc: boolean; hostOffline: boolean; nowMs?: number }
): Promise<boolean> {
  const key = bridgeRegistryKey(panelHome, chatId);
  const entry = managedBridges.get(key);
  if (!entry) {
    return false;
  }
  if (!state.canGc) {
    entry.idleSinceMs = undefined;
    return false;
  }
  const now = state.nowMs ?? Date.now();
  if (state.hostOffline) {
    await closeDispatchBridgeForChat(panelHome, chatId);
    return true;
  }
  if (entry.idleSinceMs === undefined) {
    entry.idleSinceMs = now;
    return false;
  }
  if (now - entry.idleSinceMs >= BRIDGE_GC_IDLE_MS) {
    await closeDispatchBridgeForChat(panelHome, chatId);
    return true;
  }
  return false;
}

export async function closeAllDispatchBridges(): Promise<void> {
  const entries = [...managedBridges.values()];
  managedBridges.clear();
  await Promise.allSettled(entries.map((entry) => entry.handle.close()));
}
