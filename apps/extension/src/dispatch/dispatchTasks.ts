import {
  DISPATCH_LABEL_CHAT,
  DISPATCH_LABEL_MODE,
  DISPATCH_LABEL_OUTPUT,
  DISPATCH_LABEL_PIPELINE,
  DISPATCH_LABEL_PROJECT,
  DISPATCH_LABEL_PROVIDER,
  DISPATCH_LABEL_STAGE,
  DISPATCH_LABEL_TASK,
  type DispatchTask,
  type DispatchTaskStatus,
  type DispatchTaskStopReason,
  type DispatchWorkerMode
} from "@agent-resume/core/extension";
import type { HcTerminal } from "../herdr/types";

export const DISPATCH_SEND_INLINE_MAX_CHARS = 400;
export const DISPATCH_WAIT_IDLE_GRACE_MS = 4_000;

export type DispatchStatusSource = "exit" | "jsonl" | "osc" | "fallback";

export interface DispatchJsonlStatusDetail {
  status: DispatchTaskStatus;
  lastDecisionTs?: number;
}

const SHELL_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "csh",
  "tcsh",
  "ksh",
  "nu",
  "pwsh",
  "powershell",
  "cmd"
]);

/** Whether the Herdr terminal's current foreground process is a plain interactive shell. */
export function isForegroundShell(terminal: Pick<HcTerminal, "foreground"> | undefined): boolean {
  const rawName = terminal?.foreground?.name?.trim();
  if (!rawName) {
    return false;
  }
  const normalized = rawName
    .replace(/^-+/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
  return SHELL_NAMES.has(normalized);
}

/**
 * Pick the canonical Herdr terminal for `(chatId, taskId)`:
 * always prefer `state === "live"`, and within the same state prefer the newest `created_ms`.
 */
export function pickCanonicalTerminal(
  terminals: readonly HcTerminal[],
  chatId: string,
  taskId: string
): HcTerminal | undefined {
  let best: HcTerminal | undefined;
  for (const terminal of terminals) {
    if (
      terminal.labels?.[DISPATCH_LABEL_TASK] !== taskId ||
      terminal.labels?.[DISPATCH_LABEL_CHAT] !== chatId
    ) {
      continue;
    }
    if (!best) {
      best = terminal;
      continue;
    }
    const bestLive = best.state === "live";
    const curLive = terminal.state === "live";
    if (curLive && !bestLive) {
      best = terminal;
    } else if (curLive === bestLive && terminal.created_ms > best.created_ms) {
      best = terminal;
    }
  }
  return best;
}

/**
 * Build a deterministic transition eventKey strictly from the authoritative status source.
 * Never falls back to stale `status_ms` / `lastSentAt` via `Math.max` when `rawTs` is missing;
 * instead uses persisted `turn:seq` so repeated transitions under the same `lastSentAt` are never swallowed.
 */
export function buildDispatchEventKey(params: {
  taskId: string;
  address: string;
  nextStatus: DispatchTaskStatus;
  statusSource: DispatchStatusSource;
  terminal?: Pick<HcTerminal, "finished_ms" | "status_ms" | "turn">;
  finishedAt?: number;
  inferredDecisionTs?: number;
  transitionSeq: number;
}): string {
  const { taskId, address, nextStatus, statusSource, terminal, finishedAt, inferredDecisionTs, transitionSeq } = params;
  const rawTs =
    statusSource === "exit"
      ? (terminal?.finished_ms ?? finishedAt)
      : statusSource === "jsonl"
        ? inferredDecisionTs
        : statusSource === "osc"
          ? terminal?.status_ms
          : undefined;
  const eventStamp =
    typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0
      ? `${statusSource}:${rawTs}`
      : `turn:${terminal?.turn ?? 0}:seq:${transitionSeq}`;
  return `${taskId}:${address}:${nextStatus}:${eventStamp}`;
}

export function mapDispatchStatus(terminal: Pick<HcTerminal, "state" | "status">): DispatchTaskStatus {
  const raw = terminal.status?.state?.toLowerCase();
  if (raw === "blocked" || raw === "error" || raw === "done" || raw === "idle") {
    return raw;
  }
  // A finished terminal is never "working": the worker may exit without a final status event.
  if (terminal.state === "finished") {
    return "done";
  }
  if (raw === "working" || terminal.state === "live") {
    return "working";
  }
  return "unknown";
}

export function terminalToDispatchTask(terminal: HcTerminal): DispatchTask | undefined {
  const taskId = terminal.labels?.[DISPATCH_LABEL_TASK];
  if (!taskId) {
    return undefined;
  }
  const pipelineId = terminal.labels?.[DISPATCH_LABEL_PIPELINE]?.trim() || undefined;
  const stage = terminal.labels?.[DISPATCH_LABEL_STAGE]?.trim() || undefined;
  const rawMode = terminal.labels?.[DISPATCH_LABEL_MODE]?.trim().toLowerCase();
  const mode: DispatchWorkerMode | undefined =
    rawMode === "readonly" ? "readonly" : rawMode === "write" ? "write" : undefined;
  return {
    taskId,
    address: terminal.address,
    name: terminal.name,
    projectPath: terminal.labels[DISPATCH_LABEL_PROJECT] || terminal.cwd,
    provider: terminal.labels[DISPATCH_LABEL_PROVIDER] || "",
    status: mapDispatchStatus(terminal),
    rawState: terminal.status?.state ?? null,
    ...(terminal.status?.msg ? { message: terminal.status.msg } : {}),
    ...(typeof terminal.status?.progress === "number" ? { progress: terminal.status.progress } : {}),
    ...(terminal.status?.title ? { title: terminal.status.title } : {}),
    terminalState: terminal.state,
    createdAt: terminal.created_ms,
    ...(terminal.finished_ms ? { finishedAt: terminal.finished_ms } : {}),
    ...(typeof terminal.exit_code === "number" ? { exitCode: terminal.exit_code } : {}),
    ...(terminal.labels[DISPATCH_LABEL_OUTPUT] ? { outputFile: terminal.labels[DISPATCH_LABEL_OUTPUT] } : {}),
    ...(pipelineId ? { pipelineId } : {}),
    ...(stage ? { stage } : {}),
    ...(mode ? { mode } : {})
  };
}

export function collectDispatchTasks(terminals: HcTerminal[], chatId: string): DispatchTask[] {
  const taskIds = new Set<string>();
  for (const terminal of terminals) {
    if (terminal.labels?.[DISPATCH_LABEL_CHAT] !== chatId) {
      continue;
    }
    const taskId = terminal.labels?.[DISPATCH_LABEL_TASK];
    if (taskId) {
      taskIds.add(taskId);
    }
  }
  const tasks: DispatchTask[] = [];
  for (const taskId of taskIds) {
    const canonical = pickCanonicalTerminal(terminals, chatId, taskId);
    if (!canonical) {
      continue;
    }
    const task = terminalToDispatchTask(canonical);
    if (task) {
      tasks.push(task);
    }
  }
  return tasks.sort((a, b) => a.createdAt - b.createdAt);
}

/** Whether a worker terminal is confirmed non-live after a stop request. */
export function isTerminalSettledAfterKill(
  terminal: Pick<HcTerminal, "state"> | undefined
): boolean {
  return !terminal || terminal.state !== "live";
}

/**
 * Preserve an explicit manual/coordinator stop state once the terminal is no longer live,
 * preventing stale Herdr `status.state` values (e.g. `blocked`/`error`) from overwriting it.
 */
export function resolvePersistedStopOverride(
  existing: Pick<DispatchTask, "status" | "stopReason"> | undefined,
  terminal: Pick<HcTerminal, "state"> | undefined
): { status: "stopped"; stopReason?: DispatchTaskStopReason } | undefined {
  if (existing?.status !== "stopped" || !isTerminalSettledAfterKill(terminal)) {
    return undefined;
  }
  return {
    status: "stopped",
    ...(existing.stopReason ? { stopReason: existing.stopReason } : {})
  };
}

export function formatStoppedTaskMessage(stopReason?: DispatchTaskStopReason): string {
  return stopReason === "user" ? "Stopped by user." : "Stopped by coordinator.";
}

/** Whether a follow-up text should be handed off via a file instead of typed inline into an interactive TUI. */
export function needsFileHandoffForFollowUp(text: string): boolean {
  return /[\r\n]/.test(text) || text.length > DISPATCH_SEND_INLINE_MAX_CHARS;
}

/** Build a guaranteed single-line terminal instruction for send_task (no embedded CR/LF). */
export function formatFollowUpTerminalLine(text: string, filePath?: string): string {
  const singleLine = text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!filePath) {
    return singleLine;
  }
  const directive = singleLine
    ? singleLine.length > 200
      ? `${singleLine.slice(0, 199).trimEnd()}…`
      : singleLine
    : "Read and follow the instructions in the attached file.";
  if (directive.includes(filePath)) {
    return directive;
  }
  return `${directive} (Read full details in ${filePath})`;
}

/**
 * Determine whether `wait_task` should settle on the current terminal snapshot.
 * Guarded against stale `idle` immediately after `dispatch_task` / `send_task`
 * before the worker TUI transitions to `working`.
 */
export function isDispatchWaitSettled(
  terminal: Pick<HcTerminal, "state" | "status" | "status_ms">,
  lastSentAtMs?: number,
  nowMs = Date.now()
): boolean {
  if (terminal.state === "finished") {
    return true;
  }
  const status = mapDispatchStatus(terminal);
  if (status === "done" || status === "blocked" || status === "error") {
    return true;
  }
  if (status === "idle") {
    if (typeof lastSentAtMs === "number" && Number.isFinite(lastSentAtMs)) {
      const statusMs = typeof terminal.status_ms === "number" ? terminal.status_ms : 0;
      if (statusMs <= lastSentAtMs && nowMs - lastSentAtMs < DISPATCH_WAIT_IDLE_GRACE_MS) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function parseEntryTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function contentHasToolUseBlock(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some(
    (part) =>
      part &&
      typeof part === "object" &&
      ((part as { type?: unknown }).type === "toolCall" ||
        (part as { type?: unknown }).type === "tool_use" ||
        (part as { type?: unknown }).type === "function_call")
  );
}

/**
 * Infer a live worker's turn status and its decision timestamp from the tail of its native session JSONL
 * when the CLI agent does not report OSC 7501 status to Herdr (e.g. `omp`).
 *
 * Returns `{ status, lastDecisionTs? }` when a decisive turn event is found,
 * or `undefined` if no conclusion can be drawn (or if the last terminal turn predates `lastSentAtMs`).
 */
export function inferDispatchStatusDetailFromJsonlTail(
  tailContent: string,
  options?: { lastSentAtMs?: number }
): DispatchJsonlStatusDetail | undefined {
  if (!tailContent || !tailContent.trim()) {
    return undefined;
  }
  const lines = tailContent.split(/\r?\n/);
  let inferred: DispatchTaskStatus | undefined;
  let lastDecisionTs: number | undefined;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) {
      continue;
    }
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = typeof entry.type === "string" ? entry.type : "";
    const ts = parseEntryTimestampMs(entry.timestamp);

    // 1. OMP / Pi format: { type: "message", message: { role, stopReason, content } }
    if (type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as Record<string, unknown>;
      const role = typeof msg.role === "string" ? msg.role : "";
      const msgTs = parseEntryTimestampMs(msg.timestamp) ?? ts;
      if (role === "user" || role === "toolResult") {
        inferred = "working";
        lastDecisionTs = msgTs;
      } else if (role === "assistant") {
        const stopReason = String(msg.stopReason ?? entry.stopReason ?? "").toLowerCase();
        if (stopReason === "tooluse" || stopReason === "tool_use" || contentHasToolUseBlock(msg.content)) {
          inferred = "working";
          lastDecisionTs = msgTs;
        } else if (stopReason === "error" || stopReason === "aborted") {
          inferred = "error";
          lastDecisionTs = msgTs;
        } else if (stopReason === "stop" || stopReason === "end_turn" || stopReason === "length" || stopReason === "stop_sequence") {
          inferred = "done";
          lastDecisionTs = msgTs;
        }
      }
      continue;
    }

    if (type === "custom" && entry.customType === "tool_execution_start") {
      inferred = "working";
      lastDecisionTs = ts;
      continue;
    }

    // 2. Claude Code format: { type: "user" | "assistant", message: { stop_reason, content } }
    if (type === "user") {
      inferred = "working";
      lastDecisionTs = ts;
      continue;
    }
    if (type === "assistant" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as Record<string, unknown>;
      const stopReason = String(msg.stop_reason ?? msg.stopReason ?? "").toLowerCase();
      if (stopReason === "tool_use" || contentHasToolUseBlock(msg.content)) {
        inferred = "working";
        lastDecisionTs = ts;
      } else if (stopReason === "end_turn" || stopReason === "stop_sequence" || stopReason === "max_tokens") {
        inferred = "done";
        lastDecisionTs = ts;
      }
      continue;
    }

    // 3. Codex CLI format: { type: "event_msg", payload: { type: "task_complete" | "user_message" | ... } }
    if (type === "event_msg" && entry.payload && typeof entry.payload === "object") {
      const payloadType = String((entry.payload as Record<string, unknown>).type ?? "").toLowerCase();
      if (payloadType === "user_message" || payloadType === "agent_reasoning") {
        inferred = "working";
        lastDecisionTs = ts;
      } else if (payloadType === "task_complete") {
        inferred = "done";
        lastDecisionTs = ts;
      } else if (payloadType === "turn_aborted" || payloadType === "task_aborted") {
        inferred = "error";
        lastDecisionTs = ts;
      }
      continue;
    }
  }

  if (
    (inferred === "done" || inferred === "error") &&
    typeof options?.lastSentAtMs === "number" &&
    Number.isFinite(options.lastSentAtMs) &&
    typeof lastDecisionTs === "number" &&
    lastDecisionTs < options.lastSentAtMs - 1_000
  ) {
    return undefined;
  }

  return inferred ? { status: inferred, ...(lastDecisionTs !== undefined ? { lastDecisionTs } : {}) } : undefined;
}

export function inferDispatchStatusFromJsonlTail(
  tailContent: string,
  options?: { lastSentAtMs?: number }
): DispatchTaskStatus | undefined {
  return inferDispatchStatusDetailFromJsonlTail(tailContent, options)?.status;
}
