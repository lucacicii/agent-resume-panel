import * as path from "node:path";
import * as vscode from "vscode";
import type { AgentSession } from "../history/types";
import { HcClient, type HcEventStream } from "./hcClient";
import { ensureHerdrDaemonRunning, findHcBinary } from "./hcDaemon";
import { HerdrAppClient } from "./herdrApp";
import {
  detectTerminalProvider,
  extractSessionIdFromTerminal,
  herdrSessionKey,
  herdrSessionLabel,
  matchSessionToHerdr,
  normalizeDirPath
} from "./matcher";
import { createRunningSessionLookup, type RunningSessionLookup } from "./runningSession";
import type {
  HcAppDoc,
  HcAppSpace,
  HcTerminal,
  HerdrRecordedSession,
  HerdrSessionMatch
} from "./types";

const HERDR_SESSIONS_STATE_KEY = "agentResume.herdrSessions.v1";
const HERDR_BRIDGE_EXTENSION_IDS = ["lucacicii.herdr-core-bridge", "lucacicii.herdr-bridge"];

export interface HerdrBridgeSpace {
  id: string;
  name: string;
  folder: string;
  terminals: HcTerminal[];
}

export interface HerdrBridgeApi {
  readonly version: 1;
  readonly supportsTerminalLocation?: true;
  isConnected(): boolean;
  getTerminals(): HcTerminal[];
  getSpaces(): HerdrBridgeSpace[];
  readonly onDidChange: vscode.Event<void>;
  openTerminal(
    address: string,
    mode?: "native" | "webview",
    options?: { location?: "panel" | "editorBeside" }
  ): Promise<void>;
  runAndOpen(params: {
    cwd?: string;
    line?: string;
    name?: string;
    labels?: Record<string, string>;
    spaceId?: string;
    location?: "panel" | "editorBeside";
  }): Promise<{ address: string; spaceId?: string }>;
  sendTextToActive(text: string): Promise<boolean>;
  prefillTerminal?(address: string, text: string): Promise<boolean>;
  renameSpace(spaceId: string, name: string): Promise<void>;
  refresh(): Promise<void>;
}

export class HerdrSessionTracker implements vscode.Disposable {
  readonly client: HcClient;
  readonly herdrApp = new HerdrAppClient();

  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  private terminals: HcTerminal[] = [];
  private terminalsByAddress = new Map<string, HcTerminal>();
  private spaces: HcAppSpace[] = [];
  private spaceNames = new Map<string, string>();
  private recorded = new Map<string, HerdrRecordedSession>();
  private daemonAvailable = false;
  private eventStream: HcEventStream | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  private bridgeSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private bridgeApi: HerdrBridgeApi | undefined;
  private bridgeSub: vscode.Disposable | undefined;
  private readonly adoptingLabels = new Set<string>();
  private readonly attemptedAdoptions = new Set<string>();
  /** Per-snapshot match results; cleared whenever the terminal snapshot changes. */
  private readonly resolveCache = new Map<string, HerdrSessionMatch | undefined>();
  private readonly unlinkedCache = new Map<string, HerdrSessionMatch | undefined>();
  private ensureReadyPromise:
    | Promise<{ available: boolean; started: boolean; hcInstalled: boolean; error?: string }>
    | undefined;
  private autoStartDaemon: boolean;
  private disposed = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    socketPath = "",
    private running: RunningSessionLookup = createRunningSessionLookup({}),
    autoStartDaemon = true
  ) {
    this.client = new HcClient(socketPath);
    this.autoStartDaemon = autoStartDaemon;
    this.loadRecordedSessions();
  }

  setRunningSessionLookup(running: RunningSessionLookup): void {
    this.running = running;
    this.resolveCache.clear();
  }

  private loadRecordedSessions(): void {
    const saved =
      this.context.globalState.get<Record<string, HerdrRecordedSession>>(HERDR_SESSIONS_STATE_KEY);
    if (!saved || typeof saved !== "object") {
      return;
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value && value.provider && value.id) {
        this.recorded.set(key, value);
      }
    }
  }

  private async saveRecordedSessions(): Promise<void> {
    const obj: Record<string, HerdrRecordedSession> = {};
    for (const [key, val] of this.recorded) {
      obj[key] = val;
    }
    await this.context.globalState.update(HERDR_SESSIONS_STATE_KEY, obj);
  }

  isDaemonAvailable(): boolean {
    return this.daemonAvailable;
  }

  isHerdrCliInstalled(): boolean {
    return Boolean(findHcBinary());
  }

  setAutoStartDaemon(enabled: boolean): void {
    this.autoStartDaemon = enabled;
  }

  getTerminals(): HcTerminal[] {
    return this.terminals;
  }

  getTerminalByAddress(address: string | undefined): HcTerminal | undefined {
    if (!address) {
      return undefined;
    }
    return this.terminalsByAddress.get(address);
  }

  /** Replaces the terminal snapshot and drops per-snapshot match caches. */
  private setTerminals(next: HcTerminal[]): void {
    this.terminals = next;
    this.terminalsByAddress = new Map(next.map((term) => [term.address, term]));
    this.resolveCache.clear();
    this.unlinkedCache.clear();
  }

  getBridgeApi(): HerdrBridgeApi | undefined {
    return this.bridgeApi;
  }

  private enabled = true;

  setEnabled(enabled: boolean): void {
    if (this.disposed || this.enabled === enabled) {
      return;
    }
    this.enabled = enabled;
    if (!enabled) {
      this.bridgeSub?.dispose();
      this.bridgeSub = undefined;
      this.bridgeApi = undefined;
      this.stopEventLoop();
      this.daemonAvailable = false;
      this.setTerminals([]);
      this.lastStateFingerprint = "";
      this.onDidChangeEmitter.fire();
      return;
    }
    void this.initialize();
  }

  setSocketPath(socketPath: string): void {
    this.client.setSocketPath(socketPath);
    if (!this.enabled) {
      return;
    }
    if (this.bridgeApi) {
      void this.syncFromBridge();
      return;
    }
    this.stopEventLoop();
    void this.refresh().then(() => {
      if (!this.disposed && this.enabled) {
        this.startEventLoop();
      }
    });
  }

  async initialize(): Promise<void> {
    if (!this.enabled || this.disposed) {
      return;
    }
    if (await this.tryAttachBridge()) {
      if (this.daemonAvailable || !this.autoStartDaemon) {
        return;
      }
    }
    if (this.autoStartDaemon && !this.bridgeApi) {
      await ensureHerdrDaemonRunning(this.client);
    }
    await this.refresh();
    if (!this.disposed && this.enabled && !this.bridgeApi) {
      this.startEventLoop();
    }
  }

  async reattachBridge(): Promise<boolean> {
    if (this.disposed || !this.enabled || this.bridgeApi) {
      return Boolean(this.bridgeApi);
    }
    const attached = await this.tryAttachBridge();
    if (attached) {
      this.stopEventLoop();
    }
    return attached;
  }

  async ensureDaemonReady(
    options: { forceStart?: boolean } = {}
  ): Promise<{ available: boolean; started: boolean; hcInstalled: boolean; error?: string }> {
    const hcInstalled = this.isHerdrCliInstalled();
    if (!this.enabled || this.disposed) {
      return { available: false, started: false, hcInstalled };
    }
    if (this.daemonAvailable) {
      return { available: true, started: false, hcInstalled };
    }
    if (this.ensureReadyPromise) {
      return this.ensureReadyPromise;
    }

    const run = async (): Promise<{
      available: boolean;
      started: boolean;
      hcInstalled: boolean;
      error?: string;
    }> => {
      if (this.bridgeApi) {
        await this.syncFromBridge();
        if (this.daemonAvailable) {
          return { available: true, started: false, hcInstalled: this.isHerdrCliInstalled() };
        }
      }

      const shouldStart = Boolean(options.forceStart || this.autoStartDaemon);
      let started = false;
      let error: string | undefined;
      let installedNow = this.isHerdrCliInstalled();

      if (shouldStart) {
        const res = await ensureHerdrDaemonRunning(this.client);
        started = res.started;
        installedNow = res.hcInstalled;
        error = res.error;
      }

      await this.refresh();
      if (!this.disposed && this.enabled && !this.bridgeApi && !this.eventStream) {
        this.startEventLoop();
      }
      return {
        available: this.daemonAvailable,
        started,
        hcInstalled: installedNow,
        error
      };
    };

    const promise = run().finally(() => {
      if (this.ensureReadyPromise === promise) {
        this.ensureReadyPromise = undefined;
      }
    });
    this.ensureReadyPromise = promise;
    return promise;
  }

  private async tryAttachBridge(): Promise<boolean> {
    for (const id of HERDR_BRIDGE_EXTENSION_IDS) {
      const ext = vscode.extensions.getExtension<HerdrBridgeApi>(id);
      if (!ext) {
        continue;
      }
      try {
        const api = ext.isActive ? ext.exports : await ext.activate();
        if (api && api.version === 1) {
          this.bridgeApi = api;
          this.bridgeSub?.dispose();
          this.bridgeSub = api.onDidChange(() => {
            this.scheduleBridgeSync();
          });
          await this.syncFromBridge();
          return true;
        }
      } catch {
        // fallback to built-in socket client
      }
    }
    return false;
  }

  /** Bridge change events can burst; coalesce them like socket event bursts. */
  private scheduleBridgeSync(delayMs = 150): void {
    if (this.disposed || this.bridgeSyncTimer) {
      return;
    }
    this.bridgeSyncTimer = setTimeout(() => {
      this.bridgeSyncTimer = undefined;
      void this.syncFromBridge();
    }, delayMs);
  }

  private async syncFromBridge(): Promise<void> {
    if (this.disposed || !this.enabled || !this.bridgeApi) {
      return;
    }
    const connected = this.bridgeApi.isConnected();
    const terminals = this.bridgeApi.getTerminals();
    const bridgeSpaces = this.bridgeApi.getSpaces();
    await this.running.warm?.(terminals);
    if (this.disposed || !this.enabled || !this.bridgeApi) {
      return;
    }
    this.daemonAvailable = connected;
    this.setTerminals(terminals);
    this.spaces = bridgeSpaces.map((sp) => ({
      id: sp.id,
      name: sp.name,
      folder: sp.folder
    }));
    const nextNames = new Map<string, string>();
    for (const sp of bridgeSpaces) {
      if (sp.id && sp.name) {
        nextNames.set(sp.id, sp.name);
      }
    }
    this.spaceNames = nextNames;
    await this.recordMatchedFromTerminals();
    await this.adoptRunningSessions();
    if (this.disposed || !this.enabled) {
      return;
    }
    this.resolveCache.clear();
    this.unlinkedCache.clear();
    this.fireIfStateChanged();
  }

  getSpaceByFolder(folder: string): HcAppSpace | undefined {
    const target = normalizeDirPath(folder);
    if (!target) {
      return undefined;
    }
    return this.spaces.find((sp) => !sp.machine && normalizeDirPath(sp.folder) === target);
  }

  getSpaceNameForFolder(folder: string): string | undefined {
    const sp = this.getSpaceByFolder(folder);
    if (!sp?.id) {
      return undefined;
    }
    const name = this.spaceNames.get(sp.id) ?? sp.name?.trim();
    if (!name) {
      return undefined;
    }
    const base = path.basename(normalizeDirPath(folder));
    return name !== base ? name : undefined;
  }

  getSpaceName(spaceId?: string): string | undefined {
    if (!spaceId) {
      return undefined;
    }
    return this.spaceNames.get(spaceId);
  }

  resolve(session: AgentSession): HerdrSessionMatch | undefined {
    // Called once per session per tree/webview render; memoize per terminal snapshot so
    // matchSessionToHerdr (O(T log T) sort + per-term resolution) runs once, not S times.
    const key = herdrSessionKey(session.provider, session.id);
    if (this.resolveCache.has(key)) {
      return this.resolveCache.get(key);
    }
    const match = matchSessionToHerdr(
      session,
      this.terminals,
      this.spaceNames,
      this.recorded,
      (term, provider) => this.running.resolve(term, provider)
    );
    this.resolveCache.set(key, match);
    return match;
  }

  /** Session a live terminal runs now, when the provider exposes per-TTY session records. */
  runningSessionOf(term: HcTerminal, provider: string): string | undefined {
    return this.running.resolve(term, provider);
  }

  /**
   * The other session this terminal demonstrably runs, or undefined when it runs `session`,
   * runs something unresolvable, or runs a different agent entirely.
   *
   * Cross-provider check matters: a tty that once hosted omp still has an omp record after the
   * user starts agy in it, and comparing that stale record would reject a valid link.
   */
  runsOtherSession(
    term: HcTerminal,
    session: Pick<AgentSession, "provider" | "id">
  ): string | undefined {
    if (detectTerminalProvider(term) !== session.provider) {
      return undefined;
    }
    const running = this.running.resolve(term, session.provider);
    return running && running !== session.id ? running : undefined;
  }

  /**
   * Terminals whose `alma.session` label names this session, live or finished.
   *
   * Finished ones matter for unlink: `recordMatchedFromTerminals` re-records any labelled
   * terminal, so leaving a finished terminal's label in place resurrects the badge.
   */
  labeledTerminals(session: Pick<AgentSession, "provider" | "id">): HcTerminal[] {
    return this.terminals.filter((term) => {
      const extracted = extractSessionIdFromTerminal(term);
      return (
        extracted?.id === session.id &&
        (extracted.provider ?? session.provider) === session.provider
      );
    });
  }

  /**
   * A live terminal in the session's project that nothing can attribute.
   *
   * Deliberately not part of {@link resolve}: every other caller reads a match as "this session
   * lives in that terminal" (reveal, auto-resume, unlink). Only the tree badge wants to say
   * "there is an unattributed terminal here".
   */
  unlinkedTerminal(session: AgentSession): HerdrSessionMatch | undefined {
    if (!this.daemonAvailable) {
      return undefined;
    }
    const cacheKey = herdrSessionKey(session.provider, session.id);
    if (this.unlinkedCache.has(cacheKey)) {
      return this.unlinkedCache.get(cacheKey);
    }
    const dirs = new Set(
      [session.projectPath, session.nativeProjectPath].map((p) => normalizeDirPath(p)).filter(Boolean)
    );
    let match: HerdrSessionMatch | undefined;
    if (dirs.size > 0) {
      for (const term of this.terminals) {
        if (term.state !== "live" || extractSessionIdFromTerminal(term)) {
          continue;
        }
        const provider = detectTerminalProvider(term);
        if (provider !== session.provider) {
          continue;
        }
        if (this.running.resolve(term, provider) !== undefined) {
          continue;
        }
        const termDirs = [
          normalizeDirPath(term.foreground?.cwd),
          normalizeDirPath(term.cwd),
          normalizeDirPath(term.labels?.workspace)
        ].filter(Boolean);
        if (!termDirs.some((d) => dirs.has(d))) {
          continue;
        }
        const spaceId = term.labels?.["herdr.space"];
        match = {
          kind: "unlinked",
          address: term.address,
          spaceId,
          spaceName: spaceId ? this.spaceNames.get(spaceId) : undefined,
          agentState: term.status?.state,
          statusMsg: term.status?.msg,
          statusMs: term.status_ms ?? term.created_ms
        };
        break;
      }
    }
    this.unlinkedCache.set(cacheKey, match);
    return match;
  }

  async markLaunchedInHerdr(
    session: Pick<AgentSession, "provider" | "id">,
    meta: { address?: string; spaceId?: string; spaceName?: string }
  ): Promise<void> {
    const key = herdrSessionKey(session.provider, session.id);
    const spaceName = meta.spaceName ?? (meta.spaceId ? this.spaceNames.get(meta.spaceId) : undefined);
    this.recorded.set(key, {
      provider: session.provider,
      id: session.id,
      lastAddress: meta.address,
      spaceId: meta.spaceId,
      spaceName,
      updatedAt: Date.now()
    });
    this.resolveCache.delete(key);
    await this.saveRecordedSessions();
    this.onDidChangeEmitter.fire();
  }

  async forgetSession(session: Pick<AgentSession, "provider" | "id">): Promise<void> {
    const key = herdrSessionKey(session.provider, session.id);
    if (!this.recorded.delete(key)) {
      return;
    }
    this.resolveCache.delete(key);
    await this.saveRecordedSessions();
    this.onDidChangeEmitter.fire();
  }

  async refresh(): Promise<void> {
    if (this.disposed || !this.enabled) {
      return;
    }
    if (this.bridgeApi) {
      await this.bridgeApi.refresh();
      await this.syncFromBridge();
      return;
    }
    try {
      // A failed terminal.list dial (daemon down) rejects immediately; no separate
      // server.status probe socket is needed.
      const [list, doc] = await Promise.all([
        this.client.listTerminals(true),
        this.client.docGet<HcAppDoc>("herdr-app").catch(() => undefined)
      ]);
      if (this.disposed || !this.enabled) {
        return;
      }
      const nextTerminals = list.terminals ?? [];
      await this.running.warm?.(nextTerminals);
      if (this.disposed || !this.enabled) {
        return;
      }
      this.daemonAvailable = true;
      this.setTerminals(nextTerminals);
      this.updateSpaces(doc);
      await this.recordMatchedFromTerminals();
      await this.adoptRunningSessions();
      if (this.disposed || !this.enabled) {
        return;
      }
      this.resolveCache.clear();
      this.unlinkedCache.clear();
    } catch {
      if (this.disposed || !this.enabled) {
        return;
      }
      this.daemonAvailable = false;
      this.setTerminals([]);
    }
    this.fireIfStateChanged();
  }

  /** Compact projection of everything consumers derive UI state from. */
  private stateFingerprint(): string {
    const terminals = this.terminals.map((term) => {
      const provider = detectTerminalProvider(term);
      const runningSessionId = provider ? this.running.resolve(term, provider) ?? "" : "";
      return [
        term.address,
        term.state,
        term.status?.state ?? "",
        term.status?.msg ?? "",
        term.status?.title ?? "",
        term.status?.progress ?? null,
        term.status_ms ?? 0,
        term.title ?? "",
        term.name ?? "",
        term.cwd ?? "",
        term.foreground?.pid ?? 0,
        term.foreground?.cwd ?? "",
        term.labels ?? {},
        runningSessionId
      ];
    });
    const spaces = this.spaces.map((sp) => [sp.id, sp.name, sp.folder]);
    return JSON.stringify([this.daemonAvailable, terminals, spaces, [...this.spaceNames.entries()]]);
  }

  /** Fires onDidChange only when the terminal/space snapshot actually changed. */
  private fireIfStateChanged(): void {
    const next = this.stateFingerprint();
    if (next === this.lastStateFingerprint) {
      return;
    }
    this.lastStateFingerprint = next;
    this.onDidChangeEmitter.fire();
  }

  private lastStateFingerprint = "";

  /**
   * Rewrites a stale `alma.session` label to the session its terminal actually runs.
   *
   * A TUI started with `/new` keeps the old label in the same PTY, so the label starts naming
   * a session that ended. The per-TTY record of the running provider is authoritative, and the
   * cwd must match so a recycled tty cannot steal an unrelated label.
   *
   * Each terminal/session pair is attempted once. Something else on this machine re-asserts the
   * old label within a second (observed: a foreign write reverts the label ~1 s after ours, and
   * leaves unrelated labels alone), so retrying on every refresh would ping-pong with it at
   * event rate. A lost race costs nothing: `resolve` reads the tty record, not the label.
   */
  private async adoptRunningSessions(): Promise<void> {
    if (!this.daemonAvailable) {
      return;
    }
    for (const term of this.terminals) {
      if (term.state !== "live" || this.adoptingLabels.has(term.address)) {
        continue;
      }
      const labelId = extractSessionIdFromTerminal(term)?.id;
      if (!labelId) {
        continue;
      }
      const provider = detectTerminalProvider(term);
      if (!provider) {
        continue;
      }
      const record = this.running.record(term, provider);
      if (!record || record.sessionId === labelId) {
        continue;
      }
      const attemptKey = `${term.address}|${record.sessionId}`;
      if (this.attemptedAdoptions.has(attemptKey)) {
        continue;
      }
      const termCwd = normalizeDirPath(
        term.foreground?.cwd || term.cwd || term.labels?.workspace
      );
      if (!termCwd || normalizeDirPath(record.cwd) !== termCwd) {
        continue;
      }
      this.attemptedAdoptions.add(attemptKey);
      this.adoptingLabels.add(term.address);
      try {
        await this.client.setLabels(term.address, {
          "alma.session": herdrSessionLabel(provider, record.sessionId),
          "alma.session.unlinked": ""
        });
        await this.markLaunchedInHerdr(
          { provider, id: record.sessionId },
          { address: term.address, spaceId: term.labels?.["herdr.space"] }
        );
      } catch {
        // hc unreachable or the terminal vanished
      } finally {
        this.adoptingLabels.delete(term.address);
      }
    }
  }

  private updateSpaces(doc?: HcAppDoc): void {
    const nextSpaces = Array.isArray(doc?.spaces) ? doc.spaces : [];
    const nextNames = new Map<string, string>();
    for (const sp of nextSpaces) {
      if (!sp.id) {
        continue;
      }
      const explicit = sp.name?.trim();
      const base = sp.folder ? path.basename(sp.folder) : "";
      nextNames.set(sp.id, explicit || base || sp.id);
    }
    this.spaces = nextSpaces;
    this.spaceNames = nextNames;
  }

  private async recordMatchedFromTerminals(): Promise<void> {
    let dirty = false;
    for (const term of this.terminals) {
      const extracted = extractSessionIdFromTerminal(term);
      if (!extracted?.provider || !extracted.id) {
        continue;
      }
      const key = herdrSessionKey(extracted.provider, extracted.id);
      const spaceId = term.labels?.["herdr.space"];
      const spaceName =
        (spaceId ? this.spaceNames.get(spaceId) : undefined) ||
        term.labels?.where?.split(" / ")[0]?.trim() ||
        undefined;
      const existing = this.recorded.get(key);
      if (
        !existing ||
        existing.lastAddress !== term.address ||
        (spaceId && existing.spaceId !== spaceId)
      ) {
        this.recorded.set(key, {
          provider: extracted.provider,
          id: extracted.id,
          lastAddress: term.address,
          spaceId: spaceId ?? existing?.spaceId,
          spaceName: spaceName ?? existing?.spaceName,
          updatedAt: term.status_ms ?? term.created_ms ?? Date.now()
        });
        dirty = true;
      }
    }
    if (dirty) {
      await this.saveRecordedSessions();
    }
  }

  private scheduleRefresh(delayMs = 150): void {
    if (this.disposed) {
      return;
    }
    if (this.refreshDebounceTimer) {
      clearTimeout(this.refreshDebounceTimer);
    }
    this.refreshDebounceTimer = setTimeout(() => {
      this.refreshDebounceTimer = undefined;
      void this.refresh();
    }, delayMs);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.disposed || this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.startEventLoop();
    }, delayMs);
  }

  private stopEventLoop(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.eventStream) {
      this.eventStream.removeAllListeners();
      this.eventStream.close();
      this.eventStream = undefined;
    }
  }

  private startEventLoop(): void {
    if (this.disposed || this.eventStream) {
      return;
    }
    void this.connectEvents();
  }

  private async connectEvents(): Promise<void> {
    if (this.disposed) {
      return;
    }
    try {
      const stream = await this.client.subscribeEvents();
      if (this.disposed) {
        stream.close();
        return;
      }
      this.eventStream = stream;
      this.daemonAvailable = true;

      stream.on("event", () => {
        this.scheduleRefresh(150);
      });

      stream.on("close", () => {
        if (this.eventStream === stream) {
          this.eventStream = undefined;
        }
        if (!this.disposed) {
          this.daemonAvailable = false;
          this.fireIfStateChanged();
          this.scheduleReconnect(2000);
        }
      });

      await this.refresh();
    } catch {
      if (!this.disposed) {
        this.daemonAvailable = false;
        this.scheduleReconnect(5000);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.bridgeSub?.dispose();
    this.bridgeSub = undefined;
    if (this.refreshDebounceTimer) {
      clearTimeout(this.refreshDebounceTimer);
    }
    if (this.bridgeSyncTimer) {
      clearTimeout(this.bridgeSyncTimer);
    }
    this.stopEventLoop();
    this.onDidChangeEmitter.dispose();
  }
}
