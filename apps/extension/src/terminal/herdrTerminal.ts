import { TextDecoder } from "node:util";
import * as vscode from "vscode";
import type { HcAttachStream } from "../herdr/hcClient";
import {
  maybeRecommendHerdrBridge,
  promptInstallHerdrCore,
  promptStartHerdrDaemon
} from "../herdr/herdrPrompts";
import type { HerdrSessionTracker } from "../herdr/herdrSessionTracker";
import type { HcTerminal } from "../herdr/types";
import { herdrSessionLabel } from "../herdr/matcher";
import {
  deriveSpaceNameFromFolder,
  isHerdrNameConflictError,
  resolveUniqueHerdrTerminalName
} from "../herdr/naming";
import type { AgentSession } from "../history";
import { insertTerminalText } from "./terminalInput";
import { repairOmpSessionBeforeResume } from "./ompSessionRepair";
import { t } from "../i18n";
import {
  getCurrentHerdrWindowState,
  onDidInputHerdrTerminalEmitter,
  refreshHerdrWindowState,
  registerHerdrWindowStateProvider
} from "./herdrWindowEvents";
import { buildResumeCommand } from "./commandBuilder";
import { openHerdrInGhostty } from "./ghosttyTerminal";
import {
  BracketedPasteTracker,
  classifyHerdrTabSnapshot,
  formatTerminalPaste,
  HERDR_EXIT_CHECK_TIMEOUT_MS,
  type HerdrTerminalHost,
  OutputBatcher,
  resolveHerdrMissingSnapshotClose,
  resolveHerdrRemoteCloseAction
} from "./herdrTerminalHost";
import {
  editorWebviewTerminalHost,
  HERDR_WEBVIEW_VIEW_TYPE,
  terminalPanelViewProvider
} from "./terminalPanelView";
import {
  resumeTerminalSetting,
  terminalLocation,
  terminalLocationSetting
} from "./terminalLocation";

export { HERDR_WEBVIEW_VIEW_TYPE };

type HerdrDisplayMode = "auto" | "vscode" | "webview" | "herdrApp" | "ghostty";

export type BuiltInHerdrHostKind = "native" | "webview";
export type BuiltInHerdrHostLocation = "panel" | "editorBeside";

export interface BuiltInHerdrOpenOptions {
  mode?: BuiltInHerdrHostKind;
  location?: BuiltInHerdrHostLocation;
  title?: string;
  preserveFocus?: boolean;
}

export type BuiltInHerdrOpenResult =
  | { status: "opened"; hostKind: BuiltInHerdrHostKind }
  | { status: "focused"; hostKind: BuiltInHerdrHostKind }
  | { status: "unhandled"; reason: string };

function herdrDisplayMode(): HerdrDisplayMode {
  const raw = vscode.workspace
    .getConfiguration("agentResume")
    .get<string>("herdrResumeDisplay", "auto");
  if (raw === "vscode" || raw === "webview" || raw === "herdrApp" || raw === "ghostty") {
    return raw;
  }
  return "auto";
}

function shouldUseGhosttyForHerdr(display: HerdrDisplayMode): boolean {
  return display === "ghostty" || (display === "auto" && resumeTerminalSetting() === "ghostty");
}

function wantsWebviewForHerdr(display: HerdrDisplayMode): boolean {
  return display === "webview" || (display === "auto" && resumeTerminalSetting() === "webview");
}

function shouldUseWebviewForHerdr(display: HerdrDisplayMode): boolean {
  return wantsWebviewForHerdr(display);
}

const PERSISTED_HERDR_TERMINALS_KEY = "agentResume.openHerdrTerminals.v1";

interface PersistedHerdrTerminal {
  address: string;
  title: string;
}

let activeTracker: HerdrSessionTracker | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
let workspaceState: vscode.Memento | undefined;
let isDisposing = false;
let nativeActiveTerminalListenerRegistered = false;
const attachedTerminals = new Map<string, vscode.Terminal>();
const attachedTerminalStreams = new Map<
  string,
  { stream: HcAttachStream; bracketedPaste: BracketedPasteTracker }
>();
const attachedTerminalMeta = new Map<string, string>();
const nativePendingPastes = new Map<string, string[]>();

const nativeHerdrHost: HerdrTerminalHost = {
  open(tracker, address, title) {
    openBuiltInHerdrPseudoterminal(tracker, address, title);
  },
  reveal(address) {
    const existing = attachedTerminals.get(address);
    if (!existing) {
      return false;
    }
    existing.show(false);
    return true;
  },
  has(address) {
    return attachedTerminals.has(address);
  },
  async sendInput(address, text, preserveFocus = false) {
    const attached = attachedTerminalStreams.get(address);
    const terminal = attachedTerminals.get(address);
    if (!text) {
      return false;
    }
    if (attached) {
      attached.stream.writeData(formatTerminalPaste(text, attached.bracketedPaste.enabled));
      terminal?.show(preserveFocus);
      return true;
    }
    if (terminal) {
      if (preserveFocus) {
        const queued = nativePendingPastes.get(address) ?? [];
        queued.push(text);
        nativePendingPastes.set(address, queued);
        return true;
      }
      return insertTerminalText(terminal, text);
    }
    return false;
  },
  disposeAll() {
    for (const terminal of attachedTerminals.values()) {
      terminal.dispose();
    }
    attachedTerminals.clear();
    attachedTerminalStreams.clear();
    attachedTerminalMeta.clear();
  }
};

registerHerdrWindowStateProvider(2, () => {
  const activeTerminal = vscode.window.activeTerminal;
  let active: string | undefined;
  if (activeTerminal) {
    for (const [address, terminal] of attachedTerminals) {
      if (terminal === activeTerminal) {
        active = address;
        break;
      }
    }
  }
  return { open: Array.from(attachedTerminals.keys()), active };
});

export function setHerdrSessionTracker(tracker: HerdrSessionTracker | undefined): void {
  activeTracker = tracker;
  editorWebviewTerminalHost.setTracker(tracker);
  terminalPanelViewProvider.setTracker(tracker);
}

export function setHerdrExtensionContext(context: vscode.ExtensionContext | undefined): void {
  extensionContext = context;
  editorWebviewTerminalHost.setExtensionContext(context);
  terminalPanelViewProvider.setExtensionContext(context);
  if (context && !nativeActiveTerminalListenerRegistered) {
    nativeActiveTerminalListenerRegistered = true;
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTerminal(() => refreshHerdrWindowState())
    );
  }
}

export function notifyHerdrUsed(tracker: HerdrSessionTracker | undefined = activeTracker): void {
  const display = herdrDisplayMode();
  if (shouldUseGhosttyForHerdr(display) || wantsWebviewForHerdr(display)) {
    return;
  }
  void maybeRecommendHerdrBridge(extensionContext, tracker);
}

export function setHerdrTerminalWorkspaceState(state: vscode.Memento | undefined): void {
  workspaceState = state;
  isDisposing = false;
  terminalPanelViewProvider.setWorkspaceState(state);
}

export function disposeBuiltInHerdrTerminals(): void {
  isDisposing = true;
  nativeHerdrHost.disposeAll();
  editorWebviewTerminalHost.disposeAll();
  terminalPanelViewProvider.disposeAll();
  refreshHerdrWindowState();
}

export async function restoreHerdrWebviewTerminalPanel(
  panel: vscode.WebviewPanel,
  state: unknown,
  options: { skipPersisted?: boolean } = {}
): Promise<void> {
  // Always keep restored panels alive even if herdr-core is transiently offline at startup;
  // EditorWebviewTerminalHost keeps tabs in detached state and auto-attaches once the daemon is online.
  editorWebviewTerminalHost.restorePanel(
    panel,
    state,
    activeTracker,
    (tracker, address, title) => () => {
      nativeHerdrHost.open(tracker, address, title);
    },
    options
  );
}

function persistAttachedTerminals(): void {
  if (!workspaceState || isDisposing) {
    return;
  }
  const items: PersistedHerdrTerminal[] = Array.from(attachedTerminalMeta.entries()).map(
    ([address, title]) => ({ address, title })
  );
  void workspaceState.update(PERSISTED_HERDR_TERMINALS_KEY, items);
}

export function getHerdrSessionTracker(): HerdrSessionTracker | undefined {
  return activeTracker;
}

export function shouldAutoResumeInHerdr(session: AgentSession): boolean {
  if (!activeTracker || !activeTracker.isDaemonAvailable()) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return false;
  }
  if (!config.get<boolean>("autoResumeHerdrSessions", true)) {
    return false;
  }
  return Boolean(activeTracker.resolve(session));
}

export function shouldStartNewSessionInHerdr(_projectPath?: string): boolean {
  if (!activeTracker || !activeTracker.isDaemonAvailable()) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return false;
  }
  const mode = config.get<string>("herdrNewSessionMode", "auto");
  return mode !== "never";
}

export async function ensureNewSessionInHerdr(_projectPath?: string): Promise<boolean> {
  if (!activeTracker) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return false;
  }
  const mode = config.get<string>("herdrNewSessionMode", "auto");
  if (mode === "never") {
    return false;
  }
  const ready = await activeTracker.ensureDaemonReady({ forceStart: mode === "always" });
  if (ready.available) {
    return true;
  }
  if (mode === "always") {
    if (!ready.hcInstalled) {
      void promptInstallHerdrCore(activeTracker);
    } else {
      void promptStartHerdrDaemon(activeTracker);
    }
  }
  return false;
}

export function shouldUseHerdrForHandoff(): boolean {
  if (!activeTracker || !activeTracker.isDaemonAvailable()) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  return config.get<boolean>("herdrEnabled", true) && config.get<boolean>("herdrHandoff", true);
}

export async function ensureHerdrForHandoff(): Promise<boolean> {
  if (!activeTracker) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true) || !config.get<boolean>("herdrHandoff", true)) {
    return false;
  }
  const ready = await activeTracker.ensureDaemonReady();
  return ready.available;
}


function openBuiltInHerdrPseudoterminal(
  tracker: HerdrSessionTracker,
  address: string,
  title: string,
  options: Pick<BuiltInHerdrOpenOptions, "location" | "preserveFocus"> = {}
): void {
  const existing = attachedTerminals.get(address);
  if (existing) {
    existing.show(options.preserveFocus === true);
    refreshHerdrWindowState();
    return;
  }

  const writeEmitter = new vscode.EventEmitter<string>();
  const closeEmitter = new vscode.EventEmitter<number | void>();
  const decoder = new TextDecoder("utf-8");
  const batcher = new OutputBatcher((merged) => {
    if (!disposed) {
      writeEmitter.fire(merged);
    }
  });
  let stream: HcAttachStream | undefined;
  const pendingInput: string[] = [];
  let disposed = false;
  let closeFired = false;
  let verifyingExit = false;
  let seenLive = tracker.getTerminalByAddress(address)?.state === "live";

  const closeTerminal = (): void => {
    if (disposed || closeFired) {
      return;
    }
    closeFired = true;
    closeEmitter.fire();
  };

  const trackerSub = tracker.onDidChange(() => {
    if (disposed || closeFired) {
      return;
    }
    const daemonAvailable = tracker.isDaemonAvailable();
    const term = daemonAvailable ? tracker.getTerminalByAddress(address) : undefined;
    if (term?.state === "live") {
      seenLive = true;
    }
    const decision = classifyHerdrTabSnapshot({
      seenLive,
      daemonAvailable,
      terminal: term
    });
    if (decision === "close") {
      closeTerminal();
      return;
    }
    if (decision === "verify" && !verifyingExit) {
      verifyingExit = true;
      void resolveHerdrMissingSnapshotClose({
        seenLive,
        daemonAvailable,
        lookupTerminal: () => tracker.client.getTerminal(address, HERDR_EXIT_CHECK_TIMEOUT_MS)
      })
        .then((shouldClose) => {
          if (shouldClose && !disposed && !closeFired && tracker.isDaemonAvailable()) {
            closeTerminal();
          }
        })
        .finally(() => {
          verifyingExit = false;
        });
    }
  });

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    onDidClose: closeEmitter.event,
    open: (dims) => {
      void (async () => {
        try {
          const cols = dims?.columns && dims.columns > 0 ? dims.columns : 120;
          const rows = dims?.rows && dims.rows > 0 ? dims.rows : 36;
          const attached = await tracker.client.attach({
            terminal: address,
            cols,
            rows,
            history: 1000,
            resize_notifications: true
          });
          if (disposed) {
            attached.close();
            return;
          }
          stream = attached;
          if (attached.meta.terminal.state === "live") {
            seenLive = true;
          }
          const bracketedPaste = new BracketedPasteTracker();
          attachedTerminalStreams.set(address, { stream: attached, bracketedPaste });
          attached.focus(true);
          if (pendingInput.length > 0) {
            const queued = pendingInput.splice(0, pendingInput.length);
            for (const chunk of queued) {
              attached.writeData(chunk);
            }
          }
          const queuedPastes = nativePendingPastes.get(address);
          if (queuedPastes?.length) {
            nativePendingPastes.delete(address);
            for (const text of queuedPastes.splice(0, queuedPastes.length)) {
              attached.writeData(formatTerminalPaste(text, bracketedPaste.enabled));
            }
          }
          attached.on("data", (chunk: Buffer) => {
            const text = decoder.decode(chunk, { stream: true });
            if (text) {
              bracketedPaste.feed(text);
              batcher.push(text);
            }
          });
          attached.on("close", (reason: string) => {
            if (attachedTerminalStreams.get(address)?.stream === attached) {
              attachedTerminalStreams.delete(address);
            }
            if (stream === attached) {
              stream = undefined;
            }
            const wasLive = seenLive;
            void (async () => {
              const action = await resolveHerdrRemoteCloseAction({
                reason,
                wasLive,
                daemonAvailable: tracker.isDaemonAvailable(),
                lookupTerminal: () =>
                  tracker.client.getTerminal(address, HERDR_EXIT_CHECK_TIMEOUT_MS)
              });
              if (disposed || stream) {
                return;
              }
              if (action === "close") {
                closeTerminal();
                return;
              }
              const tail = decoder.decode();
              if (tail) {
                bracketedPaste.feed(tail);
                batcher.push(tail);
              }
              batcher.flush();
              writeEmitter.fire(`\r\n\x1b[90m[herdr-core detached: ${reason}]\x1b[0m\r\n`);
            })();
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          writeEmitter.fire(`\x1b[31m[herdr-core attach failed: ${msg}]\x1b[0m\r\n`);
        }
      })();
    },
    close: () => {
      disposed = true;
      trackerSub.dispose();
      batcher.dispose();
      attachedTerminals.delete(address);
      attachedTerminalStreams.delete(address);
      attachedTerminalMeta.delete(address);
      nativePendingPastes.delete(address);
      persistAttachedTerminals();
      refreshHerdrWindowState();
      stream?.close();
      stream = undefined;
      writeEmitter.dispose();
      closeEmitter.dispose();
    },
    handleInput: (data) => {
      onDidInputHerdrTerminalEmitter.fire({ address, data });
      if (stream) {
        stream.writeData(data);
      } else {
        pendingInput.push(data);
      }
    },
    setDimensions: (dims) => {
      stream?.resize(dims.columns, dims.rows);
    }
  };

  const location =
    options.location === "panel"
      ? vscode.TerminalLocation.Panel
      : options.location === "editorBeside"
        ? { viewColumn: vscode.ViewColumn.Beside }
        : terminalLocation();
  const terminal = vscode.window.createTerminal({
    name: `Herdr: ${title} (${address})`,
    pty,
    location,
    iconPath: new vscode.ThemeIcon("terminal"),
    isTransient: true
  });
  attachedTerminals.set(address, terminal);
  attachedTerminalMeta.set(address, title);
  persistAttachedTerminals();
  refreshHerdrWindowState();
  terminal.show(options.preserveFocus === true);
}

export async function restoreBuiltInHerdrTerminals(options: { skipPersisted?: boolean } = {}): Promise<void> {
  if (options.skipPersisted) {
    return;
  }
  if (!activeTracker || !activeTracker.isDaemonAvailable() || !workspaceState || isDisposing) {
    return;
  }
  const liveSet = new Set(
    activeTracker
      .getTerminals()
      .filter((term) => term.state === "live")
      .map((term) => term.address)
  );
  const display = herdrDisplayMode();
  // Restore persisted bottom-panel Herdr Webview tabs only when current config targets panel Webview.
  if (shouldUseWebviewForHerdr(display) && terminalLocationSetting() === "panel") {
    terminalPanelViewProvider.restorePersistedHerdrTabs(
      activeTracker,
      liveSet,
      (tracker, address, title) => () => nativeHerdrHost.open(tracker, address, title)
    );
  }

  const saved = workspaceState.get<PersistedHerdrTerminal[]>(PERSISTED_HERDR_TERMINALS_KEY);
  if (!saved?.length) {
    return;
  }
  for (const item of saved) {
    if (!item?.address || isDisposing) {
      continue;
    }
    if (!liveSet.has(item.address)) {
      attachedTerminalMeta.delete(item.address);
      continue;
    }
    if (
      !nativeHerdrHost.has(item.address) &&
      !editorWebviewTerminalHost.hasHerdr(item.address) &&
      !terminalPanelViewProvider.hasHerdr(item.address)
    ) {
      if (shouldUseWebviewForHerdr(display)) {
        openHerdrInBuiltInHost(activeTracker, item.address, item.title || item.address);
      } else {
        openBuiltInHerdrPseudoterminal(activeTracker, item.address, item.title || item.address);
      }
    }
  }
  persistAttachedTerminals();
}

export async function openHerdrResume(
  session: AgentSession,
  context?: vscode.ExtensionContext
): Promise<boolean> {
  if (session.provider === "cursor-ide" || session.provider === "chat" || session.provider === "alma") {
    vscode.window.showWarningMessage(t("warning.herdrUnsupportedSession"));
    return false;
  }
  await repairOmpSessionBeforeResume(session);

  const tracker = activeTracker;
  if (!tracker) {
    void promptStartHerdrDaemon(undefined);
    return false;
  }
  if (!tracker.isDaemonAvailable()) {
    const ready = await tracker.ensureDaemonReady({ forceStart: true });
    if (!ready.available) {
      if (!ready.hcInstalled) {
        void promptInstallHerdrCore(tracker);
      } else {
        void promptStartHerdrDaemon(tracker);
      }
      return false;
    }
  }

  const match = tracker.resolve(session);
  let address = match?.kind === "live" ? match.address : undefined;
  let spaceId = match?.spaceId;

  if (!address) {
    const cmd = buildResumeCommand(session);
    const labels: Record<string, string> = {
      "alma.session": `${session.provider}:id:${session.id}`
    };
    if (session.projectPath) {
      labels.workspace = session.projectPath;
    }

    const created = await tracker.client.runTerminal({
      cwd: session.projectPath || undefined,
      line: cmd,
      keep: true,
      labels
    });
    address = created.address;

    const targetSpaceId =
      spaceId ||
      (session.projectPath ? tracker.getSpaceByFolder(session.projectPath)?.id : undefined);
    if (targetSpaceId) {
      spaceId = targetSpaceId;
      if (tracker.herdrApp.isAvailable()) {
        await tracker.herdrApp.keepTerminalInSpace(address, targetSpaceId).catch(() => undefined);
      }
    } else if (session.projectPath && tracker.herdrApp.isAvailable()) {
      const ensured = await tracker.herdrApp
        .ensureSpaceForTerminal(
          deriveSpaceNameFromFolder(session.projectPath),
          session.projectPath,
          address
        )
        .catch(() => undefined);
      if (ensured?.spaceId) {
        spaceId = ensured.spaceId;
      }
    }

    await tracker.markLaunchedInHerdr(session, { address, spaceId });
    void tracker.refresh();
  }

  await openHerdrTerminalByAddress(tracker, address, spaceId, session.title);
  const display = herdrDisplayMode();
  if (!shouldUseGhosttyForHerdr(display) && !wantsWebviewForHerdr(display)) {
    void maybeRecommendHerdrBridge(context ?? extensionContext, tracker);
  }
  return true;
}

function shortHerdrTitle(title: string): string {
  return title.length > 32 ? `${title.slice(0, 31)}...` : title;
}

function openHerdrInBuiltInHostNow(
  tracker: HerdrSessionTracker,
  address: string,
  rawTitle: string,
  options: BuiltInHerdrOpenOptions = {}
): BuiltInHerdrOpenResult {
  const shortTitle = shortHerdrTitle(rawTitle || address);
  const mode =
    options.mode ?? (shouldUseWebviewForHerdr(herdrDisplayMode()) ? "webview" : "native");
  const location = options.location ?? terminalLocationSetting();
  const preserveFocus = options.preserveFocus === true;
  if (editorWebviewTerminalHost.hasHerdr(address)) {
    editorWebviewTerminalHost.revealHerdr(address, preserveFocus);
    return { status: "focused", hostKind: "webview" };
  }
  if (terminalPanelViewProvider.hasHerdr(address)) {
    terminalPanelViewProvider.revealHerdr(address, preserveFocus);
    return { status: "focused", hostKind: "webview" };
  }
  if (nativeHerdrHost.has(address)) {
    attachedTerminals.get(address)?.show(preserveFocus);
    refreshHerdrWindowState();
    return { status: "focused", hostKind: "native" };
  }
  if (mode === "webview") {
    const fallback = (): void => {
      openBuiltInHerdrPseudoterminal(tracker, address, shortTitle, {
        location,
        preserveFocus
      });
    };
    if (location === "panel") {
      if (terminalPanelViewProvider.hasHerdr(address)) {
        terminalPanelViewProvider.revealHerdr(address, preserveFocus);
        return { status: "focused", hostKind: "webview" };
      }
      terminalPanelViewProvider.openHerdr(
        tracker,
        address,
        shortTitle,
        fallback,
        true,
        true,
        preserveFocus
      );
    } else {
      if (editorWebviewTerminalHost.hasHerdr(address)) {
        editorWebviewTerminalHost.revealHerdr(address, preserveFocus);
        return { status: "focused", hostKind: "webview" };
      }
      editorWebviewTerminalHost.openHerdr(
        tracker,
        address,
        shortTitle,
        fallback,
        true,
        true,
        preserveFocus
      );
    }
    return { status: "opened", hostKind: "webview" };
  }
  if (nativeHerdrHost.has(address)) {
    attachedTerminals.get(address)?.show(preserveFocus);
    refreshHerdrWindowState();
    return { status: "focused", hostKind: "native" };
  }
  openBuiltInHerdrPseudoterminal(tracker, address, shortTitle, { location, preserveFocus });
  return { status: "opened", hostKind: "native" };
}

function openHerdrInBuiltInHost(
  tracker: HerdrSessionTracker,
  address: string,
  title: string
): void {
  openHerdrInBuiltInHostNow(tracker, address, title);
}

export function canHostBuiltInHerdrTerminal(_address: string): boolean {
  return Boolean(
    activeTracker &&
      !isDisposing &&
      vscode.workspace.getConfiguration("agentResume").get<boolean>("herdrEnabled", true) &&
      activeTracker.isDaemonAvailable()
  );
}

export function openBuiltInHerdrTerminalFallback(
  tracker: HerdrSessionTracker,
  address: string,
  title: string,
  location: "panel" | "editorBeside"
): void {
  openBuiltInHerdrPseudoterminal(tracker, address, title, { location });
}

export async function openBuiltInHerdrTerminal(
  address: string,
  options: BuiltInHerdrOpenOptions = {}
): Promise<BuiltInHerdrOpenResult> {
  const normalized = address.trim();
  if (!normalized) {
    return { status: "unhandled", reason: "invalid-address" };
  }
  const tracker = activeTracker;
  if (!tracker || isDisposing) {
    return { status: "unhandled", reason: "daemon-unavailable" };
  }
  if (!vscode.workspace.getConfiguration("agentResume").get<boolean>("herdrEnabled", true)) {
    return { status: "unhandled", reason: "herdr-disabled" };
  }
  if (!tracker.isDaemonAvailable()) {
    const ready = await tracker.ensureDaemonReady().catch(() => ({ available: false }));
    if (!ready.available) {
      return { status: "unhandled", reason: "daemon-unavailable" };
    }
  }
  const term = await tracker.client
    .getTerminal(normalized)
    .catch(() => tracker.getTerminalByAddress(normalized));
  if (!term) {
    return { status: "unhandled", reason: "terminal-unreachable" };
  }
  const title =
    options.title?.trim() || term.name?.trim() || term.title?.trim() || normalized;
  return openHerdrInBuiltInHostNow(tracker, normalized, title, options);
}

export function focusBuiltInHerdrTerminal(address: string): boolean {
  const normalized = address.trim();
  if (!normalized) {
    return false;
  }
  if (
    editorWebviewTerminalHost.hasHerdr(normalized) &&
    editorWebviewTerminalHost.revealHerdr(normalized)
  ) {
    return true;
  }
  if (
    terminalPanelViewProvider.hasHerdr(normalized) &&
    terminalPanelViewProvider.revealHerdr(normalized)
  ) {
    return true;
  }
  if (nativeHerdrHost.has(normalized) && nativeHerdrHost.reveal(normalized)) {
    return true;
  }
  return false;
}

export function hasBuiltInHerdrTerminal(address: string): boolean {
  const normalized = address.trim();
  if (!normalized) {
    return false;
  }
  return (
    editorWebviewTerminalHost.hasHerdr(normalized) ||
    terminalPanelViewProvider.hasHerdr(normalized) ||
    nativeHerdrHost.has(normalized)
  );
}

export function getActiveBuiltInHerdrTerminal(): string | undefined {
  return getCurrentHerdrWindowState().active;
}

export function getOpenBuiltInHerdrTerminals(): string[] {
  return getCurrentHerdrWindowState().open;
}

export async function prefillBuiltInHerdrTerminal(address: string, text: string): Promise<boolean> {
  const normalized = address.trim();
  if (!normalized || !text) {
    return false;
  }
  if (editorWebviewTerminalHost.hasHerdr(normalized)) {
    return editorWebviewTerminalHost.sendHerdrInput(normalized, text, true);
  }
  if (terminalPanelViewProvider.hasHerdr(normalized)) {
    return terminalPanelViewProvider.sendHerdrInput(normalized, text, true);
  }
  if (nativeHerdrHost.has(normalized)) {
    return nativeHerdrHost.sendInput(normalized, text, true);
  }
  const opened = await openBuiltInHerdrTerminal(normalized, { preserveFocus: true });
  if (opened.status === "unhandled") {
    return false;
  }
  if (editorWebviewTerminalHost.hasHerdr(normalized)) {
    return editorWebviewTerminalHost.sendHerdrInput(normalized, text, true);
  }
  if (terminalPanelViewProvider.hasHerdr(normalized)) {
    return terminalPanelViewProvider.sendHerdrInput(normalized, text, true);
  }
  if (nativeHerdrHost.has(normalized)) {
    return nativeHerdrHost.sendInput(normalized, text, true);
  }
  return false;
}

export async function restoreBuiltInHerdrTerminalsForHost(
  addresses: string[],
  options: Pick<BuiltInHerdrOpenOptions, "mode" | "location"> = {}
): Promise<void> {
  const unique = new Set(addresses.map((item) => item.trim()).filter(Boolean));
  for (const address of unique) {
    if (isDisposing) {
      return;
    }
    await openBuiltInHerdrTerminal(address, {
      mode: options.mode,
      location: options.location,
      preserveFocus: true
    }).catch(() => undefined);
  }
}

export function closeBuiltInHerdrTerminal(address: string): boolean {
  const normalized = address.trim();
  if (!normalized) {
    return false;
  }
  if (
    editorWebviewTerminalHost.hasHerdr(normalized) &&
    editorWebviewTerminalHost.closeHerdr(normalized)
  ) {
    return true;
  }
  if (
    terminalPanelViewProvider.hasHerdr(normalized) &&
    terminalPanelViewProvider.closeHerdr(normalized)
  ) {
    return true;
  }
  const terminal = attachedTerminals.get(normalized);
  if (terminal) {
    terminal.dispose();
    return true;
  }
  return false;
}

async function openHerdrTerminalByAddress(
  tracker: HerdrSessionTracker,
  address: string,
  spaceId: string | undefined,
  title: string
): Promise<void> {
  const display = herdrDisplayMode();
  const useGhostty = shouldUseGhosttyForHerdr(display);

  if (useGhostty) {
    const cwd = tracker.getTerminalByAddress(address)?.cwd;
    if (await openHerdrInGhostty(address, cwd)) {
      return;
    }
  }

  if (display === "herdrApp" && tracker.herdrApp.isAvailable()) {
    if (spaceId) {
      await tracker.herdrApp.selectSpace(spaceId).catch(() => undefined);
    }
    await tracker.herdrApp.activateHerdrApp();
    return;
  }

  openHerdrInBuiltInHost(tracker, address, title);
}

function describeHerdrTerminal(term: HcTerminal): string {
  const name = term.name?.trim() || term.title?.trim() || term.address;
  return term.state ? `${name} · ${term.state}` : name;
}

export async function revealHerdrTerminal(session: AgentSession): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  const match = tracker.resolve(session);
  if (match?.kind !== "live" || !match.address) {
    vscode.window.showWarningMessage(t("warning.herdrNoLiveTerminal"));
    return false;
  }
  await openHerdrTerminalByAddress(tracker, match.address, match.spaceId, session.title);
  return true;
}

export async function revealHerdrTerminalByAddress(
  address: string,
  spaceId?: string,
  title?: string
): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  await openHerdrTerminalByAddress(tracker, address, spaceId, title ?? address);
  return true;
}

export type HerdrLinkOutcome =
  | { ok: true }
  | { ok: false; reason: "runs-other-session"; detail: string }
  | { ok: false; reason: "write-failed"; detail: string };

export type HerdrUnlinkOutcome = { ok: true } | { ok: false; reason: "write-failed"; detail: string };

/**
 * Link one session onto one terminal, with the guard the interactive command uses: a
 * terminal that demonstrably runs another session refuses the label instead of writing
 * one that the next `/new`-aware lookup contradicts.
 */
export async function linkSessionToTerminalByAddress(
  tracker: HerdrSessionTracker,
  session: Pick<AgentSession, "provider" | "id">,
  address: string
): Promise<HerdrLinkOutcome> {
  const term = tracker.getTerminals().find((candidate) => candidate.address === address);
  if (term) {
    const running = tracker.runsOtherSession(term, session);
    if (running) {
      return { ok: false, reason: "runs-other-session", detail: running };
    }
  }
  try {
    await tracker.client.setLabels(address, {
      "alma.session": herdrSessionLabel(session.provider, session.id),
      "alma.session.unlinked": ""
    });
  } catch (error) {
    return {
      ok: false,
      reason: "write-failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  const spaceId = tracker.getSpaceByFolder(term?.cwd || term?.labels?.workspace || "")?.id;
  await tracker.markLaunchedInHerdr(session, { address, spaceId });
  void tracker.refresh();
  return { ok: true };
}

/**
 * Remove one terminal's link to a session. The empty value removes the `alma.session` key
 * and the tombstone stops the id being re-derived from the resume flag in argv until a
 * new link or a live adoption writes the label again. The session's recorded Herdr entry
 * is dropped only when no other terminal still carries the label.
 */
export async function unlinkSessionFromTerminalByAddress(
  tracker: HerdrSessionTracker,
  session: Pick<AgentSession, "provider" | "id">,
  address: string
): Promise<HerdrUnlinkOutcome> {
  try {
    await tracker.client.setLabels(address, {
      "alma.session": "",
      "alma.session.unlinked": String(Date.now())
    });
  } catch (error) {
    return {
      ok: false,
      reason: "write-failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  const remaining = tracker
    .labeledTerminals(session)
    .filter((term) => term.address !== address);
  if (remaining.length === 0) {
    await tracker.forgetSession(session);
  }
  await tracker.refresh();
  return { ok: true };
}

export async function linkHerdrTerminal(session: AgentSession): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  const live = tracker.getTerminals().filter((term) => term.state === "live");
  if (live.length === 0) {
    vscode.window.showWarningMessage(t("warning.herdrNoLiveTerminal"));
    return false;
  }
  const picked = await vscode.window.showQuickPick(
    live.map((term) => ({
      label: describeHerdrTerminal(term),
      description: term.cwd ?? "",
      detail: term.address,
      term
    })),
    {
      title: t("dialog.linkHerdrTerminalTitle"),
      placeHolder: t("dialog.linkHerdrTerminalPlaceholder"),
      matchOnDescription: true,
      matchOnDetail: true
    }
  );
  if (!picked) {
    return false;
  }
  const address = picked.term.address;
  const result = await linkSessionToTerminalByAddress(tracker, session, address);
  if (!result.ok) {
    if (result.reason === "runs-other-session") {
      vscode.window.showWarningMessage(
        t("warning.herdrTerminalRunsOtherSession", session.provider, result.detail)
      );
    } else {
      vscode.window.showErrorMessage(t("error.herdrLabelWriteFailed", result.detail));
    }
    return false;
  }
  vscode.window.showInformationMessage(t("notification.herdrLinked", picked.label));
  return true;
}

export async function unlinkHerdrTerminal(session: AgentSession): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  // One session can be labelled onto several terminals, and a finished terminal's label keeps
  // resurrecting the badge through recordMatchedFromTerminals, so clear every label naming it.
  const addresses = tracker.labeledTerminals(session).map((term) => term.address);
  for (const address of addresses) {
    try {
      await tracker.client.setLabels(address, {
        "alma.session": "",
        "alma.session.unlinked": String(Date.now())
      });
    } catch (error) {
      vscode.window.showErrorMessage(
        t("error.herdrLabelWriteFailed", error instanceof Error ? error.message : String(error))
      );
      return false;
    }
  }
  await tracker.forgetSession(session);
  if (addresses.length > 0) {
    await tracker.refresh();
    const remaining = tracker.labeledTerminals(session).length;
    if (remaining > 0) {
      vscode.window.showWarningMessage(t("warning.herdrUnlinkLabelStuck", remaining));
    }
  }
  vscode.window.showInformationMessage(
    addresses.length > 0
      ? t("notification.herdrUnlinkedMany", addresses.length)
      : t("notification.herdrUnlinked")
  );
  return true;
}

export interface LaunchCommandInHerdrResult {
  launched: boolean;
  prefillAddress?: string;
}

export async function launchCommandInHerdr(options: {
  cwd: string;
  command: string;
  name?: string;
  labels?: Record<string, string>;
  spaceId?: string;
  background?: boolean;
  size?: { cols: number; rows: number };
}): Promise<LaunchCommandInHerdrResult> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    return { launched: false };
  }

  const liveNames = tracker
    .getTerminals()
    .filter((term) => term.state === "live" && term.name)
    .map((term) => term.name as string);
  const uniqueName = resolveUniqueHerdrTerminalName(options.name, liveNames);
  const targetSpaceId =
    options.spaceId ||
    (options.cwd ? tracker.getSpaceByFolder(options.cwd)?.id : undefined);
  const display = herdrDisplayMode();
  const useGhostty = shouldUseGhosttyForHerdr(display);
  const useWebview = wantsWebviewForHerdr(display);

  let created;
  try {
    created = await tracker.client.runTerminal({
      cwd: options.cwd || undefined,
      line: options.command,
      name: uniqueName,
      keep: true,
      labels: options.labels,
      ...(options.size ? { size: options.size } : {})
    });
  } catch (err) {
    if (uniqueName && isHerdrNameConflictError(err)) {
      created = await tracker.client.runTerminal({
        cwd: options.cwd || undefined,
        line: options.command,
        name: undefined,
        keep: true,
        labels: options.labels,
        ...(options.size ? { size: options.size } : {})
      });
    } else {
      throw err;
    }
  }

  if (options.background) {
    void tracker.refresh();
    return { launched: true, prefillAddress: created.address };
  }

  let resolvedSpaceId = targetSpaceId;
  if (tracker.herdrApp.isAvailable()) {
    if (resolvedSpaceId) {
      await tracker.herdrApp.keepTerminalInSpace(created.address, resolvedSpaceId).catch(() => undefined);
    } else if (options.cwd) {
      const ensured = await tracker.herdrApp
        .ensureSpaceForTerminal(
          deriveSpaceNameFromFolder(options.cwd),
          options.cwd,
          created.address
        )
        .catch(() => undefined);
      if (ensured?.spaceId) {
        resolvedSpaceId = ensured.spaceId;
      }
    }
  }
  void tracker.refresh();

  if (useGhostty && (await openHerdrInGhostty(created.address, options.cwd))) {
    return { launched: true, prefillAddress: created.address };
  }

  if (display === "herdrApp" && tracker.herdrApp.isAvailable()) {
    if (resolvedSpaceId) {
      await tracker.herdrApp.selectSpace(resolvedSpaceId).catch(() => undefined);
    }
    await tracker.herdrApp.activateHerdrApp();
    void maybeRecommendHerdrBridge(extensionContext, tracker);
    return { launched: true };
  }

  openHerdrInBuiltInHost(tracker, created.address, options.name || created.address);
  if (!useWebview) {
    void maybeRecommendHerdrBridge(extensionContext, tracker);
  }
  return { launched: true, prefillAddress: created.address };
}

export async function prefillHerdrTerminal(address: string, text: string): Promise<boolean> {
  const normalized = address.trim();
  if (!normalized || !text) {
    return false;
  }
  if (editorWebviewTerminalHost.hasHerdr(normalized)) {
    return editorWebviewTerminalHost.sendHerdrInput(normalized, text);
  }
  if (terminalPanelViewProvider.hasHerdr(normalized)) {
    return terminalPanelViewProvider.sendHerdrInput(normalized, text);
  }
  if (nativeHerdrHost.has(normalized)) {
    return nativeHerdrHost.sendInput(normalized, text);
  }
  return false;
}

function findHerdrVsCodeTerminal(address: string): vscode.Terminal | undefined {
  const suffix = ` (${address})`;
  const matches = vscode.window.terminals.filter((terminal) => {
    if (!terminal.name.startsWith("Herdr: ")) {
      return false;
    }
    return terminal.name === `Herdr: ${address}` || terminal.name.endsWith(suffix);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export interface HerdrTerminalNoteTarget {
  id: string;
  label: string;
  provider: string;
  projectPath: string;
  terminal?: vscode.Terminal;
  prefill: boolean;
  insertText(text: string): Promise<boolean>;
}

export function listHerdrTerminalNoteTargets(): HerdrTerminalNoteTarget[] {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    return [];
  }
  return tracker
    .getTerminals()
    .filter((term) => term.state === "live")
    .map((term) => {
      const label = term.name?.trim() || term.title?.trim() || term.address;
      const provider = term.status?.app?.trim() || term.foreground?.name?.trim() || "herdr";
      if (editorWebviewTerminalHost.hasHerdr(term.address)) {
        return {
          id: `herdr:${term.address}`,
          label,
          provider,
          projectPath: term.cwd,
          prefill: true,
          insertText: (text: string) => editorWebviewTerminalHost.sendHerdrInput(term.address, text)
        };
      }
      if (terminalPanelViewProvider.hasHerdr(term.address)) {
        return {
          id: `herdr:${term.address}`,
          label,
          provider,
          projectPath: term.cwd,
          prefill: true,
          insertText: (text: string) => terminalPanelViewProvider.sendHerdrInput(term.address, text)
        };
      }
      const attached =
        attachedTerminals.get(term.address) ?? findHerdrVsCodeTerminal(term.address);
      if (attached) {
        return {
          id: `herdr:${term.address}`,
          label,
          provider,
          projectPath: term.cwd,
          terminal: attached,
          prefill: true,
          insertText: (text: string) =>
            nativeHerdrHost.has(term.address)
              ? nativeHerdrHost.sendInput(term.address, text)
              : insertTerminalText(attached, text)
        };
      }
      return {
        id: `herdr:${term.address}`,
        label,
        provider,
        projectPath: term.cwd,
        prefill: false,
        insertText: async (text: string) => {
          try {
            await tracker.client.call("terminal.send", {
              terminal: term.address,
              text,
              force: false
            });
            return true;
          } catch {
            return false;
          }
        }
      };
    });
}


