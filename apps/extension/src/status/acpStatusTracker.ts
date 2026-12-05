import {
  type ActiveSessionEntry,
  type ActiveSessionRuntimeState,
  type SessionRuntimeProgress,
  type SessionRuntimeStatus
} from "./types";

export interface AcpTrackedPanelMeta {
  chatId: string;
  title: string;
  provider: string;
  projectPath: string;
  acpSessionId?: string;
  panelVisible: boolean;
}

interface AcpTrackedPanelState {
  chatId: string;
  title: string;
  provider: string;
  projectPath: string;
  acpSessionId?: string;
  panelVisible: boolean;
  state: ActiveSessionRuntimeState;
  phase?: string;
  detail?: string;
  progress?: SessionRuntimeProgress;
  stopReason?: string;
  updatedAt: number;
  prePermissionPhase?: string;
  prePermissionDetail?: string;
}

function progressEquals(a?: SessionRuntimeProgress, b?: SessionRuntimeProgress): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  if ("percent" in a && "percent" in b) {
    return a.percent === b.percent;
  }
  if ("completed" in a && "completed" in b) {
    return a.completed === b.completed && a.total === b.total;
  }
  return false;
}

export class AcpStatusTracker {
  private readonly panels = new Map<string, AcpTrackedPanelState>();
  private readonly acpSessionToChatId = new Map<string, string>();
  private readonly listeners = new Set<() => void>();

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      }
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  registerPanel(meta: AcpTrackedPanelMeta): void {
    const existing = this.panels.get(meta.chatId);
    const next: AcpTrackedPanelState = {
      chatId: meta.chatId,
      title: meta.title,
      provider: meta.provider,
      projectPath: meta.projectPath,
      acpSessionId: meta.acpSessionId,
      panelVisible: meta.panelVisible,
      state: existing?.state ?? "idle",
      phase: existing?.phase ?? "ready",
      detail: existing?.detail,
      progress: existing?.progress,
      stopReason: existing?.stopReason,
      updatedAt: Date.now()
    };
    this.panels.set(meta.chatId, next);
    if (meta.acpSessionId) {
      this.acpSessionToChatId.set(meta.acpSessionId, meta.chatId);
    }
    this.emit();
  }

  updatePanelMeta(
    chatId: string,
    patch: Partial<Pick<AcpTrackedPanelMeta, "title" | "projectPath" | "provider">>
  ): void {
    const entry = this.panels.get(chatId);
    if (!entry) {
      return;
    }
    let changed = false;
    if (patch.title !== undefined && patch.title !== entry.title) {
      entry.title = patch.title;
      changed = true;
    }
    if (patch.projectPath !== undefined && patch.projectPath !== entry.projectPath) {
      entry.projectPath = patch.projectPath;
      changed = true;
    }
    if (patch.provider !== undefined && patch.provider !== entry.provider) {
      entry.provider = patch.provider;
      changed = true;
    }
    if (changed) {
      this.emit();
    }
  }

  bindAcpSession(chatId: string, acpSessionId: string): void {
    const entry = this.panels.get(chatId);
    if (!entry) {
      return;
    }
    if (entry.acpSessionId && entry.acpSessionId !== acpSessionId) {
      if (this.acpSessionToChatId.get(entry.acpSessionId) === chatId) {
        this.acpSessionToChatId.delete(entry.acpSessionId);
      }
    }
    entry.acpSessionId = acpSessionId;
    this.acpSessionToChatId.set(acpSessionId, chatId);
  }

  unregisterPanel(chatId: string): void {
    const entry = this.panels.get(chatId);
    if (!entry) {
      return;
    }
    if (entry.acpSessionId && this.acpSessionToChatId.get(entry.acpSessionId) === chatId) {
      this.acpSessionToChatId.delete(entry.acpSessionId);
    }
    this.panels.delete(chatId);
    this.emit();
  }

  setPanelActive(chatId: string, active: boolean): void {
    const entry = this.panels.get(chatId);
    if (!entry) {
      return;
    }
    const visibilityChanged = entry.panelVisible !== active;
    entry.panelVisible = active;
    if (active && entry.state === "done") {
      entry.state = "idle";
      entry.phase = "ready";
      entry.detail = undefined;
      entry.updatedAt = Date.now();
      this.emit();
      return;
    }
    if (visibilityChanged) {
      // Visibility alone doesn't change badge state unless clearing unread done.
    }
  }

  setConnecting(chatId: string): void {
    this.transition(chatId, {
      state: "working",
      phase: "connecting",
      detail: undefined,
      progress: undefined,
      stopReason: undefined
    });
  }

  setReady(chatId: string): void {
    this.transition(chatId, {
      state: "idle",
      phase: "ready",
      detail: undefined,
      progress: undefined,
      stopReason: undefined
    });
  }

  setTurnStarted(chatId: string): void {
    this.transition(chatId, {
      state: "working",
      phase: "thinking",
      detail: undefined,
      progress: undefined,
      stopReason: undefined
    });
  }

  setTurnActivity(
    chatId: string,
    patch: {
      phase?: string;
      detail?: string;
      progress?: SessionRuntimeProgress;
    }
  ): void {
    const entry = this.panels.get(chatId);
    if (!entry || entry.state !== "working") {
      return;
    }
    const nextPhase = patch.phase ?? entry.phase;
    const nextDetail = patch.detail !== undefined ? patch.detail : entry.detail;
    const nextProgress = patch.progress !== undefined ? patch.progress : entry.progress;
    if (
      nextPhase === entry.phase &&
      nextDetail === entry.detail &&
      progressEquals(nextProgress, entry.progress)
    ) {
      return;
    }
    entry.phase = nextPhase;
    entry.detail = nextDetail;
    entry.progress = nextProgress;
    entry.updatedAt = Date.now();
    this.emit();
  }

  setTurnCompleted(chatId: string, stopReason?: string): void {
    const entry = this.panels.get(chatId);
    if (!entry) {
      return;
    }
    if (stopReason === "cancelled") {
      this.transition(chatId, {
        state: "idle",
        phase: "cancelled",
        detail: undefined,
        progress: undefined,
        stopReason
      });
      return;
    }
    if (
      stopReason === "refusal" ||
      stopReason === "max_tokens" ||
      stopReason === "max_turn_requests"
    ) {
      this.transition(chatId, {
        state: "error",
        phase: "error",
        detail: stopReason,
        progress: undefined,
        stopReason
      });
      return;
    }
    if (entry.panelVisible) {
      this.transition(chatId, {
        state: "idle",
        phase: "ready",
        detail: undefined,
        progress: undefined,
        stopReason: stopReason ?? "end_turn"
      });
    } else {
      this.transition(chatId, {
        state: "done",
        phase: "done",
        detail: undefined,
        progress: undefined,
        stopReason: stopReason ?? "end_turn"
      });
    }
  }

  setError(chatId: string, detail?: string): void {
    this.transition(chatId, {
      state: "error",
      phase: "error",
      detail: detail?.trim() || undefined,
      progress: undefined
    });
  }

  markPermissionPending(acpSessionId: string, toolTitle?: string): void {
    const chatId = this.acpSessionToChatId.get(acpSessionId);
    if (!chatId) {
      return;
    }
    const entry = this.panels.get(chatId);
    if (!entry) {
      return;
    }
    if (entry.state !== "needs_input") {
      entry.prePermissionPhase = entry.phase;
      entry.prePermissionDetail = entry.detail;
    }
    entry.state = "needs_input";
    entry.phase = "permission";
    entry.detail = toolTitle?.trim() || undefined;
    entry.updatedAt = Date.now();
    this.emit();
  }

  clearPermissionPending(acpSessionId: string): void {
    const chatId = this.acpSessionToChatId.get(acpSessionId);
    if (!chatId) {
      return;
    }
    const entry = this.panels.get(chatId);
    if (!entry || entry.state !== "needs_input") {
      return;
    }
    entry.state = "working";
    entry.phase = entry.prePermissionPhase ?? "tool";
    entry.detail = entry.prePermissionDetail;
    entry.prePermissionPhase = undefined;
    entry.prePermissionDetail = undefined;
    entry.updatedAt = Date.now();
    this.emit();
  }

  resolveByChatId(chatId: string): SessionRuntimeStatus | undefined {
    const entry = this.panels.get(chatId);
    if (!entry) {
      return undefined;
    }
    return this.toRuntimeStatus(entry);
  }

  getActiveEntries(): ActiveSessionEntry[] {
    const result: ActiveSessionEntry[] = [];
    for (const entry of this.panels.values()) {
      result.push({
        key: `acp:${entry.chatId}`,
        source: "acp",
        provider: entry.provider,
        sessionId: entry.chatId,
        title: entry.title,
        projectPath: entry.projectPath,
        status: this.toRuntimeStatus(entry)
      });
    }
    return result;
  }

  dispose(): void {
    this.panels.clear();
    this.acpSessionToChatId.clear();
    this.listeners.clear();
  }

  private transition(
    chatId: string,
    patch: {
      state: ActiveSessionRuntimeState;
      phase?: string;
      detail?: string;
      progress?: SessionRuntimeProgress;
      stopReason?: string;
    }
  ): void {
    const entry = this.panels.get(chatId);
    if (!entry) {
      return;
    }
    const unchanged =
      entry.state === patch.state &&
      entry.phase === patch.phase &&
      entry.detail === patch.detail &&
      entry.stopReason === patch.stopReason &&
      progressEquals(entry.progress, patch.progress);
    if (unchanged) {
      return;
    }
    entry.state = patch.state;
    entry.phase = patch.phase;
    entry.detail = patch.detail;
    entry.progress = patch.progress;
    entry.stopReason = patch.stopReason;
    entry.prePermissionPhase = undefined;
    entry.prePermissionDetail = undefined;
    entry.updatedAt = Date.now();
    this.emit();
  }

  private toRuntimeStatus(
    entry: AcpTrackedPanelState
  ): SessionRuntimeStatus & { state: ActiveSessionRuntimeState } {
    return {
      source: "acp",
      state: entry.state,
      phase: entry.phase,
      detail: entry.detail,
      progress: entry.progress,
      updatedAt: entry.updatedAt,
      sourceMeta: {
        source: "acp",
        chatId: entry.chatId,
        acpSessionId: entry.acpSessionId,
        panelVisible: entry.panelVisible,
        stopReason: entry.stopReason
      }
    };
  }
}

let activeAcpStatusTracker: AcpStatusTracker | undefined;

export function setActiveAcpStatusTracker(tracker: AcpStatusTracker | undefined): void {
  activeAcpStatusTracker = tracker;
}

export function getActiveAcpStatusTracker(): AcpStatusTracker | undefined {
  return activeAcpStatusTracker;
}
