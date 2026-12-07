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
  type HerdrAcpTerminalMeta,
  type SessionRuntimeStatus,
  type StatusSummaryCounts,
  compareRuntimeStatePriority,
  extractHerdrAcpTerminalMeta,
  herdrAcpTerminalToRuntimeStatus,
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
  // Memoized per change tick: getActiveEntries()/getSummary()/getProjectHighestState() are
  // each called several times per render (status bar, tree, sidebar, project headers).
  private activeEntriesCache: ActiveSessionEntry[] | undefined;
  private summaryCache: StatusSummaryCounts | undefined;
  private projectStateCache: Map<string, ActiveSessionRuntimeState> | undefined;

  constructor(private readonly options: SessionStatusServiceOptions) {
    this.disposables.push(
      options.herdrTracker.onDidChange(() => this.scheduleEmit()),
      options.acpTracker.onDidChange(() => this.scheduleEmit())
    );
  }

  invalidateCaches(): void {
    this.activeEntriesCache = undefined;
    this.summaryCache = undefined;
    this.projectStateCache = undefined;
  }

  private scheduleEmit(): void {
    if (this.disposed) {
      return;
    }
    this.invalidateCaches();
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.invalidateCaches();
      if (!this.disposed) {
        this.onDidChangeEmitter.fire();
      }
    }, 50);
  }

  resolve(session: AgentSession): SessionRuntimeStatus | undefined {
    if (session.provider === "chat") {
      return this.resolveAcpRecord(session.id);
    }
    if (!this.options.isHerdrEnabled()) {
      return undefined;
    }
    const tracker = this.options.herdrTracker;
    const match = tracker.resolve(session) ?? tracker.unlinkedTerminal(session);
    if (!match) {
      return undefined;
    }
    const terminal = tracker.getTerminalByAddress(match.address);
    return herdrMatchToRuntimeStatus(match, terminal);
  }

  resolveAcpRecord(chatId: string): SessionRuntimeStatus | undefined {
    const fromPanel = this.options.acpTracker.resolveByChatId(chatId);
    if (fromPanel) {
      return fromPanel;
    }
    return this.resolveHerdrHostedAcpStatus(chatId);
  }

  private findLiveHerdrAcpTerminal(chatId: string): HcTerminal | undefined {
    if (!this.options.isHerdrEnabled() || !this.options.herdrTracker.isDaemonAvailable()) {
      return undefined;
    }
    return this.options.herdrTracker
      .getTerminals()
      .find((t) => t.state === "live" && extractHerdrAcpTerminalMeta(t)?.chatId === chatId);
  }

  private resolveHerdrHostedAcpStatus(chatId: string): SessionRuntimeStatus | undefined {
    const term = this.findLiveHerdrAcpTerminal(chatId);
    if (!term) {
      return undefined;
    }
    const meta = extractHerdrAcpTerminalMeta(term);
    return herdrAcpTerminalToRuntimeStatus(term, chatId, meta?.acpSessionId);
  }

  getActiveEntries(): ActiveSessionEntry[] {
    if (this.activeEntriesCache) {
      return this.activeEntriesCache;
    }
    const entries: ActiveSessionEntry[] = [];

    // 1. Live ACP panels
    const acpEntries = this.options.acpTracker.getActiveEntries();
    entries.push(...acpEntries);
    const openAcpChatIds = new Set<string>();
    for (const entry of acpEntries) {
      if (entry.status.sourceMeta.source === "acp") {
        openAcpChatIds.add(entry.status.sourceMeta.chatId);
      }
    }

    // 2. Live Herdr terminals (including background Herdr-hosted ACP sessions)
    if (this.options.isHerdrEnabled() && this.options.herdrTracker.isDaemonAvailable()) {
      for (const term of this.options.herdrTracker.getTerminals()) {
        if (term.state !== "live") {
          continue;
        }
        const acpMeta = extractHerdrAcpTerminalMeta(term);
        if (acpMeta) {
          if (openAcpChatIds.has(acpMeta.chatId)) {
            continue;
          }
          entries.push(this.buildHerdrHostedAcpActiveEntry(term, acpMeta));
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

    this.activeEntriesCache = entries;
    return entries;
  }

  getSummary(): StatusSummaryCounts {
    if (!this.summaryCache) {
      this.summaryCache = summarizeActiveEntries(this.getActiveEntries());
    }
    return this.summaryCache;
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
    // One normalized dir -> highest state index over the memoized entries, instead of
    // normalizing every entry path once per project per render.
    if (!this.projectStateCache) {
      const index = new Map<string, ActiveSessionRuntimeState>();
      for (const entry of this.getActiveEntries()) {
        const normalized = normalizeDirPath(entry.projectPath);
        if (!normalized) {
          continue;
        }
        const prev = index.get(normalized);
        index.set(
          normalized,
          prev ? (highestRuntimeState([prev, entry.status.state]) ?? prev) : entry.status.state
        );
      }
      this.projectStateCache = index;
    }
    const index = this.projectStateCache;
    const states: ActiveSessionRuntimeState[] = [];
    for (const target of targets) {
      const state = index.get(target);
      if (state) {
        states.push(state);
      }
    }
    return highestRuntimeState(states);
  }

  private buildHerdrHostedAcpActiveEntry(term: HcTerminal, meta: HerdrAcpTerminalMeta): ActiveSessionEntry {
    const cwd = meta.cwd || term.foreground?.cwd || term.cwd || term.labels?.workspace || undefined;
    const provider = meta.provider || "chat";
    const catalogTitle = this.options.sessionTitleResolver?.("chat", meta.chatId);
    const title =
      catalogTitle ||
      term.status?.title?.trim() ||
      cleanTerminalTitle(term.title) ||
      (cwd ? path.basename(cwd) : meta.chatId);

    return {
      key: `acp:herdr:${meta.chatId}`,
      source: "acp",
      provider,
      sessionId: meta.chatId,
      title,
      projectPath: cwd,
      status: herdrAcpTerminalToRuntimeStatus(term, meta.chatId, meta.acpSessionId)
    };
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
