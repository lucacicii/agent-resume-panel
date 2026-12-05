import * as path from "node:path";
import * as vscode from "vscode";
import type { HerdrSessionTracker } from "../herdr/herdrSessionTracker";
import {
  cleanTerminalTitle,
  detectTerminalProvider,
  extractSessionIdFromTerminal,
  normalizeDirPath
} from "../herdr/matcher";
import type { HcTerminal } from "../herdr/types";
import type { AgentSession } from "../history/types";
import { AcpStatusTracker } from "./acpStatusTracker";
import {
  type ActiveSessionEntry,
  type ActiveSessionRuntimeState,
  type SessionRuntimeStatus,
  type StatusSummaryCounts,
  compareRuntimeStatePriority,
  herdrMatchToRuntimeStatus,
  highestRuntimeState,
  mapHerdrAgentState,
  normalizeHerdrProgress,
  summarizeActiveEntries
} from "./types";

export interface SessionStatusServiceOptions {
  herdrTracker: HerdrSessionTracker;
  acpTracker: AcpStatusTracker;
  isHerdrEnabled: () => boolean;
  sessionTitleResolver?: (provider: string, sessionId: string) => string | undefined;
}

export class SessionStatusService implements vscode.Disposable {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  private readonly disposables: Array<{ dispose(): void }> = [];
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly options: SessionStatusServiceOptions) {
    this.disposables.push(
      options.herdrTracker.onDidChange(() => this.scheduleEmit()),
      options.acpTracker.onDidChange(() => this.scheduleEmit())
    );
  }

  private scheduleEmit(): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      if (!this.disposed) {
        this.onDidChangeEmitter.fire();
      }
    }, 50);
  }

  resolve(session: AgentSession): SessionRuntimeStatus | undefined {
    if (session.provider === "chat") {
      return this.options.acpTracker.resolveByChatId(session.id);
    }
    if (!this.options.isHerdrEnabled()) {
      return undefined;
    }
    const tracker = this.options.herdrTracker;
    const match = tracker.resolve(session) ?? tracker.unlinkedTerminal(session);
    if (!match) {
      return undefined;
    }
    const terminal = match.address
      ? tracker.getTerminals().find((t) => t.address === match.address)
      : undefined;
    return herdrMatchToRuntimeStatus(match, terminal);
  }

  resolveAcpRecord(chatId: string): SessionRuntimeStatus | undefined {
    return this.options.acpTracker.resolveByChatId(chatId);
  }

  getActiveEntries(): ActiveSessionEntry[] {
    const entries: ActiveSessionEntry[] = [];

    // 1. Live ACP panels
    entries.push(...this.options.acpTracker.getActiveEntries());

    // 2. Live Herdr terminals
    if (this.options.isHerdrEnabled() && this.options.herdrTracker.isDaemonAvailable()) {
      for (const term of this.options.herdrTracker.getTerminals()) {
        if (term.state !== "live") {
          continue;
        }
        const entry = this.buildHerdrActiveEntry(term);
        if (entry) {
          entries.push(entry);
        }
      }
    }

    entries.sort((a, b) => {
      const prio = compareRuntimeStatePriority(a.status.state, b.status.state);
      if (prio !== 0) {
        return prio;
      }
      return b.status.updatedAt - a.status.updatedAt;
    });

    return entries;
  }

  getSummary(): StatusSummaryCounts {
    return summarizeActiveEntries(this.getActiveEntries());
  }

  getProjectHighestState(
    projectPath: string,
    candidatePaths?: string[]
  ): ActiveSessionRuntimeState | undefined {
    const targets = new Set(
      [projectPath, ...(candidatePaths ?? [])]
        .map((p) => normalizeDirPath(p))
        .filter(Boolean)
    );
    if (targets.size === 0) {
      return undefined;
    }
    const states: ActiveSessionRuntimeState[] = [];
    for (const entry of this.getActiveEntries()) {
      const normalized = normalizeDirPath(entry.projectPath);
      if (normalized && targets.has(normalized)) {
        states.push(entry.status.state);
      }
    }
    return highestRuntimeState(states);
  }

  private buildHerdrActiveEntry(term: HcTerminal): ActiveSessionEntry | undefined {
    const tracker = this.options.herdrTracker;
    const provider = detectTerminalProvider(term);
    const extracted = extractSessionIdFromTerminal(term);
    const runningId = provider ? tracker.runningSessionOf(term, provider) : undefined;
    const sessionId = runningId ?? extracted?.id;
    const resolvedProvider = provider ?? extracted?.provider ?? "terminal";

    // Only include terminals that look like agent terminals or have explicit agent status/label.
    if (!provider && !extracted && !term.status?.state) {
      return undefined;
    }

    const cwd = term.foreground?.cwd || term.cwd || term.labels?.workspace || undefined;
    const spaceId = term.labels?.["herdr.space"];
    const spaceName =
      (spaceId ? tracker.getSpaceName(spaceId) : undefined) ||
      term.labels?.where?.split(" / ")[0]?.trim() ||
      undefined;

    const catalogTitle =
      sessionId && resolvedProvider
        ? this.options.sessionTitleResolver?.(resolvedProvider, sessionId)
        : undefined;
    const title =
      catalogTitle ||
      term.status?.title?.trim() ||
      cleanTerminalTitle(term.title) ||
      term.name ||
      (cwd ? path.basename(cwd) : term.address);

    const state = mapHerdrAgentState(term.status?.state);
    return {
      key: `herdr:${term.address}`,
      source: "herdr",
      provider: resolvedProvider,
      sessionId,
      title,
      projectPath: cwd,
      status: {
        source: "herdr",
        state,
        phase: term.status?.state ?? "idle",
        detail: term.status?.msg?.trim() || undefined,
        progress: normalizeHerdrProgress(term.status?.progress),
        updatedAt: term.status_ms ?? term.created_ms ?? Date.now(),
        sourceMeta: {
          source: "herdr",
          kind: "live",
          address: term.address,
          spaceId,
          spaceName
        }
      }
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
    this.onDidChangeEmitter.dispose();
  }
}
