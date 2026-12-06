import type { HcTerminal, HerdrAgentState, HerdrSessionMatch } from "../herdr/types";

export type SessionStatusSource = "herdr" | "acp";

export type SessionRuntimeState =
  | "needs_input"
  | "error"
  | "working"
  | "done"
  | "idle"
  | "inactive";

export type ActiveSessionRuntimeState = Exclude<SessionRuntimeState, "inactive">;

export type SessionRuntimeProgress =
  | { completed: number; total: number }
  | { percent: number };

export type SessionRuntimeSourceMeta =
  | {
      source: "herdr";
      kind: "live" | "finished" | "recorded" | "unlinked";
      address?: string;
      spaceId?: string;
      spaceName?: string;
    }
  | {
      source: "acp";
      chatId: string;
      acpSessionId?: string;
      panelVisible: boolean;
      stopReason?: string;
    };

export interface SessionRuntimeStatus {
  source: SessionStatusSource;
  state: SessionRuntimeState;
  phase?: string;
  detail?: string;
  progress?: SessionRuntimeProgress;
  updatedAt: number;
  sourceMeta: SessionRuntimeSourceMeta;
}

export interface ActiveSessionEntry {
  key: string;
  source: SessionStatusSource;
  provider: string;
  sessionId?: string;
  title: string;
  projectPath?: string;
  status: SessionRuntimeStatus & { state: ActiveSessionRuntimeState };
}

export interface StatusSummaryCounts {
  needsInput: number;
  error: number;
  working: number;
  done: number;
  idle: number;
  totalActive: number;
  attentionCount: number;
}

export const STATUS_PRIORITY: Record<SessionRuntimeState, number> = {
  needs_input: 5,
  error: 4,
  working: 3,
  done: 2,
  idle: 1,
  inactive: 0
};

export function isActiveRuntimeState(state: SessionRuntimeState): state is ActiveSessionRuntimeState {
  return state !== "inactive";
}

export function isAttentionRuntimeState(state: SessionRuntimeState): boolean {
  return state === "needs_input" || state === "error";
}

export function compareRuntimeStatePriority(a: SessionRuntimeState, b: SessionRuntimeState): number {
  return STATUS_PRIORITY[b] - STATUS_PRIORITY[a];
}

export function highestRuntimeState(
  states: Iterable<SessionRuntimeState>
): ActiveSessionRuntimeState | undefined {
  let best: ActiveSessionRuntimeState | undefined;
  for (const state of states) {
    if (!isActiveRuntimeState(state)) {
      continue;
    }
    if (!best || STATUS_PRIORITY[state] > STATUS_PRIORITY[best]) {
      best = state;
    }
  }
  return best;
}

export function mapHerdrAgentState(agentState?: HerdrAgentState): ActiveSessionRuntimeState {
  switch (agentState) {
    case "blocked":
      return "needs_input";
    case "error":
      return "error";
    case "working":
      return "working";
    case "done":
      return "done";
    case "idle":
    default:
      return "idle";
  }
}

export function herdrAcpTerminalToRuntimeStatus(
  terminal: Pick<HcTerminal, "status" | "status_ms" | "created_ms" | "labels">,
  chatId: string
): SessionRuntimeStatus & { state: ActiveSessionRuntimeState } {
  const state = mapHerdrAgentState(terminal.status?.state);
  return {
    source: "acp",
    state,
    phase: terminal.status?.state ?? "idle",
    detail: terminal.status?.msg?.trim() || undefined,
    progress: normalizeHerdrProgress(terminal.status?.progress),
    updatedAt: terminal.status_ms ?? terminal.created_ms ?? Date.now(),
    sourceMeta: {
      source: "acp",
      chatId,
      acpSessionId: terminal.labels?.["arp.acp.session_id"] || undefined,
      panelVisible: false
    }
  };
}

export function normalizeHerdrProgress(raw?: number): SessionRuntimeProgress | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return undefined;
  }
  const percent = raw <= 1 ? Math.round(raw * 100) : Math.round(Math.min(100, raw));
  return { percent };
}

export function herdrMatchToRuntimeStatus(
  match: HerdrSessionMatch,
  terminal?: HcTerminal
): SessionRuntimeStatus {
  const state: SessionRuntimeState =
    match.kind === "live" ? mapHerdrAgentState(match.agentState) : "inactive";
  const progress =
    match.kind === "live" ? normalizeHerdrProgress(terminal?.status?.progress) : undefined;
  const detail = match.statusMsg?.trim() || terminal?.status?.msg?.trim() || undefined;
  return {
    source: "herdr",
    state,
    phase: match.kind === "live" ? match.agentState : match.kind,
    detail,
    progress,
    updatedAt: match.statusMs ?? terminal?.status_ms ?? terminal?.created_ms ?? Date.now(),
    sourceMeta: {
      source: "herdr",
      kind: match.kind,
      address: match.address,
      spaceId: match.spaceId,
      spaceName: match.spaceName
    }
  };
}

export function summarizeActiveEntries(entries: readonly ActiveSessionEntry[]): StatusSummaryCounts {
  let needsInput = 0;
  let error = 0;
  let working = 0;
  let done = 0;
  let idle = 0;

  for (const entry of entries) {
    switch (entry.status.state) {
      case "needs_input":
        needsInput += 1;
        break;
      case "error":
        error += 1;
        break;
      case "working":
        working += 1;
        break;
      case "done":
        done += 1;
        break;
      case "idle":
        idle += 1;
        break;
    }
  }

  return {
    needsInput,
    error,
    working,
    done,
    idle,
    totalActive: needsInput + error + working + done + idle,
    attentionCount: needsInput + error
  };
}

export function formatProgressText(progress?: SessionRuntimeProgress): string | undefined {
  if (!progress) {
    return undefined;
  }
  if ("percent" in progress) {
    return `${progress.percent}%`;
  }
  if (progress.total > 0) {
    return `${progress.completed}/${progress.total}`;
  }
  return undefined;
}
