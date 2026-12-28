import * as vscode from "vscode";
import {
  claimSessionAutoRename,
  listBackgroundAutoRenameCandidates,
  markSessionAutoRenameDone,
  markSessionAutoRenameFailed
} from "@agent-resume/core/extension";
import { panelHomeFromConfig } from "../acp/config";
import { renameSessionIfUnsetWithCatalog } from "../catalog/rename";
import type { HcTerminal } from "../herdr/types";
import { AgentSession } from "../history";
import { loadSessionPreview } from "../history/preview";
import { loadRenameHomes } from "../history/rename/homes";
import { isLlmConfigured } from "./config";
import { suggestSessionTitle } from "./sessionAssist";

const BACKGROUND_AUTO_RENAME_IDLE_MINUTES_DEFAULT = 10;
/** Sessions inactive longer than this are history, not freshly settled work; never renamed. */
const BACKGROUND_AUTO_RENAME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BACKGROUND_AUTO_RENAME_MIN_MESSAGES = 2;
const BACKGROUND_AUTO_RENAME_SCAN_LIMIT = 50;
const BACKGROUND_AUTO_RENAME_RESCAN_DELAY_MS = 1000;
const HERDR_IDLE_DEBOUNCE_MS = 1500;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const ACTIVE_HERDR_STATES = new Set(["working", "blocked"]);
const IDLE_HERDR_STATES = new Set(["done", "idle"]);

export interface BackgroundAutoRenameDeps {
  context: vscode.ExtensionContext;
  /** Re-syncs the catalog; the refresh ends with scheduleScan(). */
  refreshCatalog: () => void;
  onSessionRenamed: () => void;
}

function sessionKey(session: Pick<AgentSession, "provider" | "id">): string {
  return `${session.provider}:${session.id}`;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Coordinates silent, deduplicated background session auto-renaming. A session is
 * renamed once it has been inactive for `llm.autoRenameIdleMinutes` (default 10).
 * Scans run after catalog refreshes and when tracked Herdr terminals settle from
 * working/blocked into done/idle; a timer re-syncs the catalog when the most recent
 * unnamed session reaches the inactivity threshold.
 */
export class BackgroundAutoRenameController implements vscode.Disposable {
  private readonly lastTerminalStates = new Map<string, string>();
  private readonly inFlight = new Set<string>();
  private herdrIdleTimer: ReturnType<typeof setTimeout> | undefined;
  private idleThresholdTimer: ReturnType<typeof setTimeout> | undefined;
  private draining = false;
  private rescanRequested = false;
  private dbPath: string | undefined;
  private disposed = false;

  constructor(private readonly deps: BackgroundAutoRenameDeps) {
    deps.context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("agentResume.llm") && this.dbPath) {
          this.scheduleScan(this.dbPath);
        }
      })
    );
  }

  isEnabled(): boolean {
    return vscode.workspace
      .getConfiguration("agentResume")
      .get<boolean>("llm.autoRenameBackground", false);
  }

  /** Inactivity required before renaming, in milliseconds. */
  private getIdleMs(): number {
    const minutes = vscode.workspace
      .getConfiguration("agentResume")
      .get<number>("llm.autoRenameIdleMinutes", BACKGROUND_AUTO_RENAME_IDLE_MINUTES_DEFAULT);
    if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) {
      return BACKGROUND_AUTO_RENAME_IDLE_MINUTES_DEFAULT * 60 * 1000;
    }
    return minutes * 60 * 1000;
  }

  scheduleScan(dbPath: string): void {
    if (this.disposed || !dbPath) {
      return;
    }
    this.dbPath = dbPath;
    if (!this.isEnabled()) {
      this.scheduleIdleThreshold(undefined);
      return;
    }
    if (this.draining) {
      this.rescanRequested = true;
      return;
    }
    void this.runDrainLoop(dbPath);
  }

  onHerdrTerminalsChanged(terminals: HcTerminal[]): void {
    if (this.disposed) {
      return;
    }

    const activeAddresses = new Set<string>();
    let becameIdle = false;

    for (const term of terminals) {
      activeAddresses.add(term.address);
      const nextState = term.status?.state ?? "";
      const prevState = this.lastTerminalStates.get(term.address) ?? "";
      if (ACTIVE_HERDR_STATES.has(prevState) && IDLE_HERDR_STATES.has(nextState)) {
        becameIdle = true;
      }
      this.lastTerminalStates.set(term.address, nextState);
    }

    for (const addr of this.lastTerminalStates.keys()) {
      if (!activeAddresses.has(addr)) {
        this.lastTerminalStates.delete(addr);
      }
    }

    if (becameIdle && this.isEnabled()) {
      this.scheduleHerdrIdleRefresh();
    }
  }

  private scheduleHerdrIdleRefresh(): void {
    if (this.herdrIdleTimer) {
      clearTimeout(this.herdrIdleTimer);
    }
    this.herdrIdleTimer = setTimeout(() => {
      this.herdrIdleTimer = undefined;
      if (!this.disposed && this.isEnabled()) {
        this.deps.refreshCatalog();
      }
    }, HERDR_IDLE_DEBOUNCE_MS);
  }

  private scheduleIdleThreshold(delayMs: number | undefined): void {
    if (this.idleThresholdTimer) {
      clearTimeout(this.idleThresholdTimer);
      this.idleThresholdTimer = undefined;
    }
    // A non-positive delay belongs to a session this scan already evaluated; re-arming
    // it would loop.
    if (delayMs === undefined || delayMs <= 0 || this.disposed) {
      return;
    }
    this.idleThresholdTimer = setTimeout(() => {
      this.idleThresholdTimer = undefined;
      if (!this.disposed && this.isEnabled()) {
        this.deps.refreshCatalog();
      }
    }, Math.min(delayMs, MAX_TIMER_DELAY_MS));
  }

  private async runDrainLoop(initialDbPath: string): Promise<void> {
    this.draining = true;
    let nextDbPath: string | undefined = initialDbPath;
    try {
      while (nextDbPath && !this.disposed && this.isEnabled()) {
        this.rescanRequested = false;
        await this.drainOnce(nextDbPath);
        nextDbPath = this.rescanRequested && this.dbPath ? this.dbPath : undefined;
      }
    } finally {
      this.draining = false;
      this.rescanRequested = false;
    }
  }

  private async drainOnce(dbPath: string): Promise<void> {
    if (!(await isLlmConfigured(this.deps.context))) {
      return;
    }

    const idleMs = this.getIdleMs();
    const nowMs = Date.now();
    const query = { maxAgeMs: BACKGROUND_AUTO_RENAME_MAX_AGE_MS, nowMs };
    const candidates = await listBackgroundAutoRenameCandidates(dbPath, {
      ...query,
      idleMs,
      limit: BACKGROUND_AUTO_RENAME_SCAN_LIMIT
    });

    let claimed = false;
    for (const session of candidates) {
      if (this.disposed || !this.isEnabled()) {
        return;
      }
      claimed = (await this.processCandidate(dbPath, session)) || claimed;
    }

    // A full page means eligible sessions may remain; continue only when this page made
    // progress so a page of too-short sessions cannot spin.
    if (claimed && candidates.length >= BACKGROUND_AUTO_RENAME_SCAN_LIMIT) {
      this.scheduleIdleThreshold(BACKGROUND_AUTO_RENAME_RESCAN_DELAY_MS);
      return;
    }

    if (candidates.length > 0) {
      // Newest first: once the first candidate is past the threshold, so is everything after it.
      return;
    }
    const [pending] = await listBackgroundAutoRenameCandidates(dbPath, {
      ...query,
      idleMs: 0,
      limit: 1
    });
    if (!pending) {
      this.scheduleIdleThreshold(undefined);
      return;
    }
    this.scheduleIdleThreshold(pending.updatedAt + idleMs - nowMs);
  }

  /** Returns true when this call claimed the session (attempted a rename). */
  private async processCandidate(dbPath: string, session: AgentSession): Promise<boolean> {
    const key = sessionKey(session);
    if (this.inFlight.has(key)) {
      return false;
    }

    this.inFlight.add(key);
    try {
      // Transcript is the real message gate: catalog message_count is NULL for most
      // providers. Checked before claiming so too-short sessions stay eligible as they grow.
      const homes = loadRenameHomes();
      const preview = await loadSessionPreview(session, homes, {
        panelHome: panelHomeFromConfig(),
        dbPath
      });
      if (preview.messages.length < BACKGROUND_AUTO_RENAME_MIN_MESSAGES) {
        return false;
      }

      const claimed = await claimSessionAutoRename(dbPath, session.provider, session.id);
      if (!claimed || this.disposed || !this.isEnabled()) {
        return claimed;
      }

      const newTitle = await suggestSessionTitle(this.deps.context, session, preview.messages);
      if (!newTitle) {
        throw new Error("LLM returned an empty title.");
      }

      const renamed = await renameSessionIfUnsetWithCatalog(session, newTitle);
      await markSessionAutoRenameDone(dbPath, session.provider, session.id);
      if (renamed && !this.disposed) {
        this.deps.onSessionRenamed();
      }
      return true;
    } catch (error) {
      const message = formatError(error);
      console.warn(`[agent-resume-panel] Background auto-rename failed for ${key}:`, message);
      await markSessionAutoRenameFailed(dbPath, session.provider, session.id, message).catch(() => undefined);
      return true;
    } finally {
      this.inFlight.delete(key);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.rescanRequested = false;
    this.dbPath = undefined;
    if (this.herdrIdleTimer) {
      clearTimeout(this.herdrIdleTimer);
      this.herdrIdleTimer = undefined;
    }
    if (this.idleThresholdTimer) {
      clearTimeout(this.idleThresholdTimer);
      this.idleThresholdTimer = undefined;
    }
    this.lastTerminalStates.clear();
    this.inFlight.clear();
  }
}
