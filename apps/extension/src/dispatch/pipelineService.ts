import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  providerRegistry,
  type DispatchLaunchSpec,
  type DispatchPendingDecision,
  type DispatchPipeline,
  type DispatchPipelineStatus,
  type DispatchTask,
  type DispatchWorkerMode,
  type PendingWorkerFollowUp,
  type StagedConflictAction
} from "@agent-resume/core/extension";
import { expandHome } from "../history/pathUtils";
import { getHerdrSessionTracker } from "../terminal/herdrTerminal";
import {
  getChatTurnContext,
  notifyPipelineMutated,
  withChatDispatchMutex
} from "./dispatchMutex";
import {
  deliverTextToLiveTerminal,
  findDispatchTerminalInList,
  launchDispatchWorkerTerminal,
  listDispatchTasks,
  resolveEffectiveDispatchStatusDetail,
  resumeWorkerTerminalWithLabels,
  stopDispatchTask
} from "./dispatchBridge";
import { needsFileHandoffForFollowUp } from "./dispatchTasks";
import { loadPipelineStore, mutatePipelineStore } from "./pipelineStore";
import {
  buildGitTaskDirResolver,
  checkDirWriteOccupancy,
  createPipelineWorktree,
  findEvictableIdleWriteWorkers,
  normalizeEffectiveDir,
  probeRepoForConflict,
  removePipelineWorktree,
  resolveTaskEffectiveDir
} from "./repoConflict";

export const RESUME_NOT_BEFORE_MS = 2_500;
export const RESUME_FALLBACK_SEND_MS = 8_000;
export const RESUME_MAX_WAIT_MS = 20_000;

const VALID_PIPELINE_STATUSES = new Set<DispatchPipelineStatus>([
  "active",
  "queued",
  "waiting_user",
  "blocked",
  "done",
  "archived"
]);

function optionalString(params: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function requireString(params: Record<string, unknown>, ...keys: string[]): string {
  const val = optionalString(params, ...keys);
  if (!val) {
    throw new Error(`Missing or invalid "${keys[0]}"`);
  }
  return val;
}

function parseMode(raw: string | undefined): DispatchWorkerMode {
  return raw?.toLowerCase() === "readonly" ? "readonly" : "write";
}

function parsePipelineStatus(raw: string | undefined): DispatchPipelineStatus | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase() as DispatchPipelineStatus;
  return VALID_PIPELINE_STATUSES.has(normalized) ? normalized : undefined;
}

export async function createPipelineLocked(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<DispatchPipeline> {
  const title = requireString(params, "title");
  const summary = optionalString(params, "summary") ?? "";
  const authorizedPlan = optionalString(params, "authorizedPlan", "authorized_plan");
  const rawProjectPath = optionalString(params, "projectPath", "project_path");
  const defaultMode = parseMode(optionalString(params, "defaultMode", "default_mode"));

  let projectPath: string | undefined;
  let repoRoot: string | undefined;
  if (rawProjectPath) {
    projectPath = path.resolve(expandHome(rawProjectPath));
    if (fs.existsSync(projectPath)) {
      const probe = await probeRepoForConflict(projectPath);
      repoRoot = probe.repoRoot;
    }
  }

  const now = Date.now();
  const pipeline: DispatchPipeline = {
    pipelineId: `p_${crypto.randomUUID().slice(0, 8)}`,
    chatId,
    title,
    summary,
    status: "active",
    defaultMode,
    ...(projectPath ? { projectPath } : {}),
    ...(repoRoot ? { repoRoot } : {}),
    ...(authorizedPlan ? { authorizedPlan } : {}),
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now
  };

  await mutatePipelineStore(panelHome, chatId, (store) => {
    store.pipelines.push(pipeline);
  });
  notifyPipelineMutated(panelHome, chatId, "create_pipeline");
  return pipeline;
}

export function createPipeline(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<DispatchPipeline> {
  return withChatDispatchMutex(chatId, () => createPipelineLocked(panelHome, chatId, params));
}

export async function listPipelines(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown> = {}
): Promise<{
  pipelines: Array<DispatchPipeline & { workers: DispatchTask[] }>;
  pendingDecisions: DispatchPendingDecision[];
}> {
  const statusFilter = parsePipelineStatus(optionalString(params, "status"));
  const includeArchived = params.includeArchived === true || params.include_archived === true;
  const [tasks, store] = await Promise.all([
    listDispatchTasks(chatId, panelHome, { refresh: false }),
    Promise.resolve(loadPipelineStore(panelHome, chatId))
  ]);
  const tasksByPipeline = new Map<string, DispatchTask[]>();
  for (const task of tasks) {
    if (!task.pipelineId) {
      continue;
    }
    const list = tasksByPipeline.get(task.pipelineId);
    if (list) {
      list.push(task);
    } else {
      tasksByPipeline.set(task.pipelineId, [task]);
    }
  }
  const filtered = store.pipelines.filter((pipeline) => {
    if (statusFilter) {
      return pipeline.status === statusFilter;
    }
    if (!includeArchived && pipeline.status === "archived") {
      return false;
    }
    return true;
  });
  return {
    pipelines: filtered.map((pipeline) => ({
      ...pipeline,
      workers: tasksByPipeline.get(pipeline.pipelineId) ?? []
    })),
    pendingDecisions: store.pendingDecisions
  };
}

export async function updatePipelineLocked(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<{
  pipeline: DispatchPipeline;
  stillOccupiedByLiveWorkers?: boolean;
}> {
  const pipelineId = requireString(params, "pipelineId", "pipeline_id");
  const title = optionalString(params, "title");
  const summary = params.summary !== undefined && typeof params.summary === "string"
    ? params.summary.trim()
    : undefined;
  const rawStatus = optionalString(params, "status");
  const nextStatus = rawStatus ? parsePipelineStatus(rawStatus) : undefined;
  if (rawStatus && !nextStatus) {
    throw new Error(`Invalid pipeline status "${rawStatus}".`);
  }
  const authorizedPlan =
    params.authorizedPlan !== undefined || params.authorized_plan !== undefined
      ? optionalString(params, "authorizedPlan", "authorized_plan") ?? ""
      : undefined;
  const activeWorkerId = optionalString(params, "activeWorkerId", "active_worker_id");

  const tasks = await listDispatchTasks(chatId, panelHome, { refresh: false });
  const pipelineTasks = tasks.filter((task) => task.pipelineId === pipelineId);
  const now = Date.now();

  let updatedPipeline: DispatchPipeline | undefined;
  await mutatePipelineStore(panelHome, chatId, (store) => {
    const target = store.pipelines.find((entry) => entry.pipelineId === pipelineId);
    if (!target) {
      throw new Error(`Pipeline "${pipelineId}" was not found.`);
    }
    if (title !== undefined) {
      target.title = title;
    }
    if (summary !== undefined) {
      target.summary = summary;
    }
    if (authorizedPlan !== undefined) {
      target.authorizedPlan = authorizedPlan || undefined;
    }
    if (activeWorkerId !== undefined) {
      target.activeWorkerId = activeWorkerId;
    }
    if (nextStatus !== undefined) {
      const wasQueued = target.status === "queued";
      target.status = nextStatus;
      // P2-4: Clear queuedAction whenever leaving "queued".
      if (wasQueued && nextStatus !== "queued") {
        target.queuedAction = undefined;
      }
      if (nextStatus === "done" || nextStatus === "archived") {
        target.queuedAction = undefined;
        // Clear un-delivered follow-ups for this pipeline's workers when closing the pipeline.
        for (const task of pipelineTasks) {
          delete store.pendingFollowUpsByTaskId[task.taskId];
        }
        // Drop pending repo_conflict decisions owned by this pipeline.
        store.pendingDecisions = store.pendingDecisions.filter(
          (dec) => !(dec.kind === "repo_conflict" && dec.pipelineId === pipelineId)
        );
      }
    }
    target.updatedAt = now;
    target.lastActivityAt = now;
    updatedPipeline = { ...target };
  });

  const stillOccupiedByLiveWorkers =
    (nextStatus === "done" || nextStatus === "archived") &&
    pipelineTasks.some(
      (task) =>
        task.terminalState === "live" &&
        task.mode !== "readonly" &&
        (task.status === "working" || task.status === "blocked")
    );

  notifyPipelineMutated(panelHome, chatId, `update_pipeline:${nextStatus ?? "meta"}`);
  return {
    pipeline: updatedPipeline!,
    ...(stillOccupiedByLiveWorkers ? { stillOccupiedByLiveWorkers: true } : {})
  };
}

export function updatePipeline(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<{ pipeline: DispatchPipeline; stillOccupiedByLiveWorkers?: boolean }> {
  return withChatDispatchMutex(chatId, () => updatePipelineLocked(panelHome, chatId, params));
}

export async function stopPipelineLocked(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<{
  ok: true;
  pipelineId: string;
  status: DispatchPipelineStatus;
  stoppedTaskIds: string[];
  worktreeRemoved?: boolean;
  worktreeWarning?: string;
}> {
  const pipelineId = requireString(params, "pipelineId", "pipeline_id");
  const archive = params.archive === true;
  const removeWorktree = params.removeWorktree === true || params.remove_worktree === true;
  const stopReason = params.stopReason === "user" ? "user" : "coordinator";

  const storeSnapshot = loadPipelineStore(panelHome, chatId);
  const pipeline = storeSnapshot.pipelines.find((entry) => entry.pipelineId === pipelineId);
  if (!pipeline) {
    throw new Error(`Pipeline "${pipelineId}" was not found.`);
  }

  const tasks = await listDispatchTasks(chatId, panelHome, { refresh: true });
  const pipelineTasks = tasks.filter((task) => task.pipelineId === pipelineId);
  const liveTasks = pipelineTasks.filter((task) => task.terminalState === "live");
  const stoppedTaskIds: string[] = [];
  for (const liveTask of liveTasks) {
    await stopDispatchTask(chatId, liveTask.taskId, panelHome, stopReason);
    stoppedTaskIds.push(liveTask.taskId);
  }

  let worktreeRemoved: boolean | undefined;
  let worktreeWarning: string | undefined;
  if (removeWorktree && pipeline.worktreePath && pipeline.repoRoot) {
    if (!fs.existsSync(pipeline.worktreePath)) {
      worktreeRemoved = true;
    } else {
      try {
        const removal = await removePipelineWorktree(
          pipeline.repoRoot,
          pipeline.worktreePath,
          pipeline.worktreeBranch
        );
        worktreeRemoved = removal.removed;
        worktreeWarning = removal.warning;
      } catch (error) {
        worktreeRemoved = false;
        worktreeWarning = `Failed to remove worktree: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  const finalStatus: DispatchPipelineStatus = archive ? "archived" : "done";
  const now = Date.now();
  await mutatePipelineStore(panelHome, chatId, (store) => {
    const target = store.pipelines.find((entry) => entry.pipelineId === pipelineId);
    if (target) {
      target.status = finalStatus;
      target.queuedAction = undefined;
      if (worktreeRemoved) {
        target.worktreePath = undefined;
        target.worktreeBranch = undefined;
        if (target.repoRoot) {
          target.projectPath = target.repoRoot;
        }
      }
      target.updatedAt = now;
      target.lastActivityAt = now;
    }
    for (const task of pipelineTasks) {
      delete store.pendingFollowUpsByTaskId[task.taskId];
    }
    store.pendingDecisions = store.pendingDecisions.filter(
      (dec) => !(dec.kind === "repo_conflict" && dec.pipelineId === pipelineId)
    );
  });

  notifyPipelineMutated(panelHome, chatId, "stop_pipeline");
  return {
    ok: true,
    pipelineId,
    status: finalStatus,
    stoppedTaskIds,
    ...(worktreeRemoved !== undefined ? { worktreeRemoved } : {}),
    ...(worktreeWarning ? { worktreeWarning } : {})
  };
}

export function stopPipeline(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<{
  ok: true;
  pipelineId: string;
  status: DispatchPipelineStatus;
  stoppedTaskIds: string[];
  worktreeRemoved?: boolean;
  worktreeWarning?: string;
}> {
  return withChatDispatchMutex(chatId, () => stopPipelineLocked(panelHome, chatId, params));
}

export async function cleanupPipelineWorktree(
  panelHome: string,
  chatId: string,
  pipelineId: string
): Promise<{ removed: boolean; warning?: string }> {
  return withChatDispatchMutex(chatId, async () => {
    const store = loadPipelineStore(panelHome, chatId);
    const pipeline = store.pipelines.find((entry) => entry.pipelineId === pipelineId);
    if (!pipeline?.worktreePath || !pipeline.repoRoot) {
      return { removed: false, warning: "No worktree is associated with this pipeline." };
    }
    const removal = await removePipelineWorktree(
      pipeline.repoRoot,
      pipeline.worktreePath,
      pipeline.worktreeBranch
    );
    if (removal.removed) {
      await mutatePipelineStore(panelHome, chatId, (draft) => {
        const target = draft.pipelines.find((entry) => entry.pipelineId === pipelineId);
        if (target) {
          target.worktreePath = undefined;
          target.worktreeBranch = undefined;
          target.projectPath = target.repoRoot;
          target.updatedAt = Date.now();
        }
      });
      notifyPipelineMutated(panelHome, chatId, "cleanup_worktree");
    }
    return { removed: removal.removed, ...(removal.warning ? { warning: removal.warning } : {}) };
  });
}

export async function requestPipelineRouteLocked(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<{ status: "awaiting_user_choice"; decisionId: string; candidateCount: number }> {
  const turnCtx = getChatTurnContext(chatId);
  if (turnCtx.currentTurnKind !== "user") {
    throw new Error(
      `request_pipeline_route is only allowed during a user message turn (current turn kind: "${turnCtx.currentTurnKind}"). Do not call it during pipeline_event wakeups or after a user route selection.`
    );
  }

  const originalText =
    optionalString(params, "originalText", "original_text") ?? turnCtx.lastUserMessage?.text ?? "";
  if (!originalText) {
    throw new Error('Missing "original_text" for request_pipeline_route.');
  }
  const reason = optionalString(params, "reason") ?? "Multiple active pipelines could match this message.";
  const rawCandidates = Array.isArray(params.candidates) ? params.candidates : [];
  const requestedIds = rawCandidates
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());

  const [tasks, storeSnapshot] = await Promise.all([
    listDispatchTasks(chatId, panelHome, { refresh: false }),
    Promise.resolve(loadPipelineStore(panelHome, chatId))
  ]);
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));

  const candidatePipelines =
    requestedIds.length > 0
      ? requestedIds
          .map((id) => storeSnapshot.pipelines.find((p) => p.pipelineId === id))
          .filter((p): p is DispatchPipeline => Boolean(p))
      : storeSnapshot.pipelines.filter((p) => p.status !== "archived").slice(0, 6);

  const candidates = candidatePipelines.map((pipeline) => {
    const activeWorker = pipeline.activeWorkerId ? taskById.get(pipeline.activeWorkerId) : undefined;
    return {
      pipelineId: pipeline.pipelineId,
      title: pipeline.title,
      status: pipeline.status,
      ...(pipeline.projectPath ? { projectName: path.basename(pipeline.projectPath) } : {}),
      ...(activeWorker
        ? { activeWorkerSummary: `${activeWorker.provider || "worker"} · ${activeWorker.status}` }
        : {})
    };
  });

  const originalMessageId = turnCtx.lastUserMessage?.id;
  const now = Date.now();
  let decisionId = `dec_${crypto.randomUUID().slice(0, 8)}`;

  await mutatePipelineStore(panelHome, chatId, (store) => {
    // At most 1 pending route decision per chat / originalMessageId: reuse & update if already present.
    const existingIdx = store.pendingDecisions.findIndex((entry) => entry.kind === "route");
    if (existingIdx >= 0) {
      const existing = store.pendingDecisions[existingIdx];
      decisionId = existing.decisionId;
      store.pendingDecisions[existingIdx] = {
        decisionId,
        kind: "route",
        chatId,
        ...(originalMessageId ? { originalMessageId } : {}),
        originalText,
        reason,
        candidates,
        createdAt: existing.createdAt
      };
    } else {
      store.pendingDecisions.push({
        decisionId,
        kind: "route",
        chatId,
        ...(originalMessageId ? { originalMessageId } : {}),
        originalText,
        reason,
        candidates,
        createdAt: now
      });
    }
  });

  notifyPipelineMutated(panelHome, chatId, "request_pipeline_route");
  return {
    status: "awaiting_user_choice",
    decisionId,
    candidateCount: candidates.length
  };
}

export function requestPipelineRoute(
  panelHome: string,
  chatId: string,
  params: Record<string, unknown>
): Promise<{ status: "awaiting_user_choice"; decisionId: string; candidateCount: number }> {
  return withChatDispatchMutex(chatId, () => requestPipelineRouteLocked(panelHome, chatId, params));
}

export function clearPendingRouteDecisions(panelHome: string, chatId: string): Promise<number> {
  return withChatDispatchMutex(chatId, () =>
    mutatePipelineStore(panelHome, chatId, (store) => {
      const before = store.pendingDecisions.length;
      store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.kind !== "route");
      return before - store.pendingDecisions.length;
    })
  );
}

/**
 * Lazy-evict idle live write workers belonging to `done`/`archived` pipelines on `effectiveDir`
 * strictly BEFORE launching a new write worker on that directory (inside `withChatDispatchMutex`).
 */
async function evictDoneIdleWriteWorkersLocked(
  panelHome: string,
  chatId: string,
  effectiveDir: string,
  pipelines: readonly DispatchPipeline[],
  tasks: readonly DispatchTask[],
  excludePipelineId: string | undefined,
  taskDirResolver: (task: Pick<DispatchTask, "projectPath">) => string | undefined
): Promise<void> {
  const evictable = findEvictableIdleWriteWorkers(
    effectiveDir,
    pipelines,
    tasks,
    excludePipelineId,
    taskDirResolver
  );
  for (const oldWorker of evictable) {
    await stopDispatchTask(chatId, oldWorker.taskId, panelHome, "coordinator");
  }
}

function deriveAutoPipelineTitle(
  nameHint: string | undefined,
  prompt: string,
  projectPath: string
): string {
  const fromName = nameHint?.trim();
  if (fromName) {
    return fromName.slice(0, 80);
  }
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) {
    return firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine;
  }
  return path.basename(projectPath) || "Task";
}

export async function dispatchPipelineTaskLocked(
  params: Record<string, unknown>,
  chatId: string,
  panelHome: string
): Promise<Record<string, unknown>> {
  const pipelineId = optionalString(params, "pipelineId", "pipeline_id");
  const stage = optionalString(params, "stage");
  const mode = parseMode(optionalString(params, "mode"));
  const allowRepoConflict = params.allowRepoConflict === true || params.allow_repo_conflict === true;
  const prompt = requireString(params, "prompt");
  const requestedProvider = optionalString(params, "provider");
  const nameHint = optionalString(params, "name");
  const rawOutputFile = optionalString(params, "outputFile", "output_file");

  const storeSnapshot = loadPipelineStore(panelHome, chatId);
  const pipeline = pipelineId
    ? storeSnapshot.pipelines.find((entry) => entry.pipelineId === pipelineId)
    : undefined;
  if (pipelineId && !pipeline) {
    throw new Error(`Pipeline "${pipelineId}" was not found.`);
  }

  const requestedProject =
    optionalString(params, "projectPath", "project_path") ??
    pipeline?.worktreePath ??
    pipeline?.projectPath ??
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!requestedProject) {
    throw new Error('Missing "projectPath" (and no pipeline projectPath or VS Code workspace folder is open).');
  }
  const projectPath = path.resolve(expandHome(requestedProject));
  if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
    throw new Error(`Project directory does not exist: ${projectPath}`);
  }

  const probe = await probeRepoForConflict(projectPath);
  const currentTasks = await listDispatchTasks(chatId, panelHome, { refresh: true });
  const taskDirResolver = await buildGitTaskDirResolver(currentTasks);

  if (mode === "write" && !allowRepoConflict) {
    // Step 1 (pure query): check write occupancy on target effectiveDir.
    const occupancy = checkDirWriteOccupancy(
      probe.effectiveDir,
      storeSnapshot.pipelines,
      currentTasks,
      storeSnapshot.retiredTasksById,
      pipelineId,
      taskDirResolver
    );
    if (occupancy.occupied) {
      const effectivePipelineId = pipelineId ?? `p_${crypto.randomUUID().slice(0, 8)}`;
      const pipelineTitle = pipeline?.title ?? nameHint ?? path.basename(projectPath);
      const decisionId = `dec_${crypto.randomUUID().slice(0, 8)}`;
      const launchSpec: DispatchLaunchSpec = {
        projectPath,
        repoRoot: probe.repoRoot,
        effectiveDir: probe.effectiveDir,
        prompt,
        ...(requestedProvider ? { provider: requestedProvider } : {}),
        ...(nameHint ? { name: nameHint } : {}),
        ...(stage ? { stage } : {}),
        mode,
        ...(rawOutputFile ? { outputFile: path.resolve(expandHome(rawOutputFile)) } : {})
      };
      const now = Date.now();
      const createdPlaceholderPipeline = !pipeline;
      const previousPipelineStatus = pipeline?.status;
      await mutatePipelineStore(panelHome, chatId, (store) => {
        if (!pipeline) {
          store.pipelines.push({
            pipelineId: effectivePipelineId,
            chatId,
            title: pipelineTitle,
            summary: `Awaiting conflict decision in ${path.basename(projectPath)}`,
            status: "waiting_user",
            defaultMode: mode,
            projectPath,
            repoRoot: probe.repoRoot,
            createdAt: now,
            updatedAt: now,
            lastActivityAt: now
          });
        } else {
          const target = store.pipelines.find((entry) => entry.pipelineId === pipeline.pipelineId);
          if (target) {
            target.status = "waiting_user";
            target.updatedAt = now;
            target.lastActivityAt = now;
          }
        }
        store.pendingDecisions.push({
          decisionId,
          kind: "repo_conflict",
          chatId,
          pipelineId: effectivePipelineId,
          pipelineTitle,
          effectiveDir: probe.effectiveDir,
          repoRoot: probe.repoRoot,
          isGitRepo: probe.isGitRepo,
          hasUnbornHead: probe.hasUnbornHead,
          hasDirtyWorkingTree: probe.hasDirtyWorkingTree,
          conflictingPipelines: occupancy.conflictingPipelines.map((item) => ({
            pipelineId: item.pipelineId,
            title: item.title,
            status: item.status
          })),
          conflictingOrphanTaskIds: occupancy.conflictingOrphanTasks.map((item) => item.taskId),
          stagedAction: {
            kind: "dispatch_task",
            dispatch: launchSpec
          },
          ...(previousPipelineStatus ? { previousPipelineStatus } : {}),
          ...(createdPlaceholderPipeline ? { createdPlaceholderPipeline: true } : {}),
          createdAt: now
        });
      });
      notifyPipelineMutated(panelHome, chatId, "dispatch_conflict_pending");
      return {
        status: "conflict_pending",
        decisionId,
        pipelineId: effectivePipelineId,
        effectiveDir: probe.effectiveDir,
        isGitRepo: probe.isGitRepo,
        hasUnbornHead: probe.hasUnbornHead,
        hasDirtyWorkingTree: probe.hasDirtyWorkingTree,
        conflictingPipelines: occupancy.conflictingPipelines.map((item) => ({
          pipelineId: item.pipelineId,
          title: item.title,
          status: item.status
        })),
        conflictingOrphanTaskIds: occupancy.conflictingOrphanTasks.map((item) => item.taskId)
      };
    }

    // Steps 2 & 3: Lazy-evict idle live write workers from done/archived pipelines strictly BEFORE launch.
    await evictDoneIdleWriteWorkersLocked(
      panelHome,
      chatId,
      probe.effectiveDir,
      storeSnapshot.pipelines,
      currentTasks,
      pipelineId,
      taskDirResolver
    );
  }

  // Step 4: Always attach a real pipelineId so PipelineWatcher monitors and wakes up
  // the coordinator even if the model called dispatch_task without create_pipeline first.
  const autoCreatedPipeline = !pipeline;
  let effectivePipelineId = pipelineId;
  if (!effectivePipelineId) {
    const existingIds = new Set(storeSnapshot.pipelines.map((entry) => entry.pipelineId));
    do {
      effectivePipelineId = `p_${crypto.randomUUID().slice(0, 8)}`;
    } while (existingIds.has(effectivePipelineId));
  }

  // Persist + notify auto-created pipeline BEFORE launching the worker so PipelineWatcher
  // begins tracking this chat prior to launch (avoiding first-baseline swallowing fast exits).
  if (autoCreatedPipeline) {
    const preNow = Date.now();
    await mutatePipelineStore(panelHome, chatId, (store) => {
      store.pipelines.push({
        pipelineId: effectivePipelineId,
        chatId,
        title: deriveAutoPipelineTitle(nameHint, prompt, projectPath),
        summary: "",
        status: "active",
        defaultMode: mode,
        projectPath,
        repoRoot: probe.repoRoot,
        createdAt: preNow,
        updatedAt: preNow,
        lastActivityAt: preNow
      });
    });
    notifyPipelineMutated(panelHome, chatId, "pipeline_auto_created");
  }

  // Launch worker terminal with all 9 labels.
  let launched: Awaited<ReturnType<typeof launchDispatchWorkerTerminal>>;
  try {
    launched = await launchDispatchWorkerTerminal({
      panelHome,
      chatId,
      projectPath,
      prompt,
      provider: requestedProvider,
      name: nameHint,
      outputFile: rawOutputFile,
      pipelineId: effectivePipelineId,
      stage,
      mode
    });
  } catch (launchErr) {
    if (autoCreatedPipeline) {
      await mutatePipelineStore(panelHome, chatId, (store) => {
        store.pipelines = store.pipelines.filter((entry) => entry.pipelineId !== effectivePipelineId);
      }).catch(() => undefined);
      notifyPipelineMutated(panelHome, chatId, "pipeline_auto_rollback");
    }
    throw launchErr;
  }

  const now = Date.now();
  await mutatePipelineStore(panelHome, chatId, (store) => {
    const target = store.pipelines.find((entry) => entry.pipelineId === effectivePipelineId);
    if (target) {
      target.activeWorkerId = launched.taskId;
      target.status = "active";
      target.queuedAction = undefined;
      if (!target.projectPath) {
        target.projectPath = launched.projectPath;
      }
      if (!target.repoRoot) {
        target.repoRoot = probe.repoRoot;
      }
      target.updatedAt = now;
      target.lastActivityAt = now;
    }
  });
  notifyPipelineMutated(panelHome, chatId, "dispatch_launched", launched.taskId);

  return {
    ...launched,
    pipelineId: effectivePipelineId
  };
}

export function dispatchPipelineTask(
  params: Record<string, unknown>,
  chatId: string,
  panelHome: string
): Promise<Record<string, unknown>> {
  return withChatDispatchMutex(chatId, () => dispatchPipelineTaskLocked(params, chatId, panelHome));
}

export interface SendPipelineTaskInput {
  chatId: string;
  panelHome: string;
  taskId: string;
  text: string;
  filePath?: string;
  delivery?: "auto" | "immediate" | "queue";
  allowRepoConflict?: boolean;
  /** True only when invoked by Watcher queued-action release or explicit force-run. */
  fromQueuedRelease?: boolean;
}

export async function sendPipelineTaskLocked(
  input: SendPipelineTaskInput
): Promise<Record<string, unknown>> {
  const {
    chatId,
    panelHome,
    taskId,
    text,
    filePath,
    allowRepoConflict = false,
    fromQueuedRelease = false
  } = input;
  const delivery = input.delivery ?? "auto";
  const storeSnapshot = loadPipelineStore(panelHome, chatId);

  // Guard 0: Reject retired workers (e.g. superseded after worktree migration).
  const retired = storeSnapshot.retiredTasksById[taskId];
  if (retired) {
    const owner = storeSnapshot.pipelines.find(
      (p) => p.activeWorkerId === retired.supersededByTaskId
    );
    return {
      ok: false,
      error: "worker_retired",
      taskId,
      ...(retired.supersededByTaskId ? { supersededByTaskId: retired.supersededByTaskId } : {}),
      ...(owner?.activeWorkerId ? { activeWorkerId: owner.activeWorkerId } : {}),
      message: retired.supersededByTaskId
        ? `Worker "${taskId}" was retired (${retired.reason}). Send follow-ups to "${retired.supersededByTaskId}" instead.`
        : `Worker "${taskId}" was retired (${retired.reason}) and can no longer receive follow-ups.`
    };
  }

  const currentTasks = await listDispatchTasks(chatId, panelHome, { refresh: true });
  const task = currentTasks.find((item) => item.taskId === taskId);
  if (!task) {
    throw new Error(`Task "${taskId}" was not found for this dispatcher.`);
  }

  const pipeline = task.pipelineId
    ? storeSnapshot.pipelines.find((entry) => entry.pipelineId === task.pipelineId)
    : undefined;

  // P1-4a: Never silently overwrite/drop an unexecuted queuedAction when a new send_task arrives.
  if (pipeline && pipeline.status === "queued" && pipeline.queuedAction && !fromQueuedRelease) {
    return {
      ok: false,
      error: "pipeline_has_queued_action",
      taskId,
      pipelineId: pipeline.pipelineId,
      message: `Pipeline "${pipeline.title}" is queued with a pending action. Wait for it to release, run it in a worktree, force-run it, or stop the pipeline before sending new follow-ups.`
    };
  }

  const isWrite = task.mode !== "readonly";

  // Guard 1: Check write occupancy on the target worker's ACTUAL projectPath directory.
  if (isWrite && !allowRepoConflict) {
    const probe = await probeRepoForConflict(task.projectPath);
    const taskDirResolver = await buildGitTaskDirResolver(currentTasks);
    const occupancy = checkDirWriteOccupancy(
      probe.effectiveDir,
      storeSnapshot.pipelines,
      currentTasks,
      storeSnapshot.retiredTasksById,
      task.pipelineId,
      taskDirResolver
    );
    if (occupancy.occupied) {
      const effectivePipelineId = task.pipelineId ?? `p_${crypto.randomUUID().slice(0, 8)}`;
      const decisionId = `dec_${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      await mutatePipelineStore(panelHome, chatId, (store) => {
        store.pendingDecisions.push({
          decisionId,
          kind: "repo_conflict",
          chatId,
          pipelineId: effectivePipelineId,
          pipelineTitle: pipeline?.title ?? task.name ?? taskId,
          effectiveDir: probe.effectiveDir,
          repoRoot: probe.repoRoot,
          isGitRepo: probe.isGitRepo,
          hasUnbornHead: probe.hasUnbornHead,
          hasDirtyWorkingTree: probe.hasDirtyWorkingTree,
          conflictingPipelines: occupancy.conflictingPipelines.map((item) => ({
            pipelineId: item.pipelineId,
            title: item.title,
            status: item.status
          })),
          conflictingOrphanTaskIds: occupancy.conflictingOrphanTasks.map((item) => item.taskId),
          stagedAction: {
            kind: "send_task",
            taskId,
            text,
            delivery,
            effectiveDir: probe.effectiveDir,
            repoRoot: probe.repoRoot
          },
          ...(pipeline ? { previousPipelineStatus: pipeline.status } : {}),
          createdAt: now
        });
      });
      notifyPipelineMutated(panelHome, chatId, "send_conflict_pending");
      return {
        ok: false,
        status: "conflict_pending",
        decisionId,
        taskId,
        effectiveDir: probe.effectiveDir,
        conflictingPipelines: occupancy.conflictingPipelines.map((item) => ({
          pipelineId: item.pipelineId,
          title: item.title,
          status: item.status
        })),
        conflictingOrphanTaskIds: occupancy.conflictingOrphanTasks.map((item) => item.taskId)
      };
    }

    // Lazily evict any done/archived idle write workers on this dir before writing.
    await evictDoneIdleWriteWorkersLocked(
      panelHome,
      chatId,
      probe.effectiveDir,
      storeSnapshot.pipelines,
      currentTasks,
      task.pipelineId,
      taskDirResolver
    );
  }

  // Atomically promote a done/waiting_user pipeline back to active under the chat write lock
  // (only clear queuedAction when called from queued release).
  if (pipeline && (pipeline.status === "done" || pipeline.status === "waiting_user" || (pipeline.status === "queued" && fromQueuedRelease))) {
    const now = Date.now();
    await mutatePipelineStore(panelHome, chatId, (store) => {
      const target = store.pipelines.find((entry) => entry.pipelineId === pipeline.pipelineId);
      if (target) {
        target.status = "active";
        target.activeWorkerId = taskId;
        if (fromQueuedRelease) {
          target.queuedAction = undefined;
        }
        target.updatedAt = now;
        target.lastActivityAt = now;
      }
    });
  }

  const tracker = getHerdrSessionTracker();
  const canonicalTerminal =
    tracker && tracker.isDaemonAvailable()
      ? findDispatchTerminalInList(tracker.getTerminals(), chatId, taskId)
      : undefined;

  // Tier 1: Live terminal
  if (canonicalTerminal && canonicalTerminal.state === "live") {
    const detail = await resolveEffectiveDispatchStatusDetail(
      canonicalTerminal,
      taskId,
      task.lastSentAt
    );
    const effectiveStatus = detail.status;
    if (effectiveStatus === "blocked" && delivery !== "immediate") {
      const followUp: PendingWorkerFollowUp = {
        id: `fu_${crypto.randomUUID().slice(0, 8)}`,
        text,
        ...(filePath ? { filePath } : {}),
        createdAt: Date.now()
      };
      await mutatePipelineStore(panelHome, chatId, (store) => {
        const list = store.pendingFollowUpsByTaskId[taskId] ?? [];
        list.push(followUp);
        store.pendingFollowUpsByTaskId[taskId] = list;
      });
      notifyPipelineMutated(panelHome, chatId, "send_queued_blocked");
      return {
        ok: true,
        taskId,
        address: canonicalTerminal.address,
        delivery: "queued_blocked",
        status: "blocked",
        followUpId: followUp.id,
        message:
          "Worker is blocked (e.g. awaiting permission or interactive confirmation). Queued safely; resolve in terminal or call send_task with delivery='immediate' only if explicitly answering a text prompt."
      };
    }
    if ((effectiveStatus === "working" && delivery !== "immediate") || delivery === "queue") {
      const followUp: PendingWorkerFollowUp = {
        id: `fu_${crypto.randomUUID().slice(0, 8)}`,
        text,
        ...(filePath ? { filePath } : {}),
        createdAt: Date.now()
      };
      await mutatePipelineStore(panelHome, chatId, (store) => {
        const list = store.pendingFollowUpsByTaskId[taskId] ?? [];
        list.push(followUp);
        store.pendingFollowUpsByTaskId[taskId] = list;
      });
      notifyPipelineMutated(panelHome, chatId, "send_queued");
      return {
        ok: true,
        taskId,
        address: canonicalTerminal.address,
        delivery: "queued",
        status: effectiveStatus,
        followUpId: followUp.id
      };
    }

    const sent = await deliverTextToLiveTerminal(
      chatId,
      taskId,
      canonicalTerminal,
      text,
      panelHome,
      filePath
    );
    notifyPipelineMutated(panelHome, chatId, "send_direct");
    return {
      ...sent,
      delivery: "sent",
      resumed: false
    };
  }

  // Tier 2: Dead/finished terminal with resumable sessionRef
  if (task.sessionRef && task.provider) {
    const sessionInput = {
      provider: task.sessionRef.provider || task.provider,
      id: task.sessionRef.id,
      projectPath: path.resolve(expandHome(task.projectPath))
    };

    let handoffFilePath = filePath ? path.resolve(expandHome(filePath)) : undefined;
    if (!handoffFilePath && needsFileHandoffForFollowUp(text)) {
      handoffFilePath = path.join(
        panelHome,
        "dispatch",
        `${taskId}-resume-${crypto.randomUUID().slice(0, 6)}.md`
      );
      fs.mkdirSync(path.dirname(handoffFilePath), { recursive: true });
      fs.writeFileSync(handoffFilePath, `${text}\n`, { encoding: "utf8", mode: 0o600 });
    }

    // 2a. Prefer one-shot resume + follow-up command when supported by provider plugin.
    const oneShotCmd = providerRegistry.buildResumeFollowUpCommand(
      sessionInput,
      text,
      handoffFilePath
    );
    if (oneShotCmd) {
      const resumed = await resumeWorkerTerminalWithLabels({
        panelHome,
        chatId,
        task,
        command: oneShotCmd
      });
      notifyPipelineMutated(panelHome, chatId, "resume_one_shot");
      return {
        ok: true,
        taskId,
        address: resumed.address,
        delivery: "resumed_and_sent",
        resumed: true,
        ...(handoffFilePath ? { handedOffFile: handoffFilePath } : {})
      };
    }

    // 2b. Interactive resume fallback: launch with all 9 original labels and queue follow-up with shell/readiness gates.
    let resumeCmd: string | undefined;
    try {
      resumeCmd = providerRegistry.buildResumeCommand(sessionInput);
    } catch {
      resumeCmd = undefined;
    }
    if (resumeCmd) {
      const resumed = await resumeWorkerTerminalWithLabels({
        panelHome,
        chatId,
        task,
        command: resumeCmd
      });
      const followUp: PendingWorkerFollowUp = {
        id: `fu_${crypto.randomUUID().slice(0, 8)}`,
        text,
        ...(handoffFilePath ? { filePath: handoffFilePath } : {}),
        createdAt: resumed.launchedAt,
        notBeforeMs: resumed.launchedAt + RESUME_NOT_BEFORE_MS,
        fallbackSendAtMs: resumed.launchedAt + RESUME_FALLBACK_SEND_MS,
        maxWaitAtMs: resumed.launchedAt + RESUME_MAX_WAIT_MS
      };
      await mutatePipelineStore(panelHome, chatId, (store) => {
        const list = store.pendingFollowUpsByTaskId[taskId] ?? [];
        list.push(followUp);
        store.pendingFollowUpsByTaskId[taskId] = list;
      });
      notifyPipelineMutated(panelHome, chatId, "resume_queued");
      return {
        ok: true,
        taskId,
        address: resumed.address,
        delivery: "resumed_queued",
        resumed: true,
        followUpId: followUp.id,
        ...(handoffFilePath ? { handedOffFile: handoffFilePath } : {})
      };
    }
  }

  // Tier 3: Unresumable dead worker
  return {
    ok: false,
    error: "worker_not_resumable",
    taskId,
    ...(task.outputFile ? { outputFile: task.outputFile } : {}),
    message:
      "Worker has exited and has no resumable sessionRef. Dispatch a new worker in the same pipeline with outputFile handoff."
  };
}

export function sendPipelineTask(input: SendPipelineTaskInput): Promise<Record<string, unknown>> {
  return withChatDispatchMutex(input.chatId, () => sendPipelineTaskLocked(input));
}

/**
 * Deliver a single queued follow-up item to a confirmed live terminal (caller MUST hold `withChatDispatchMutex`).
 */
export async function deliverPendingFollowUpLocked(params: {
  panelHome: string;
  chatId: string;
  taskId: string;
  item: PendingWorkerFollowUp;
}): Promise<{ ok: true; address: string; handedOffFile?: string }> {
  const { panelHome, chatId, taskId, item } = params;
  const tracker = getHerdrSessionTracker();
  if (!tracker || !tracker.isDaemonAvailable()) {
    throw new Error("Herdr daemon is not running.");
  }
  const terminal = findDispatchTerminalInList(tracker.getTerminals(), chatId, taskId);
  if (!terminal || terminal.state !== "live") {
    throw new Error(`Worker terminal for task "${taskId}" is no longer live.`);
  }
  const result = await deliverTextToLiveTerminal(
    chatId,
    taskId,
    terminal,
    item.text,
    panelHome,
    item.filePath
  );
  return {
    ok: true,
    address: result.address,
    ...(result.handedOffFile ? { handedOffFile: result.handedOffFile } : {})
  };
}

export type ResolveDecisionChoice =
  | { action: "select_pipeline"; pipelineId: string }
  | { action: "new_pipeline" }
  | { action: "cancel" }
  | { action: "worktree"; confirmAbortRunning?: boolean }
  | { action: "queue" }
  | { action: "force" };

export async function resolveDecisionLocked(
  panelHome: string,
  chatId: string,
  decisionId: string,
  choice: ResolveDecisionChoice
): Promise<{
  ok: boolean;
  decision?: DispatchPendingDecision;
  result?: Record<string, unknown>;
  requiresAbortConfirm?: boolean;
  error?: string;
}> {
  const storeSnapshot = loadPipelineStore(panelHome, chatId);
  const decision = storeSnapshot.pendingDecisions.find((entry) => entry.decisionId === decisionId);
  if (!decision) {
    return { ok: false, error: "Decision no longer exists or has already been resolved." };
  }

  if (decision.kind === "route") {
    if (choice.action === "cancel") {
      await mutatePipelineStore(panelHome, chatId, (store) => {
        store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.decisionId !== decisionId);
      });
      notifyPipelineMutated(panelHome, chatId, "route_cancelled");
      return { ok: true, decision };
    }
    const turnCtx = getChatTurnContext(chatId);
    if (
      decision.originalMessageId &&
      turnCtx.lastUserMessage?.id &&
      decision.originalMessageId !== turnCtx.lastUserMessage.id
    ) {
      await mutatePipelineStore(panelHome, chatId, (store) => {
        store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.kind !== "route");
      });
      notifyPipelineMutated(panelHome, chatId, "route_expired");
      return { ok: false, error: "Route decision expired because a newer user message was sent." };
    }
    await mutatePipelineStore(panelHome, chatId, (store) => {
      store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.kind !== "route");
    });
    notifyPipelineMutated(panelHome, chatId, "route_resolved");
    return { ok: true, decision };
  }

  // `kind === "repo_conflict"`
  if (choice.action === "cancel") {
    const currentTasks = await listDispatchTasks(chatId, panelHome, { refresh: false });
    await mutatePipelineStore(panelHome, chatId, (store) => {
      store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.decisionId !== decisionId);
      const hasOtherConflict = store.pendingDecisions.some(
        (entry) => entry.kind === "repo_conflict" && entry.pipelineId === decision.pipelineId
      );
      if (hasOtherConflict) {
        return;
      }
      const targetIdx = store.pipelines.findIndex((entry) => entry.pipelineId === decision.pipelineId);
      if (targetIdx < 0) {
        return;
      }
      const target = store.pipelines[targetIdx];
      const hasWorkers =
        Boolean(target.activeWorkerId) ||
        currentTasks.some((t) => t.pipelineId === decision.pipelineId);
      if (decision.createdPlaceholderPipeline && !hasWorkers) {
        // Remove ghost placeholder pipeline created solely for this cancelled conflict.
        store.pipelines.splice(targetIdx, 1);
      } else if (decision.previousPipelineStatus) {
        target.status = decision.previousPipelineStatus;
        if (decision.previousPipelineStatus !== "queued") {
          target.queuedAction = undefined;
        }
        target.updatedAt = Date.now();
      } else if (target.status === "waiting_user") {
        target.status = "done";
        target.queuedAction = undefined;
        target.updatedAt = Date.now();
      }
    });
    notifyPipelineMutated(panelHome, chatId, "conflict_cancelled");
    return { ok: true, decision };
  }

  if (choice.action === "queue") {
    const now = Date.now();
    await mutatePipelineStore(panelHome, chatId, (store) => {
      store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.decisionId !== decisionId);
      const target = store.pipelines.find((entry) => entry.pipelineId === decision.pipelineId);
      if (target) {
        target.status = "queued";
        target.queuedAction = {
          action: decision.stagedAction,
          effectiveDir: decision.effectiveDir,
          waitingOnPipelineIds: decision.conflictingPipelines.map((item) => item.pipelineId),
          enqueuedAt: now
        };
        target.updatedAt = now;
        target.lastActivityAt = now;
      }
    });
    notifyPipelineMutated(panelHome, chatId, "conflict_queued");
    return { ok: true, decision, result: { status: "queued", pipelineId: decision.pipelineId } };
  }

  if (choice.action === "force") {
    await mutatePipelineStore(panelHome, chatId, (store) => {
      store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.decisionId !== decisionId);
    });
    const result = await executeStagedConflictActionLocked(
      panelHome,
      chatId,
      decision.pipelineId,
      decision.stagedAction,
      true
    );
    return { ok: true, decision, result };
  }

  if (choice.action === "worktree") {
    if (!decision.isGitRepo || decision.hasUnbornHead) {
      const reason = !decision.isGitRepo
        ? "Target directory is not a git repository."
        : "Repository has an unborn HEAD (no commits yet); git worktree cannot be created.";
      await setDecisionError(panelHome, chatId, decisionId, reason);
      return { ok: false, decision, error: reason };
    }

    const currentTasks = await listDispatchTasks(chatId, panelHome, { refresh: true });
    const taskDirResolver = await buildGitTaskDirResolver(currentTasks);
    const oldDir = normalizeEffectiveDir(decision.effectiveDir);

    // Step 1 (Read-only pre-check): collect ALL non-retired write tasks of this pipeline on old dir
    // for BOTH `send_task` and `dispatch_task` (prevents leaving old-dir live write workers running).
    const oldPipelineWriteTasks = !decision.createdPlaceholderPipeline
      ? currentTasks.filter(
          (task) =>
            task.pipelineId === decision.pipelineId &&
            task.mode !== "readonly" &&
            !storeSnapshot.retiredTasksById[task.taskId] &&
            resolveTaskEffectiveDir(task, taskDirResolver) === oldDir
        )
      : [];
    const runningOldTasks = oldPipelineWriteTasks.filter(
      (task) =>
        task.terminalState === "live" && (task.status === "working" || task.status === "blocked")
    );
    if (runningOldTasks.length > 0 && !choice.confirmAbortRunning) {
      const msg = `Old worker(s) (${runningOldTasks.map((t) => t.taskId).join(", ")}) are still working/blocked on the original directory. Switching to a worktree will abort their active turn. Confirm to proceed.`;
      await mutatePipelineStore(panelHome, chatId, (store) => {
        const target = store.pendingDecisions.find(
          (entry): entry is Extract<DispatchPendingDecision, { kind: "repo_conflict" }> =>
            entry.decisionId === decisionId && entry.kind === "repo_conflict"
        );
        if (target) {
          target.requiresAbortConfirm = true;
          target.lastError = msg;
        }
      });
      notifyPipelineMutated(panelHome, chatId, "worktree_confirm_abort");
      return { ok: false, decision, requiresAbortConfirm: true, error: msg };
    }

    // Step 2: Create rollback-safe git worktree FIRST (zero side effects on old workers if `worktree add` fails).
    let createdWt: { worktreePath: string; branch: string };
    try {
      createdWt = await createPipelineWorktree(panelHome, decision.repoRoot, decision.pipelineId);
    } catch (error) {
      const message = `Failed to create git worktree: ${error instanceof Error ? error.message : String(error)}`;
      await setDecisionError(panelHome, chatId, decisionId, message);
      return { ok: false, decision, error: message };
    }

    // Step 3: Retire ALL old live write terminals of this pipeline on old dir (rollback worktree on kill failure).
    const liveOldTasks = oldPipelineWriteTasks.filter((task) => task.terminalState === "live");
    for (const oldTask of liveOldTasks) {
      try {
        await stopDispatchTask(chatId, oldTask.taskId, panelHome, "coordinator");
      } catch (killErr) {
        const message = `Failed to retire old worker "${oldTask.taskId}": ${
          killErr instanceof Error ? killErr.message : String(killErr)
        }`;
        await removePipelineWorktree(
          decision.repoRoot,
          createdWt.worktreePath,
          createdWt.branch,
          { rollbackOnly: true }
        ).catch(() => undefined);
        await setDecisionError(panelHome, chatId, decisionId, message);
        return { ok: false, decision, error: message };
      }
    }

    // Step 4: Launch new worker in the worktree FIRST (keep PendingDecision & rollback worktree on launch error),
    // then atomically commit pipeline worktree metadata, retire old tasks, and migrate pendingFollowUps.
    let launched: {
      taskId: string;
      address: string;
      projectPath: string;
      provider: string;
      outputFile?: string;
      pipelineId?: string;
      stage?: string;
      mode: DispatchWorkerMode;
    };
    const retiredIds = new Set<string>(oldPipelineWriteTasks.map((t) => t.taskId));
    try {
      if (decision.stagedAction.kind === "dispatch_task") {
        const spec = decision.stagedAction.dispatch;
        launched = await launchDispatchWorkerTerminal({
          panelHome,
          chatId,
          projectPath: createdWt.worktreePath,
          prompt: spec.prompt,
          provider: spec.provider,
          name: spec.name,
          outputFile: spec.outputFile,
          pipelineId: decision.pipelineId,
          stage: spec.stage,
          mode: spec.mode
        });
      } else {
        const sendAction = decision.stagedAction;
        retiredIds.add(sendAction.taskId);
        const sourceTask = currentTasks.find((task) => task.taskId === sendAction.taskId);
        const handoffLines: string[] = [];
        if (sourceTask?.outputFile && fs.existsSync(sourceTask.outputFile)) {
          handoffLines.push(`Previous worker output file: ${sourceTask.outputFile}`);
        }
        handoffLines.push(sendAction.text);
        launched = await launchDispatchWorkerTerminal({
          panelHome,
          chatId,
          projectPath: createdWt.worktreePath,
          prompt: handoffLines.join("\n\n"),
          provider: sourceTask?.provider || undefined,
          name: sourceTask?.name || undefined,
          outputFile: sourceTask?.outputFile,
          pipelineId: decision.pipelineId,
          stage: sourceTask?.stage,
          mode: "write"
        });
      }
    } catch (launchErr) {
      const message = `Failed to launch worker in worktree: ${
        launchErr instanceof Error ? launchErr.message : String(launchErr)
      }`;
      await removePipelineWorktree(
        decision.repoRoot,
        createdWt.worktreePath,
        createdWt.branch,
        { rollbackOnly: true }
      ).catch(() => undefined);
      await setDecisionError(panelHome, chatId, decisionId, message);
      return { ok: false, decision, error: message };
    }

    const now = Date.now();
    await mutatePipelineStore(panelHome, chatId, (store) => {
      store.pendingDecisions = store.pendingDecisions.filter((entry) => entry.decisionId !== decisionId);
      const target = store.pipelines.find((entry) => entry.pipelineId === decision.pipelineId);
      if (target) {
        target.worktreePath = createdWt.worktreePath;
        target.worktreeBranch = createdWt.branch;
        target.projectPath = createdWt.worktreePath;
        target.repoRoot = decision.repoRoot;
        target.activeWorkerId = launched.taskId;
        target.status = "active";
        target.queuedAction = undefined;
        target.updatedAt = now;
        target.lastActivityAt = now;
      }
      const migratedFollowUps: PendingWorkerFollowUp[] = [];
      for (const oldId of retiredIds) {
        store.retiredTasksById[oldId] = {
          retiredAt: now,
          supersededByTaskId: launched.taskId,
          reason: "worktree_migrated"
        };
        const queued = store.pendingFollowUpsByTaskId[oldId];
        if (queued?.length) {
          migratedFollowUps.push(...queued);
          delete store.pendingFollowUpsByTaskId[oldId];
        }
      }
      if (migratedFollowUps.length > 0) {
        const existing = store.pendingFollowUpsByTaskId[launched.taskId] ?? [];
        store.pendingFollowUpsByTaskId[launched.taskId] = [...existing, ...migratedFollowUps];
      }
    });

    notifyPipelineMutated(panelHome, chatId, "worktree_migrated");
    return {
      ok: true,
      decision,
      result: {
        ...launched,
        worktreePath: createdWt.worktreePath,
        branch: createdWt.branch,
        ...(retiredIds.size > 0 ? { supersededTaskIds: [...retiredIds] } : {})
      }
    };
  }

  return { ok: false, decision, error: `Unsupported action "${choice.action}" for repo_conflict.` };
}

export function resolveDecision(
  panelHome: string,
  chatId: string,
  decisionId: string,
  choice: ResolveDecisionChoice
): Promise<{
  ok: boolean;
  decision?: DispatchPendingDecision;
  result?: Record<string, unknown>;
  requiresAbortConfirm?: boolean;
  error?: string;
}> {
  return withChatDispatchMutex(chatId, () => resolveDecisionLocked(panelHome, chatId, decisionId, choice));
}

export async function executeStagedConflictActionLocked(
  panelHome: string,
  chatId: string,
  pipelineId: string,
  staged: StagedConflictAction,
  allowRepoConflict: boolean,
  options?: { fromQueuedRelease?: boolean }
): Promise<Record<string, unknown>> {
  if (staged.kind === "dispatch_task") {
    const spec = staged.dispatch;
    return dispatchPipelineTaskLocked(
      {
        pipelineId,
        projectPath: spec.projectPath,
        prompt: spec.prompt,
        provider: spec.provider,
        name: spec.name,
        stage: spec.stage,
        mode: spec.mode,
        outputFile: spec.outputFile,
        allowRepoConflict
      },
      chatId,
      panelHome
    );
  }
  return sendPipelineTaskLocked({
    chatId,
    panelHome,
    taskId: staged.taskId,
    text: staged.text,
    delivery: staged.delivery,
    allowRepoConflict,
    fromQueuedRelease: options?.fromQueuedRelease
  });
}

/** UI escape hatch on a queued pipeline: run immediately in a new git worktree. */
export function promoteQueuedPipelineToWorktree(
  panelHome: string,
  chatId: string,
  pipelineId: string,
  confirmAbortRunning = false
): Promise<{ ok: boolean; result?: Record<string, unknown>; requiresAbortConfirm?: boolean; error?: string }> {
  return withChatDispatchMutex(chatId, async () => {
    const store = loadPipelineStore(panelHome, chatId);
    const pipeline = store.pipelines.find((entry) => entry.pipelineId === pipelineId);
    if (!pipeline || pipeline.status !== "queued" || !pipeline.queuedAction) {
      return { ok: false, error: "Pipeline is not currently queued." };
    }
    const probe = await probeRepoForConflict(pipeline.queuedAction.effectiveDir);
    const decisionId = `dec_${crypto.randomUUID().slice(0, 8)}`;
    await mutatePipelineStore(panelHome, chatId, (draft) => {
      draft.pendingDecisions.push({
        decisionId,
        kind: "repo_conflict",
        chatId,
        pipelineId: pipeline.pipelineId,
        pipelineTitle: pipeline.title,
        effectiveDir: probe.effectiveDir,
        repoRoot: probe.repoRoot,
        isGitRepo: probe.isGitRepo,
        hasUnbornHead: probe.hasUnbornHead,
        hasDirtyWorkingTree: probe.hasDirtyWorkingTree,
        conflictingPipelines: [],
        conflictingOrphanTaskIds: [],
        stagedAction: pipeline.queuedAction!.action,
        createdAt: Date.now()
      });
    });
    return resolveDecisionLocked(panelHome, chatId, decisionId, {
      action: "worktree",
      confirmAbortRunning
    });
  });
}

/** UI escape hatch on a queued pipeline: force-run immediately in the current directory. */
export function forceRunQueuedPipeline(
  panelHome: string,
  chatId: string,
  pipelineId: string
): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> {
  return withChatDispatchMutex(chatId, async () => {
    const store = loadPipelineStore(panelHome, chatId);
    const pipeline = store.pipelines.find((entry) => entry.pipelineId === pipelineId);
    if (!pipeline || pipeline.status !== "queued" || !pipeline.queuedAction) {
      return { ok: false, error: "Pipeline is not currently queued." };
    }
    const staged = pipeline.queuedAction.action;
    await mutatePipelineStore(panelHome, chatId, (draft) => {
      const target = draft.pipelines.find((entry) => entry.pipelineId === pipelineId);
      if (target) {
        target.status = "active";
        target.queuedAction = undefined;
        target.updatedAt = Date.now();
      }
    });
    const result = await executeStagedConflictActionLocked(panelHome, chatId, pipelineId, staged, true, {
      fromQueuedRelease: true
    });
    return { ok: true, result };
  });
}

async function setDecisionError(
  panelHome: string,
  chatId: string,
  decisionId: string,
  message: string
): Promise<void> {
  await mutatePipelineStore(panelHome, chatId, (store) => {
    const target = store.pendingDecisions.find(
      (entry): entry is Extract<DispatchPendingDecision, { kind: "repo_conflict" }> =>
        entry.decisionId === decisionId && entry.kind === "repo_conflict"
    );
    if (target) {
      target.lastError = message;
    }
  });
  notifyPipelineMutated(panelHome, chatId, "decision_error");
}
