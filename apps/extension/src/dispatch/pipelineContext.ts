import * as path from "node:path";
import type { AcpChatMessage } from "@agent-resume/acp-host";
import type {
  DispatchPendingDecision,
  DispatchPipeline,
  DispatchTask
} from "@agent-resume/core/extension";

const CONTEXT_PREFIX_MAX_CHARS = 1_500;
const MAX_SNAPSHOT_PIPELINES = 12;
const RECENT_DONE_WINDOW_MS = 24 * 60 * 60 * 1000;

export const ROUTE_REPLAY_SYNTHETIC_TEXT = "[Execute routed user request]";

function statusPriority(status: DispatchPipeline["status"]): number {
  switch (status) {
    case "waiting_user":
      return 0;
    case "blocked":
      return 1;
    case "active":
      return 2;
    case "queued":
      return 3;
    case "done":
      return 4;
    case "archived":
      return 5;
  }
}

function compactDirLabel(pipeline: DispatchPipeline): string {
  const dir = pipeline.worktreePath || pipeline.projectPath || pipeline.repoRoot;
  if (!dir) {
    return "unset";
  }
  const base = path.basename(dir) || dir;
  return pipeline.worktreePath ? `${base} (worktree)` : base;
}

/**
 * Build the compact dynamic `[Long Chat Pipeline Context]` injected into `contextPrefix`
 * on every user turn (works for both new and pre-existing Long Chat sessions without touching AGENTS.md).
 */
export function buildPipelineContextPrefix(params: {
  pipelines: readonly DispatchPipeline[];
  tasks: readonly DispatchTask[];
  pinnedPipelineId?: string;
  nowMs?: number;
}): string {
  const now = params.nowMs ?? Date.now();
  const taskById = new Map(params.tasks.map((t) => [t.taskId, t]));
  const pinned = params.pinnedPipelineId
    ? params.pipelines.find((p) => p.pipelineId === params.pinnedPipelineId)
    : undefined;

  const visible = params.pipelines
    .filter((p) => {
      if (p.status === "archived") {
        return false;
      }
      if (p.status === "done" && now - p.lastActivityAt > RECENT_DONE_WINDOW_MS) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const diff = statusPriority(a.status) - statusPriority(b.status);
      return diff !== 0 ? diff : b.lastActivityAt - a.lastActivityAt;
    })
    .slice(0, MAX_SNAPSHOT_PIPELINES);

  const lines: string[] = [
    "[Long Chat Pipeline Context]",
    "Protocol: NEVER wait or poll for workers (wait_task is removed). Immediately after create_pipeline/dispatch_task/send_task/request_pipeline_route, write a brief status line and END YOUR TURN so the user can keep typing; PipelineWatcher wakes you automatically on worker events. Prefer send_task to activeWorkerId over spawning blank workers. Mark pipelines done promptly when finished.",
    pinned
      ? `[Pinned Pipeline: ${pinned.pipelineId}] ("${pinned.title}") — User pinned this pipeline. Act on it directly and do NOT call request_pipeline_route.`
      : "Pinned pipeline: none (auto-route enabled; if ambiguous across pipelines, call request_pipeline_route and end turn without dispatching)."
  ];

  if (visible.length === 0) {
    lines.push("Active pipelines: none (create_pipeline directly for a new task).");
  } else {
    lines.push("Active pipelines:");
    for (const p of visible) {
      const worker = p.activeWorkerId ? taskById.get(p.activeWorkerId) : undefined;
      const workerText = worker
        ? `${worker.taskId}(${worker.provider || "worker"},${worker.status})`
        : "none";
      const summary = p.summary ? ` | summary="${p.summary.slice(0, 80)}"` : "";
      const row = `- ${p.pipelineId} | "${p.title}" | status=${p.status} | dir=${compactDirLabel(p)} | activeWorker=${workerText}${summary}`;
      if (lines.join("\n").length + row.length + 1 > CONTEXT_PREFIX_MAX_CHARS) {
        lines.push(`- (+more pipelines; call list_pipelines)`);
        break;
      }
      lines.push(row);
    }
  }

  const joined = lines.join("\n");
  return joined.length > CONTEXT_PREFIX_MAX_CHARS
    ? `${joined.slice(0, CONTEXT_PREFIX_MAX_CHARS - 1).trimEnd()}…`
    : joined;
}

export function buildRouteDecisionReplayPrefix(params: {
  decision: Extract<DispatchPendingDecision, { kind: "route" }>;
  action: "select_pipeline" | "new_pipeline";
  targetPipeline?: DispatchPipeline;
  activeWorker?: DispatchTask;
}): string {
  const { decision, action, targetPipeline, activeWorker } = params;
  if (action === "select_pipeline" && targetPipeline) {
    const workerInfo = activeWorker
      ? `${activeWorker.taskId} (${activeWorker.provider || "worker"}, ${activeWorker.status})`
      : "none";
    return [
      "[User Selected Pipeline]",
      `Target pipeline: ${targetPipeline.pipelineId} ("${targetPipeline.title}"), dir=${compactDirLabel(targetPipeline)}, activeWorker=${workerInfo}`,
      `Original user message: ${decision.originalText}`,
      "Instruction: Routing is finalized by the user. Do NOT call request_pipeline_route again for this message. Act on this pipeline directly (prefer send_task to activeWorker when resuming/following up)."
    ].join("\n");
  }
  return [
    "[User Selected New Pipeline]",
    `Original user message: ${decision.originalText}`,
    "Instruction: Routing is finalized by the user. Do NOT call request_pipeline_route again for this message. Call create_pipeline for this new task and dispatch its worker."
  ].join("\n");
}

export function findLatestRealUserMessage(
  messages: readonly AcpChatMessage[]
): { id: string; text: string } | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role === "user" && msg.messageKind !== "pipeline_event") {
      return { id: msg.id, text: msg.text };
    }
  }
  return undefined;
}

export function collectDeliveredWakeupIds(messages: readonly AcpChatMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const msg of messages) {
    if (Array.isArray(msg.wakeupEventIds)) {
      for (const id of msg.wakeupEventIds) {
        if (typeof id === "string" && id) {
          ids.add(id);
        }
      }
    }
  }
  return ids;
}
