import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  dispatchWorktreesDir,
  type DispatchPipeline,
  type DispatchTask,
  type RetiredTaskRecord
} from "@agent-resume/core/extension";

const execFileAsync = promisify(execFile);

export interface DirOccupancyResult {
  occupied: boolean;
  conflictingPipelines: DispatchPipeline[];
  conflictingOrphanTasks: DispatchTask[];
}

export interface RepoConflictProbe {
  isGitRepo: boolean;
  repoRoot: string;
  effectiveDir: string;
  hasUnbornHead: boolean;
  hasDirtyWorkingTree: boolean;
}

export interface WorktreeSafetyReport {
  dirty: boolean;
  unmergedCommits: string[];
  safeToRemove: boolean;
}

export type TaskEffectiveDirResolver = (task: Pick<DispatchTask, "projectPath">) => string | undefined;

export function normalizeEffectiveDir(rawDir: string | undefined): string | undefined {
  if (!rawDir || !rawDir.trim()) {
    return undefined;
  }
  const resolved = path.resolve(rawDir.trim());
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolve a pipeline's effective working-tree directory.
 * Pipelines with an assigned worktree occupy `worktreePath`, NOT the original `repoRoot`.
 */
export function resolvePipelineEffectiveDir(
  pipeline: Pick<DispatchPipeline, "worktreePath" | "repoRoot" | "projectPath">
): string | undefined {
  return normalizeEffectiveDir(pipeline.worktreePath || pipeline.repoRoot || pipeline.projectPath);
}

/**
 * Resolve a worker terminal's actual working directory (normalized).
 * Callers with git awareness may pass a `resolveTaskDir` that maps subdirectories to their git top-level.
 */
export function resolveTaskEffectiveDir(
  task: Pick<DispatchTask, "projectPath">,
  resolveTaskDir?: TaskEffectiveDirResolver
): string | undefined {
  const custom = resolveTaskDir?.(task);
  if (custom) {
    return normalizeEffectiveDir(custom);
  }
  return normalizeEffectiveDir(task.projectPath);
}

function isWriteTask(task: Pick<DispatchTask, "mode">): boolean {
  return task.mode !== "readonly";
}

function isActiveLiveWriteWorker(task: Pick<DispatchTask, "terminalState" | "mode" | "status">): boolean {
  return (
    task.terminalState === "live" &&
    isWriteTask(task) &&
    (task.status === "working" || task.status === "blocked")
  );
}

/**
 * Pure query (ZERO side effects) shared by conflict detection (`dispatch_task` & `send_task` reactivation)
 * and queued pipeline release.
 *
 * Rule 1 (Absolute live active write worker — does NOT exempt `done`/`archived` or `retired` as defense-in-depth):
 *   Attributed to the worker's actual `resolveTaskEffectiveDir(task)`.
 * Rule 2 (Unfinished write pipeline WIP protection):
 *   Attributed to `resolvePipelineEffectiveDir(pipeline)` for `status ∈ {"active", "waiting_user", "blocked"}`,
 *   checking non-retired tasks for write intent (or `defaultMode !== "readonly"` when no non-retired tasks exist yet).
 * Rule 3 (Orphan live active write worker with `!task.pipelineId`):
 *   Attributed to `resolveTaskEffectiveDir(task)`.
 */
export function checkDirWriteOccupancy(
  targetEffectiveDir: string,
  pipelines: readonly DispatchPipeline[],
  tasks: readonly DispatchTask[],
  retiredTasksById: Readonly<Record<string, RetiredTaskRecord>> = {},
  excludePipelineId?: string,
  resolveTaskDir?: TaskEffectiveDirResolver
): DirOccupancyResult {
  const normalizedTarget = normalizeEffectiveDir(targetEffectiveDir);
  if (!normalizedTarget) {
    return { occupied: false, conflictingPipelines: [], conflictingOrphanTasks: [] };
  }

  const pipelineById = new Map(pipelines.map((p) => [p.pipelineId, p]));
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

  const conflictingPipelineMap = new Map<string, DispatchPipeline>();
  const conflictingOrphanTasks: DispatchTask[] = [];

  // Rules 1 & 3: Any live working/blocked write worker attributed by its actual working directory.
  for (const task of tasks) {
    if (!isActiveLiveWriteWorker(task)) {
      continue;
    }
    const taskDir = resolveTaskEffectiveDir(task, resolveTaskDir);
    if (taskDir !== normalizedTarget) {
      continue;
    }
    if (!task.pipelineId) {
      conflictingOrphanTasks.push(task);
      continue;
    }
    if (task.pipelineId === excludePipelineId) {
      continue;
    }
    const owner = pipelineById.get(task.pipelineId);
    if (owner) {
      conflictingPipelineMap.set(owner.pipelineId, owner);
    } else {
      conflictingOrphanTasks.push(task);
    }
  }

  // Rule 2: Unfinished write pipelines attributed by `resolvePipelineEffectiveDir(pipeline)`, excluding retired tasks.
  for (const pipeline of pipelines) {
    if (pipeline.pipelineId === excludePipelineId) {
      continue;
    }
    if (
      pipeline.status !== "active" &&
      pipeline.status !== "waiting_user" &&
      pipeline.status !== "blocked"
    ) {
      continue;
    }
    const pipelineDir = resolvePipelineEffectiveDir(pipeline);
    if (pipelineDir !== normalizedTarget) {
      continue;
    }
    const associatedTasks = (tasksByPipeline.get(pipeline.pipelineId) ?? []).filter(
      (task) => !retiredTasksById[task.taskId]
    );
    const hasWriteIntent =
      associatedTasks.length > 0
        ? associatedTasks.some((task) => isWriteTask(task))
        : pipeline.status === "active" && pipeline.defaultMode !== "readonly";
    if (hasWriteIntent) {
      conflictingPipelineMap.set(pipeline.pipelineId, pipeline);
    }
  }

  const conflictingPipelines = [...conflictingPipelineMap.values()];
  return {
    occupied: conflictingPipelines.length > 0 || conflictingOrphanTasks.length > 0,
    conflictingPipelines,
    conflictingOrphanTasks
  };
}

/**
 * Pure query: find `live && idle && write` workers belonging to `done`/`archived` pipelines
 * on `targetEffectiveDir` so `dispatchTaskLocked` can lazily evict them before launching a new worker.
 */
export function findEvictableIdleWriteWorkers(
  targetEffectiveDir: string,
  pipelines: readonly DispatchPipeline[],
  tasks: readonly DispatchTask[],
  excludePipelineId?: string,
  resolveTaskDir?: TaskEffectiveDirResolver
): DispatchTask[] {
  const normalizedTarget = normalizeEffectiveDir(targetEffectiveDir);
  if (!normalizedTarget) {
    return [];
  }
  const pipelineById = new Map(pipelines.map((p) => [p.pipelineId, p]));
  const result: DispatchTask[] = [];
  for (const task of tasks) {
    if (
      task.terminalState !== "live" ||
      task.status !== "idle" ||
      !isWriteTask(task) ||
      !task.pipelineId ||
      task.pipelineId === excludePipelineId
    ) {
      continue;
    }
    const owner = pipelineById.get(task.pipelineId);
    if (!owner || (owner.status !== "done" && owner.status !== "archived")) {
      continue;
    }
    if (resolveTaskEffectiveDir(task, resolveTaskDir) === normalizedTarget) {
      result.push(task);
    }
  }
  return result;
}

async function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024
  });
  return stdout.trim();
}

export async function resolveGitTopLevel(dirPath: string): Promise<string | undefined> {
  try {
    const top = await runGit(dirPath, ["rev-parse", "--show-toplevel"], 5_000);
    return top ? normalizeEffectiveDir(top) : undefined;
  } catch {
    return undefined;
  }
}

export async function buildGitTaskDirResolver(
  tasks: readonly Pick<DispatchTask, "projectPath">[]
): Promise<TaskEffectiveDirResolver> {
  const cache = new Map<string, string>();
  const uniquePaths = new Set<string>();
  for (const task of tasks) {
    const normalized = normalizeEffectiveDir(task.projectPath);
    if (normalized) {
      uniquePaths.add(normalized);
    }
  }
  await Promise.all(
    [...uniquePaths].map(async (dir) => {
      const top = await resolveGitTopLevel(dir);
      cache.set(dir, top ?? dir);
    })
  );
  return (task) => {
    const normalized = normalizeEffectiveDir(task.projectPath);
    if (!normalized) {
      return undefined;
    }
    return cache.get(normalized) ?? normalized;
  };
}

export async function probeRepoForConflict(projectPath: string): Promise<RepoConflictProbe> {
  const resolvedProject = normalizeEffectiveDir(projectPath) ?? path.resolve(projectPath);
  const topLevel = await resolveGitTopLevel(resolvedProject);
  if (!topLevel) {
    return {
      isGitRepo: false,
      repoRoot: resolvedProject,
      effectiveDir: resolvedProject,
      hasUnbornHead: false,
      hasDirtyWorkingTree: false
    };
  }
  let hasUnbornHead = false;
  try {
    await runGit(topLevel, ["rev-parse", "--verify", "HEAD"], 5_000);
  } catch {
    hasUnbornHead = true;
  }
  let hasDirtyWorkingTree = false;
  try {
    const status = await runGit(topLevel, ["status", "--porcelain"], 5_000);
    hasDirtyWorkingTree = status.length > 0;
  } catch {
    hasDirtyWorkingTree = false;
  }
  return {
    isGitRepo: true,
    repoRoot: topLevel,
    effectiveDir: topLevel,
    hasUnbornHead,
    hasDirtyWorkingTree
  };
}

export function computePipelineWorktreePath(
  panelHome: string,
  repoRoot: string,
  pipelineId: string
): { worktreePath: string; branch: string } {
  const baseName = path.basename(repoRoot).replace(/[^a-zA-Z0-9._-]/g, "_") || "repo";
  const safeId = pipelineId.replace(/[^a-zA-Z0-9._-]/g, "_") || "pipeline";
  return {
    worktreePath: path.join(dispatchWorktreesDir(panelHome), `${baseName}-${safeId}`),
    branch: `arp/${safeId}`
  };
}

export async function createPipelineWorktree(
  panelHome: string,
  repoRoot: string,
  pipelineId: string
): Promise<{ worktreePath: string; branch: string }> {
  const { worktreePath, branch } = computePipelineWorktreePath(panelHome, repoRoot, pipelineId);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  await runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"], 30_000);
  return {
    worktreePath: normalizeEffectiveDir(worktreePath) ?? worktreePath,
    branch
  };
}

export async function inspectWorktreeSafety(
  repoRoot: string,
  worktreePath: string,
  branch?: string
): Promise<WorktreeSafetyReport> {
  let dirty = false;
  if (fs.existsSync(worktreePath)) {
    const status = await runGit(worktreePath, ["status", "--porcelain"], 10_000);
    dirty = status.length > 0;
  }
  let unmergedCommits: string[] = [];
  if (branch) {
    try {
      const log = await runGit(repoRoot, ["log", `HEAD..${branch}`, "--oneline"], 10_000);
      unmergedCommits = log ? log.split(/\r?\n/).filter(Boolean) : [];
    } catch {
      unmergedCommits = [];
    }
  }
  return {
    dirty,
    unmergedCommits,
    safeToRemove: !dirty && unmergedCommits.length === 0
  };
}

export async function removePipelineWorktree(
  repoRoot: string,
  worktreePath: string,
  branch?: string,
  options?: { rollbackOnly?: boolean }
): Promise<{ removed: boolean; warning?: string; safety?: WorktreeSafetyReport }> {
  if (!options?.rollbackOnly) {
    const safety = await inspectWorktreeSafety(repoRoot, worktreePath, branch);
    if (!safety.safeToRemove) {
      const reasons: string[] = [];
      if (safety.dirty) {
        reasons.push("uncommitted changes");
      }
      if (safety.unmergedCommits.length > 0) {
        reasons.push(`${safety.unmergedCommits.length} unmerged commit(s)`);
      }
      return {
        removed: false,
        safety,
        warning: `Refused to remove worktree with ${reasons.join(" and ")}. Merge or clean it first.`
      };
    }
  }

  // Never use `--force` on user-created changes; rollbackOnly is only used on freshly created clean worktrees.
  await runGit(repoRoot, ["worktree", "remove", worktreePath], 20_000);
  if (branch) {
    await runGit(repoRoot, ["branch", "-d", branch], 10_000).catch(() => undefined);
  }
  return { removed: true };
}
